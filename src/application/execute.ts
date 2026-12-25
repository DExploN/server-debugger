import { hasFields } from "./fields";
import { isCatTemplate, isListTemplate } from "../domain/action";
import type { Action, Plan } from "../domain/action";
import { containerOperation } from "../domain/container";
import { classify, truncateValue, utf8Size } from "../domain/disclosure";
import { isCatHeadPipeline } from "../domain/pipeline";
import { evaluate } from "../domain/policy";
import type { Facts } from "../domain/policy";
import { samePlan, snapshotPlan } from "./approval";
import { snapshotInput } from "./audit";
import { publicValue } from "./audit-fields";
import type { EffectIdentity, Intent, Outcome } from "./audit-types";
import type {
  ActionKey,
  ActionReply,
  ActionRequest,
  DeliveredOutput,
  ExecutionPorts,
  PreparedAction,
} from "./ports";
import { createResults, ResultLimitError } from "./results";
import type { Scope } from "./session";

const denied = { status: "denied" } as const;
const reused = { status: "denied", code: "ID_REUSED" } as const;
const clarify = { status: "denied", code: "CLARIFY" } as const;
const prepareFailed = { status: "denied", code: "PREPARE_FAILED" } as const;
const sourceChanged = { status: "denied", code: "SOURCE_CHANGED" } as const;
const auditIo = { status: "denied", code: "AUDIT_IO" } as const;
const notSent = { status: "notSent" } as const;
const unknown = { status: "unknown" } as const;

function responseText(field: DeliveredOutput["stdout"], allowPrivate: boolean, maxBytes: number) {
  const value =
    allowPrivate && field && classify(field.sources) !== "secret"
      ? field.value
      : publicValue(field);
  if (value !== undefined) {
    const { value: clipped, truncated } = truncateValue(value, maxBytes);
    return { text: { value: clipped, sources: ["public"] as const }, truncated };
  }
}

function operatorText(field: DeliveredOutput["stdout"]) {
  const allowed = field && classify(field.sources) !== "secret";
  return truncateValue(allowed ? field.value : "", 4096);
}

interface Pending {
  readonly owner: Scope;
  readonly fingerprint: string;
  readonly recipient: object | undefined;
  readonly diagnostic: boolean;
  started: boolean;
  readonly reply: Promise<ActionReply>;
}

const executions = new WeakMap<
  ExecutionPorts["audit"],
  {
    pending: Map<string, Pending>;
    writes: Map<string, { keys: Intent["resourceKeys"]; settled: Promise<void> }>;
  }
>();

function requiresMutationExclusion(action: Action): boolean {
  return (
    action.resources.some((resource) => resource.kind === "file" && resource.access === "write") ||
    (action.kind === "sftp" && action.destination !== undefined) ||
    (action.kind === "ssh" &&
      (action.redirect !== undefined ||
        (action.command.kind === "template" && action.command.template.effect !== "read"))) ||
    (action.kind === "chain" && action.steps.some(requiresMutationExclusion))
  );
}

function* missingContainers(action: Action, facts: Facts): Iterable<[string, string]> {
  if (action.kind === "chain") {
    for (const step of action.steps) yield* missingContainers(step, facts);
  }
  if (action.kind === "ssh" && action.containerId) {
    for (const targetId of action.targetIds) {
      if (facts.grants.containerDecisions.get(targetId)?.get(action.containerId) === undefined) {
        yield [targetId, action.containerId];
      }
    }
  }
}

function sameTransport(original: Action, revised: Action): boolean {
  if (original.kind !== revised.kind) return false;
  if (original.kind !== "chain" || revised.kind !== "chain") return true;
  return (
    original.steps.length === revised.steps.length &&
    original.steps.every((step, index) => {
      const next = revised.steps[index];
      return next !== undefined && sameTransport(step, next);
    })
  );
}

function overlaps(left: Intent["resourceKeys"], right: Intent["resourceKeys"]): boolean {
  return !left || !right || left.some((key) => right.includes(key));
}

export function createExecution(ports: ExecutionPorts) {
  const { audit, session } = ports;
  const results = ports.results ?? createResults(session);
  if (!Number.isSafeInteger(ports.maxPending) || ports.maxPending < 0) {
    throw new Error("Invalid execution limit");
  }
  let state = executions.get(audit);
  if (!state) {
    state = { pending: new Map(), writes: new Map() };
    executions.set(audit, state);
  }
  const { pending, writes } = state;

  async function prepareCandidate(
    scope: Scope,
    request: ActionRequest,
    final?: true,
    expectedTransport?: string,
  ) {
    try {
      return await (final
        ? expectedTransport === undefined
          ? ports.prepareAction(scope, request, final)
          : ports.prepareAction(scope, request, final, expectedTransport)
        : ports.prepareAction(scope, request));
    } catch (error) {
      if (error instanceof Error && error.message === "SOURCE_CHANGED") return sourceChanged;
      return undefined;
    }
  }

  function authorized(scope: Scope, key: ActionKey): boolean {
    return (
      session.current(scope) &&
      (key.sessionId !== scope.sessionId || key.chatId === scope.chatId) &&
      ports.authorizeReplay(scope, key)
    );
  }

  function permitsMutation(plan: Plan, unresolved: readonly Intent[]): boolean {
    if (plan.effect === "read") return true;
    const keys = audit.resourceKeys(plan);
    return !unresolved.some(({ effect, resourceKeys }) => {
      return effect !== "read" && overlaps(keys, resourceKeys);
    });
  }

  async function executeNew(
    scope: Scope,
    request: ActionRequest,
    identity: EffectIdentity,
    permits: (plan: Plan) => boolean,
    markStarted: () => void,
  ): Promise<ActionReply> {
    const callId = JSON.stringify(request.key);
    const ownsPlan = (plan: Plan) =>
      plan.utilityVersion === request.utilityVersion &&
      (plan.callId === request.key.callId || plan.callId === callId) &&
      (plan.effect === "write" ||
        plan.effect === "unknown" ||
        (plan.effect === "read" && !requiresMutationExclusion(plan.action))) &&
      permits(plan);

    async function prepare(input: unknown, current: () => boolean, original?: Plan) {
      if (!current() || request.guard?.acceptsInput?.(input) === false) return undefined;
      const candidate = { ...request, input };
      const result = await prepareCandidate(scope, candidate);
      if (!result) return prepareFailed;
      if ("status" in result) return current() ? result : undefined;
      if (!current() || !ownsPlan(result.plan)) return undefined;
      const plan = snapshotPlan(result.plan);
      if (original && !sameTransport(original.action, plan.action)) {
        return undefined;
      }
      let { facts } = result;

      let verdict = evaluate(plan, facts);
      if (verdict === "clarify") {
        const missing = [...missingContainers(plan.action, facts)];
        if (missing.length === 0) return clarify;
        const { grants } = facts;
        const containerDecisions = new Map(grants.containerDecisions);
        for (const [targetId, containerId] of missing) {
          const decisions = new Map(containerDecisions.get(targetId));
          decisions.set(containerId, true);
          containerDecisions.set(targetId, decisions);
        }
        const withContainers = evaluate(plan, {
          targetIds: facts.targetIds,
          grants: { serverIds: grants.serverIds, containerDecisions },
          resourceAccess: (resource) => facts.resourceAccess(resource),
          isTemplateAllowed: (key) => facts.isTemplateAllowed(key),
        });
        if (withContainers === "deny") return undefined;
        if (withContainers === "clarify") return clarify;
        for (const [targetId, containerId] of missing) {
          if (
            !current() ||
            !ownsPlan(plan) ||
            !(await (request.guard
              ? session.requestContainer(
                  scope,
                  targetId,
                  containerId,
                  undefined,
                  undefined,
                  request.guard,
                )
              : session.requestContainer(scope, targetId, containerId)))
          ) {
            return undefined;
          }
        }
        if (!current() || !ownsPlan(plan)) return undefined;
        const refreshed = await prepareCandidate(scope, candidate);
        if (!refreshed) return prepareFailed;
        if ("status" in refreshed) return current() ? refreshed : undefined;
        if (!current() || !samePlan(plan, refreshed.plan) || !ownsPlan(refreshed.plan)) {
          return undefined;
        }
        facts = refreshed.facts;
        verdict = evaluate(plan, facts);
      }
      if (verdict === "deny") return undefined;
      return verdict === "clarify"
        ? clarify
        : { plan, facts, candidate, transportFingerprint: result.transportFingerprint };
    }

    const current = () => authorized(scope, request.key) && (request.guard?.current() ?? true);
    const initial = await prepare(request.input, current);
    if (!initial) return denied;
    if ("status" in initial) return initial;

    const latest: {
      prepared: Awaited<ReturnType<typeof prepare>>;
      revision?: { command: string; target: string };
    } = { prepared: initial };
    const proposal =
      initial.plan.action.kind === "ssh" &&
      initial.plan.action.command.kind === "text" &&
      initial.plan.action.command.proposal;
    const review = await ports.approval.propose(initial.plan, {
      ...(request.guard && { guard: request.guard }),
      ...(request.diagnostic && !request.pluginRecipient && { diagnostic: true }),
      ...(request.filePreview && { filePreview: request.filePreview }),
      editable: Boolean(proposal) && !request.pluginRecipient,
      ...(request.onPublished && { onPublished: request.onPublished }),
      evaluate(plan) {
        const { prepared } = latest;
        return prepared && "plan" in prepared && ownsPlan(plan) && samePlan(prepared.plan, plan)
          ? evaluate(plan, prepared.facts)
          : "deny";
      },
      async revise(original, input, reviewCurrent) {
        if (proposal) {
          if (
            !request.pluginRecipient &&
            hasFields(input, "kind", "command", "target") &&
            input.kind === "edit" &&
            typeof input.command === "string" &&
            typeof input.target === "string" &&
            session.selectedAliases(scope).includes(input.target) &&
            reviewCurrent()
          ) {
            latest.revision = { command: input.command, target: input.target };
          }
          return undefined;
        }
        const prepared = await prepare(snapshotInput(input), reviewCurrent, original);
        latest.prepared = prepared;
        return prepared && "plan" in prepared ? prepared.plan : undefined;
      },
    });
    if (latest.revision && current()) {
      return { status: "denied", code: "EXPLANATION_REQUIRED", revision: latest.revision };
    }
    const { prepared } = latest;
    if (prepared && "status" in prepared) return current() ? prepared : denied;
    if (
      review.kind === "deny" ||
      !prepared ||
      !ownsPlan(review.plan) ||
      !samePlan(prepared.plan, review.plan)
    ) {
      return denied;
    }
    const { plan, ticket } = review;
    const { transportFingerprint } = prepared;
    const action = samePlan(initial.plan, plan)
      ? undefined
      : {
          kind: plan.action.kind,
          targetIds: plan.action.targetIds,
          effect: plan.effect,
          edited: true as const,
          revisionId: audit.fingerprint(
            "actual-action",
            JSON.stringify([
              identity.key,
              plan.utilityVersion,
              plan.action,
              plan.effect,
              plan.delivery,
            ]),
          ),
        };

    const canDeliver = () =>
      authorized(scope, request.key) &&
      (request.guard?.afterStart?.() ?? request.guard?.current() ?? true);
    const diagnostic =
      request.diagnostic === true &&
      request.pluginRecipient === undefined &&
      plan.action.kind === "ssh";

    function deliver(outcome: Outcome): Exclude<ActionReply, { status: "denied" }> {
      const { status, reason } = outcome;
      if (!canDeliver()) return { status };
      const reply = {
        status,
        ...(reason !== undefined && { reason }),
      };
      if (status === "notSent") return reply;
      if (status === "unknown") {
        return outcome.truncated ? { ...reply, truncated: true } : reply;
      }
      if (outcome.operatorTable && ports.publishOperatorResult) {
        const id = results.save(scope, outcome.operatorTable, "private");
        if (canDeliver()) ports.publishOperatorResult(scope, id);
      }
      if (status === "withheld") return reply;
      if (outcome.table !== undefined) {
        let id: ReturnType<typeof results.save>;
        try {
          id = results.save(scope, outcome.table, plan.delivery);
        } catch (error) {
          if (error instanceof ResultLimitError) return { ...reply, code: "RESULT_LIMIT" };
          throw error;
        }
        const result = results.read(scope, id, {
          kind: request.pluginRecipient ? "plugin" : "agent",
        });
        return {
          ...reply,
          ...(result.kind !== "denied" && result.kind !== "page" && { result }),
        };
      }
      if (plan.delivery !== "agent" && !diagnostic) return reply;

      const command = plan.action.kind === "ssh" ? plan.action.command : undefined;
      const privateCommand =
        diagnostic && command?.kind === "text" && plan.action.resources.length === 0;
      const privateRead =
        diagnostic &&
        status === "ok" &&
        ((command?.kind === "template" &&
          (isCatTemplate(command.template) ||
            isListTemplate(command.template) ||
            command.template.utilityId === "printenv")) ||
          (command?.kind === "pipeline" && isCatHeadPipeline(command.stages)));
      if (outcome.page && diagnostic) {
        const stdout = responseText(outcome.stdout, privateRead, 128 * 1024);
        return stdout === undefined
          ? { status: "withheld" }
          : {
              ...reply,
              page: outcome.page,
              output: {
                status,
                stdout: stdout.text,
                ...(outcome.code !== undefined && { code: outcome.code }),
                ...(!outcome.page.end && { truncated: true }),
              },
            };
      }
      let remaining = 128 * 1024;
      const take = (field: DeliveredOutput["stdout"], allowPrivate = privateCommand) => {
        const selected = responseText(field, allowPrivate, diagnostic ? remaining : 4096);
        if (selected) remaining -= utf8Size(selected.text.value);
        return selected;
      };
      const stdout = take(outcome.stdout, privateCommand || privateRead);
      const stderr = take(outcome.stderr);
      const errorText = take(outcome.errorText);
      const code =
        plan.action.kind === "ssh" && Number.isSafeInteger(outcome.code) ? outcome.code : undefined;
      const fields = {
        ...(stdout && { stdout: stdout.text }),
        ...(stderr && { stderr: stderr.text }),
        ...(errorText && { errorText: errorText.text }),
        ...((outcome.truncated ||
          stdout?.truncated ||
          stderr?.truncated ||
          errorText?.truncated) && {
          truncated: true as const,
        }),
        ...(code !== undefined && { code }),
      };
      return Object.keys(fields).length ? { ...reply, output: { status, ...fields } } : reply;
    }

    async function dispatch(candidate: ActionRequest): Promise<ActionReply> {
      if (!ownsPlan(plan)) return denied;
      if (plan.effect !== "read") {
        const unresolved = await audit.unresolved();
        if (!ownsPlan(plan) || !permitsMutation(plan, unresolved)) return denied;
      }
      if (plan.action.kind !== "ssh") {
        return dispatchApproved(candidate);
      }

      // Session close waits for the executor and its journal outcome.
      const finished = Promise.withResolvers<void>();
      const unregister = session.own(scope, () => finished.promise);
      try {
        return await dispatchApproved(candidate);
      } finally {
        unregister();
        finished.resolve();
      }
    }

    async function dispatchApproved(candidate: ActionRequest): Promise<ActionReply> {
      const intent = await audit.prepare(plan, identity, diagnostic);
      let outcome: Outcome = notSent;
      let reply: ActionReply = denied;
      let journalFailed = false;
      let seq: number | undefined;
      let local: PreparedAction["local"];
      try {
        if (ownsPlan(plan)) {
          const refreshed = await prepareCandidate(scope, candidate, true, transportFingerprint);
          if (refreshed && !("status" in refreshed)) local = refreshed.local;
          if (!refreshed) {
            reply = prepareFailed;
          } else if ("status" in refreshed) {
            reply = refreshed;
          } else if (
            ownsPlan(plan) &&
            samePlan(plan, refreshed.plan) &&
            transportFingerprint === refreshed.transportFingerprint
          ) {
            latest.prepared = { facts: refreshed.facts, plan, candidate, transportFingerprint };
            if (ports.approval.consume(ticket, plan) && ownsPlan(plan)) {
              audit.assertCanStart(intent);
              let result: Promise<Outcome> | undefined;
              try {
                if (ownsPlan(plan)) result = (local ?? ports.executor).start(plan);
              } catch {
                reply = notSent;
              }
              if (result) {
                markStarted();
                try {
                  seq = audit.sent(intent);
                } catch {
                  journalFailed = true;
                }
                outcome = await result
                  .then((value) => {
                    switch (value?.status) {
                      case "ok":
                      case "error":
                      case "partial":
                      case "withheld":
                      case "notSent":
                        return value;
                      case "unknown":
                        return {
                          ...unknown,
                          ...(value.reason !== undefined && { reason: value.reason }),
                          ...(value.truncated === true && { truncated: true as const }),
                        };
                      default:
                        return unknown;
                    }
                  })
                  .catch(() => unknown);
                reply = {
                  status: outcome.status,
                  ...(outcome.status !== "notSent" && action && { action }),
                };
              }
            }
          }
        }
      } finally {
        try {
          await local?.release();
        } catch {
          // A local cleanup error does not change the recorded outcome.
        }
        try {
          await audit.finish(intent, outcome);
        } catch {
          journalFailed = true;
        }
      }
      if (journalFailed) {
        return reply.status === "denied" ? auditIo : { ...reply, code: "AUDIT_IO" };
      }
      if (reply.status === "denied") return reply;
      try {
        const delivered = deliver(outcome);
        if (
          diagnostic &&
          seq !== undefined &&
          outcome.status !== "notSent" &&
          plan.action.kind === "ssh" &&
          canDeliver()
        ) {
          const command = plan.action.command;
          ports.publishContainerLog?.(scope, seq, {
            command:
              command.kind === "text"
                ? command.text
                : command.kind === "pipeline"
                  ? command.stages.map(({ toolId }) => toolId).join(" | ")
                  : command.template.executable,
            stdout: delivered.output?.stdout?.value ?? "",
            stderr: delivered.output?.stderr?.value ?? "",
            error: delivered.output?.errorText?.value ?? "",
            ...(delivered.page && { format: delivered.page.format }),
            truncated: outcome.truncated === true || delivered.output?.truncated === true,
          });
        }
        if (
          ports.publishContainerLog &&
          seq !== undefined &&
          outcome.status === "ok" &&
          plan.action.kind === "ssh" &&
          containerOperation(plan.action, plan.effect)?.kind === "logs" &&
          canDeliver()
        ) {
          const stdout = operatorText(outcome.stdout);
          const stderr = operatorText(outcome.stderr);
          if (stdout.value || stderr.value) {
            ports.publishContainerLog(scope, seq, {
              stdout: stdout.value,
              stderr: stderr.value,
              truncated: outcome.truncated === true || stdout.truncated || stderr.truncated,
            });
          }
        }
        return { ...reply, ...delivered };
      } catch {
        return reply;
      }
    }

    if (plan.effect === "read") return dispatch(prepared.candidate);
    const keys = audit.resourceKeys(plan);
    const blockers = [...writes.values()].filter((write) => overlaps(keys, write.keys));
    const slot = Promise.withResolvers<void>();
    writes.set(identity.key, { keys, settled: slot.promise });
    try {
      if (blockers.length) await Promise.all(blockers.map((write) => write.settled));
      return await dispatch(prepared.candidate);
    } finally {
      writes.delete(identity.key);
      slot.resolve();
    }
  }

  async function resolve(
    scope: Scope,
    request: ActionRequest,
    identity: EffectIdentity,
    markStarted: () => void,
  ): Promise<ActionReply> {
    const current = () => authorized(scope, request.key) && (request.guard?.current() ?? true);
    if (!current()) return denied;
    const previous = await audit.lookup(identity.key);
    if (!current()) return denied;
    if (previous) {
      if (previous.session !== request.key.sessionId || previous.chatId !== request.key.chatId)
        return denied;
      if (previous.fingerprint !== identity.fingerprint) return reused;
      return { status: previous.kind === "intent" ? "unknown" : previous.status };
    }
    if (request.key.sessionId !== scope.sessionId) return denied;
    const refusal = ports.checkNewAction?.(scope, request);
    if (refusal) return refusal;

    const active = new Set(writes.keys());
    const unresolved = (await audit.unresolved()).filter(({ key }) => !active.has(key));
    if (!current()) return denied;
    return executeNew(
      scope,
      request,
      identity,
      (plan) => plan.scope === scope && current() && permitsMutation(plan, unresolved),
      markStarted,
    );
  }

  return async function execute(scope: Scope, request: ActionRequest): Promise<ActionReply> {
    const { profileId, sessionId, chatId, dialogId, turnId, callId, actionId } = request.key;
    const fields = [profileId, sessionId, chatId, dialogId, turnId, callId, actionId];
    if (!fields.every((field) => typeof field === "string" && field.length > 0)) return denied;
    const key = Object.freeze({ profileId, sessionId, chatId, dialogId, turnId, callId, actionId });
    const { utilityVersion, guard, pluginRecipient, filePreview, onPublished, onSettled } = request;
    const current = () => authorized(scope, key) && (guard?.current() ?? true);
    if (!current()) return denied;
    if (typeof utilityVersion !== "string" || !utilityVersion) return denied;

    let input: unknown;
    let fingerprint: string;
    try {
      input = snapshotInput(request.input);
      fingerprint = audit.fingerprint(utilityVersion, input);
    } catch {
      return denied;
    }

    const recipient = pluginRecipient?.owner;
    const diagnostic = request.diagnostic === true && pluginRecipient === undefined;
    const id = JSON.stringify(fields);
    let work = pending.get(id);
    if (work) {
      if (work.fingerprint !== fingerprint) return reused;
    } else {
      if (pending.size >= ports.maxPending) return denied;
      const reply = Promise.resolve()
        .then(() =>
          resolve(
            scope,
            {
              key,
              utilityVersion,
              input,
              ...(guard && { guard }),
              ...(filePreview && { filePreview }),
              ...(onPublished && { onPublished }),
              ...(onSettled && { onSettled }),
              ...(pluginRecipient && { pluginRecipient }),
              ...(diagnostic && { diagnostic: true }),
            },
            { key: id, fingerprint },
            () => {
              pendingWork.started = true;
            },
          ),
        )
        .catch((): ActionReply => auditIo)
        .then((answer) => {
          onSettled?.(answer);
          return answer;
        })
        .finally(() => pending.delete(id));
      const pendingWork = {
        owner: scope,
        recipient,
        diagnostic,
        fingerprint,
        reply,
        started: false,
      };
      pending.set(id, pendingWork);
      work = pendingWork;
    }

    const reply = await work.reply;
    const authorizedDelivery =
      authorized(scope, key) &&
      ((work.started ? guard?.afterStart?.() : undefined) ?? guard?.current() ?? true);
    if (!authorizedDelivery) return reply.status === "unknown" ? unknown : denied;
    if (
      (scope !== work.owner || recipient !== work.recipient || diagnostic !== work.diagnostic) &&
      (reply.status !== "denied" || reply.code === "EXPLANATION_REQUIRED")
    )
      return reply.status === "denied" ? denied : { status: reply.status };
    return reply;
  };
}
