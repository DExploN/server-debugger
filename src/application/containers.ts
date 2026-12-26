import type { ToolSpec } from "../contracts/plugin";
import type { Plan } from "../domain/action";
import {
  containerTemplate,
  containerRestartId,
  isContainerId,
  isContainerName,
  isContainerOp,
} from "../domain/container";
import type { ContainerInstance, ContainerOp } from "../domain/container";
import { samePlan, snapshotPlan } from "./approval";
import { hasFields } from "./fields";
import type { ActionGuard, ActionKey, ActionRequest, PreparedAction } from "./ports";
import type { ContainerRouteBinding, Scope, Session, Target } from "./session";
import type { BeginTerminal } from "./terminal";
import { hasSelectedTarget } from "./targets";

export interface ContainerRef extends ContainerInstance {
  readonly serverId: string;
}

type ExpectedContainer = { id: string; fingerprint: string; generation: number };

type LocalAction = NonNullable<PreparedAction["local"]>;
interface ContainerRoute {
  readonly fingerprint: string;
  inspect(name: string): Promise<ContainerInstance>;
  /** Start may dispatch only by exact ID. An absent ID must fail closed. */
  prepare(ref: ContainerRef, op: ContainerOp): Promise<LocalAction>;
  release(): Promise<void>;
}

export type ContainerEngine = (
  scope: Scope,
  serverId: string,
  terminal?: BeginTerminal,
) => Promise<ContainerRoute>;

export function createContainers({
  session,
  engine,
  targets,
  isTemplateAllowed = () => false,
}: {
  session: Session;
  engine: ContainerEngine;
  targets: readonly Target[];
  isTemplateAllowed?: PreparedAction["facts"]["isTemplateAllowed"];
}) {
  const targetIds = new Set(targets.map(({ id }) => id));
  const references = new WeakMap<ContainerRef, { scope: Scope; binding: ContainerRouteBinding }>();
  const logs = { kind: "logs" } as const;
  const restart = { kind: "restart" } as const;
  const version = "1.0.0";

  const selected = (scope: Scope, serverId: string) =>
    targetIds.has(serverId) && hasSelectedTarget(session, scope, serverId);
  const granted = (scope: Scope, ref: ContainerRef, binding: ContainerRouteBinding) =>
    selected(scope, ref.serverId) &&
    session.containerDecisions(scope, ref.serverId, binding).get(ref.id) === true;

  async function track<T>(scope: Scope, work: () => Promise<T>): Promise<T> {
    const finished = Promise.withResolvers<void>();
    const unregister = session.own(scope, () => finished.promise);
    try {
      return await work();
    } finally {
      unregister();
      finished.resolve();
    }
  }

  async function openRoute(scope: Scope, serverId: string, guard?: ActionGuard) {
    assertSelected(scope, serverId);
    if (!guardCurrent(guard)) throw new Error("Container operation is obsolete");
    const route = await engine(scope, serverId, (kind, startedAt) =>
      session.terminal.begin(scope, serverId, kind, startedAt),
    );
    const binding = guardCurrent(guard)
      ? session.bindContainerRoute(scope, serverId, route.fingerprint)
      : undefined;
    if (binding) return { route, binding };
    await route.release();
    throw new Error("Container route is unavailable");
  }

  function assertSelected(scope: Scope, serverId: string) {
    if (!selected(scope, serverId)) throw new Error("Container server is unavailable");
  }

  async function inspect(scope: Scope, route: ContainerRoute, serverId: string, name: string) {
    assertSelected(scope, serverId);
    const { id, name: actual, project, service } = await route.inspect(name);
    assertSelected(scope, serverId);
    if (!isContainerId(id) || actual !== name) throw new Error("Container identity is unverified");
    return Object.freeze({ serverId, name, id, project, service });
  }

  function validateOperation(ref: ContainerRef, op: ContainerOp) {
    if (
      !isContainerOp(op) ||
      (op.kind === "logs" && (ref.project !== "shop" || ref.service !== "nginx"))
    ) {
      throw new Error("Unsupported container operation");
    }
  }

  const identity = (ref: ContainerRef) =>
    JSON.stringify([ref.serverId, ref.id, ref.name, ref.project, ref.service]);

  async function consent(
    scope: Scope,
    ref: ContainerRef,
    binding: ContainerRouteBinding,
    op?: ContainerOp,
    guard?: ActionGuard,
  ) {
    if (
      !(await session.requestContainer(
        scope,
        ref.serverId,
        ref.id,
        {
          containerName: ref.name,
          reason: op
            ? containerTemplate(op).description
            : "Диагностировать выбранный экземпляр контейнера",
        },
        binding,
        guard,
      )) ||
      guard?.current() === false ||
      !granted(scope, ref, binding)
    ) {
      throw new Error("Container access is not granted");
    }
  }

  async function verifyAfterConsent(
    scope: Scope,
    ref: ContainerRef,
    expected: ContainerRouteBinding,
    guard?: ActionGuard,
  ) {
    const { route, binding } = await openRoute(scope, ref.serverId, guard);
    try {
      if (
        binding !== expected ||
        guard?.current() === false ||
        identity(await inspect(scope, route, ref.serverId, ref.name)) !== identity(ref) ||
        !guardCurrent(guard) ||
        !granted(scope, ref, binding)
      ) {
        throw new Error("Container changed while awaiting access");
      }
    } finally {
      await route.release();
    }
  }

  async function resolveContainer(
    scope: Scope,
    serverId: string,
    name: string,
    op?: ContainerOp,
  ): Promise<ContainerRef> {
    if (!isContainerName(name) || (op !== undefined && !isContainerOp(op)))
      throw new Error("Invalid container request");
    return track(scope, async () => {
      const { route, binding } = await openRoute(scope, serverId);
      try {
        const ref = await inspect(scope, route, serverId, name);
        if (op) validateOperation(ref, op);
        await consent(scope, ref, binding, op);
        await verifyAfterConsent(scope, ref, binding);
        references.set(ref, { scope, binding });
        return ref;
      } finally {
        await route.release();
      }
    });
  }

  function buildPlan(
    scope: Scope,
    ref: ContainerRef,
    op: ContainerOp,
    binding: ContainerRouteBinding,
    callId: string,
    utilityVersion: string,
    input?: ToolSpec["input"],
  ): Plan {
    const template = { ...containerTemplate(op), ...(input && { input }) };
    return snapshotPlan({
      scope,
      callId,
      utilityVersion,
      effect: template.effect,
      delivery: "private",
      routeFingerprint: JSON.stringify([binding.fingerprint, binding.generation, identity(ref)]),
      action: {
        kind: "ssh",
        targetIds: [ref.serverId],
        resources: [],
        containerId: ref.id,
        command: { kind: "template", template, parameters: {} },
      },
    });
  }

  function guardCurrent(guard?: ActionGuard) {
    return guard?.current() ?? true;
  }

  async function prepareOnRoute(
    scope: Scope,
    serverId: string,
    name: string,
    op: ContainerOp,
    callId: string,
    utilityVersion: string,
    options: {
      final?: boolean;
      expected?: ExpectedContainer;
      input?: ToolSpec["input"];
      guard?: ActionGuard;
    } = {},
  ): Promise<PreparedAction> {
    const { guard } = options;
    if (!isContainerOp(op) || !guardCurrent(guard))
      throw new Error("Unavailable container operation");
    const operation = { kind: op.kind };
    const { route, binding } = await openRoute(scope, serverId, guard);
    let local: LocalAction | undefined;
    let retained = false;
    try {
      if (!guardCurrent(guard)) throw new Error("Container operation is obsolete");
      const ref = await inspect(scope, route, serverId, name);
      if (!guardCurrent(guard)) throw new Error("Container operation is obsolete");
      validateOperation(ref, operation);
      if (options.expected) {
        if (
          options.expected.id !== ref.id ||
          options.expected.fingerprint !== binding.fingerprint ||
          options.expected.generation !== binding.generation
        ) {
          throw new Error("Container reference is stale");
        }
      } else if (!options.final) {
        await consent(scope, ref, binding, operation, guard);
        await verifyAfterConsent(scope, ref, binding, guard);
      }
      const plan = buildPlan(scope, ref, operation, binding, callId, utilityVersion, options.input);
      if (!guardCurrent(guard) || !granted(scope, ref, binding))
        throw new Error("Container access was revoked");
      if (options.final) {
        local = await route.prepare(ref, operation);
        if (
          !guardCurrent(guard) ||
          identity(ref) !== identity(await inspect(scope, route, serverId, name))
        ) {
          throw new Error("Container identity changed during preparation");
        }
      }
      if (!guardCurrent(guard) || !granted(scope, ref, binding))
        throw new Error("Container access was revoked");
      const facts: PreparedAction["facts"] = {
        targetIds,
        grants: {
          serverIds: new Set([ref.serverId]),
          get containerDecisions() {
            return new Map([[ref.serverId, new Map([[ref.id, granted(scope, ref, binding)]])]]);
          },
        },
        resourceAccess: () => "deny",
        isTemplateAllowed,
      };
      if (!local) return { plan, facts };

      const executor = local;
      let used = false;
      retained = true;
      return {
        plan,
        facts,
        local: {
          start(approved) {
            if (used || !samePlan(approved, plan) || !granted(scope, ref, binding)) {
              return Promise.resolve({ status: "notSent" });
            }
            used = true;
            return executor.start(plan);
          },
          async release() {
            used = true;
            try {
              await executor.release();
            } finally {
              await route.release();
            }
          },
        },
      };
    } finally {
      if (!retained) {
        try {
          await local?.release();
        } finally {
          await route.release();
        }
      }
    }
  }

  function expectedReference(scope: Scope, ref: ContainerRef) {
    const owner = references.get(ref);
    if (owner?.scope !== scope || !granted(scope, ref, owner.binding)) {
      throw new Error("Container reference is unavailable");
    }
    return { id: ref.id, ...owner.binding };
  }

  return {
    resolveContainer,
    async planContainer(scope: Scope, ref: ContainerRef, op: ContainerOp): Promise<Plan> {
      const expected = expectedReference(scope, ref);
      const { plan } = await track(scope, () =>
        prepareOnRoute(scope, ref.serverId, ref.name, op, "container", version, { expected }),
      );
      return plan;
    },
    restartRequest(
      scope: Scope,
      key: Omit<ActionKey, "actionId">,
      ref: ContainerRef,
    ): ActionRequest {
      return {
        key: { ...key, actionId: containerRestartId },
        utilityVersion: version,
        input: { serverId: ref.serverId, name: ref.name, ...expectedReference(scope, ref) },
      };
    },
    async prepareRestart(this: void, scope: Scope, request: ActionRequest, final?: boolean) {
      const { input } = request;
      if (
        request.key.actionId !== containerRestartId ||
        request.utilityVersion !== version ||
        !hasFields(input, "serverId", "name", "id", "fingerprint", "generation") ||
        typeof input.serverId !== "string" ||
        !isContainerName(input.name) ||
        !isContainerId(input.id) ||
        typeof input.fingerprint !== "string" ||
        typeof input.generation !== "number" ||
        !Number.isSafeInteger(input.generation) ||
        input.generation < 1
      ) {
        throw new Error("Invalid container restart");
      }
      const { serverId, name, id, fingerprint, generation } = input;
      return track(scope, () =>
        prepareOnRoute(scope, serverId, name, restart, request.key.callId, request.utilityVersion, {
          expected: { id, fingerprint, generation },
          ...(final && { final }),
        }),
      );
    },
    async prepareLogs(
      this: void,
      scope: Scope,
      serverId: string,
      name: string,
      request: ActionRequest,
      input: ToolSpec["input"],
      final?: boolean,
    ): Promise<PreparedAction> {
      if (!isContainerName(name)) throw new Error("Invalid container name");
      return track(scope, () =>
        prepareOnRoute(scope, serverId, name, logs, request.key.callId, request.utilityVersion, {
          input,
          ...(final && { final }),
          ...(request.guard && { guard: request.guard }),
        }),
      );
    },
  };
}
