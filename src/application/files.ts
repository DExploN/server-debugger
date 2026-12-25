import type { Plan } from "../domain/action";
import type { Facts } from "../domain/policy";
import type {
  CopyResult,
  DiffView as WorkbenchDiff,
  FilePreview,
  FileRef,
} from "../contracts/files";
import type { Outcome } from "./audit-types";
import { createExecution } from "./execute";
import type {
  ActionGuard,
  ActionReply,
  ActionRequest,
  ExecutionPorts,
  PreparedAction,
} from "./ports";
import type { Scope } from "./session";

export type { FileRef } from "../contracts/files";

export type DiffView =
  | { readonly kind: "unavailable" }
  | { readonly kind: "equal"; readonly from: FileRef; readonly to: FileRef }
  | {
      readonly kind: "different";
      readonly id: string;
      readonly from: FileRef;
      readonly to: FileRef;
      readonly revisions: readonly [string, string];
    };

type TransferOperation =
  | { readonly kind: "read"; current(): boolean; receive(bytes: Uint8Array): void }
  | {
      readonly kind: "replace";
      readonly bytes: Uint8Array;
      current(): boolean;
      matches(source: Uint8Array, destination: Uint8Array): boolean;
    };

export type FileTransfer = (plan: Plan, operation: TransferOperation) => Promise<Outcome>;

export type FileAccess = (
  scope: Scope,
  refs: readonly FileRef[],
  expectedTransport?: string,
) => Promise<{
  fingerprint: string;
  transport?: string;
  transfer: FileTransfer;
  release(): Promise<void>;
}>;

type Snapshot = {
  readonly scope: Scope;
  readonly pair: readonly [FileRef, FileRef];
  readonly fingerprint: string;
  readonly transport?: string;
  readonly source: Uint8Array;
  readonly destination: Uint8Array;
  readonly view: Extract<DiffView, { kind: "different" }>;
  readonly operator?: ActionGuard;
  dispose(): void;
};

const unavailable = { kind: "unavailable" } as const;
const denied = { status: "denied" } as const;
const stale = { status: "denied", code: "STALE" } as const;
const read = ({ serverId, path }: FileRef) =>
  ({ kind: "file", targetId: serverId, path, access: "read" }) as const;
const equal = (left: Uint8Array, right: Uint8Array) =>
  left.length === right.length && left.every((byte, index) => byte === right[index]);

function snapshot(ref: FileRef): FileRef {
  const { serverId, path } = ref;
  if (
    typeof serverId !== "string" ||
    !serverId ||
    typeof path !== "string" ||
    !path.startsWith("/") ||
    path.includes("\0") ||
    path.length > 4096
  )
    throw new Error("Invalid file reference");
  return Object.freeze({ serverId, path });
}

export function createFiles(
  ports: Omit<ExecutionPorts, "executor" | "prepareAction"> & {
    open: FileAccess;
    facts(scope: Scope): Facts;
    id(): string;
  },
) {
  const snapshots = new Map<string, Snapshot>();
  const version = "1.0.0";
  const pending = new Map<
    string,
    { scope: Scope; fingerprint: string; owner: object | undefined; reply: Promise<ActionReply> }
  >();
  let active = 0;

  async function owned<T>(scope: Scope, fallback: T, run: () => Promise<T>): Promise<T> {
    if (!ports.session.current(scope) || active >= ports.maxPending) return fallback;
    active++;
    const finished = Promise.withResolvers<void>();
    const unregister = ports.session.own(scope, () => finished.promise);
    try {
      return await run();
    } catch {
      return fallback;
    } finally {
      active--;
      unregister();
      finished.resolve();
    }
  }

  function request(scope: Scope, callId: string) {
    return {
      key: {
        profileId: "files",
        sessionId: scope.sessionId,
        chatId: scope.chatId,
        dialogId: "files",
        turnId: callId,
        callId,
        actionId: "sftp",
      },
      utilityVersion: version,
      input: callId,
    };
  }

  function planFor(scope: Scope, request: ActionRequest, from: FileRef, to?: FileRef): Plan {
    const source = read(from);
    const destination = to && { ...read(to), access: "write" as const };
    return {
      scope,
      callId: request.key.callId,
      utilityVersion: request.utilityVersion,
      delivery: "private",
      effect: destination ? "write" : "read",
      action: {
        kind: "sftp",
        targetIds: [...new Set(to ? [from.serverId, to.serverId] : [from.serverId])],
        resources: to && destination ? [source, read(to), destination] : [source],
        source,
        ...(destination && { destination }),
      },
    };
  }

  function permits(
    scope: Scope,
    resources: Plan["action"]["resources"],
    facts = ports.facts(scope),
  ) {
    return (
      ports.session.current(scope) &&
      resources.every(
        (file) =>
          facts.targetIds.has(file.targetId) &&
          facts.grants.serverIds.has(file.targetId) &&
          facts.resourceAccess(file) === "allow",
      )
    );
  }

  function execute(
    scope: Scope,
    actionRequest: ActionRequest,
    prepare: (final: boolean) => Promise<PreparedAction>,
  ) {
    const executeAction = createExecution({
      ...ports,
      executor: {
        start() {
          throw new Error("SFTP requires a prepared route");
        },
      },
      prepareAction(_scope, action, final) {
        if (action.input !== actionRequest.input) throw new Error("SFTP direction is fixed");
        return prepare(final === true);
      },
    });
    return executeAction(scope, actionRequest);
  }

  async function comparePair(
    scope: Scope,
    pair: readonly [FileRef, FileRef],
    action: ActionRequest,
    publish: (view: DiffView) => void,
    operator?: ActionGuard,
    reading?: (index: number) => void,
  ): Promise<ActionReply> {
    const resources = pair.map(read);
    const current = () =>
      permits(scope, resources) &&
      ports.authorizeReplay(scope, action.key) &&
      (action.guard?.current() ?? true);
    const canFinishRead = () =>
      permits(scope, resources) &&
      ports.authorizeReplay(scope, action.key) &&
      (action.guard?.afterStart?.() ?? action.guard?.current() ?? true);
    if (!current()) return denied;
    let fingerprint: string | undefined;
    let transport: string | undefined;
    const files: Uint8Array[] = [];
    for (const [index, ref] of pair.entries()) {
      if (!current()) return denied;
      reading?.(index);
      const step =
        index === 0
          ? action
          : {
              ...action,
              key: { ...action.key, actionId: "sftp-destination" },
            };
      const reply = await execute(scope, step, async (final) => {
        const facts = ports.facts(scope);
        if (!permits(scope, resources, facts)) throw new Error("SFTP pair grant changed");
        if (index > 0 && !files[0]) throw new Error("Incomplete comparison replay");
        if (!fingerprint) {
          const initial = await ports.open(scope, pair);
          fingerprint = initial.fingerprint;
          transport = initial.transport;
          await initial.release();
        }
        const plan = { ...planFor(scope, step, ref), routeFingerprint: fingerprint };
        if (!final) return { plan, facts };
        const route = await ports.open(scope, pair, transport);
        const refreshed = ports.facts(scope);
        if (fingerprint !== route.fingerprint || !permits(scope, resources, refreshed)) {
          await route.release();
          throw new Error("SFTP pair changed");
        }
        return {
          plan,
          facts: refreshed,
          local: {
            start: (approved: Plan) =>
              current()
                ? route.transfer(approved, {
                    kind: "read",
                    current: canFinishRead,
                    receive: (bytes) => files.push(new Uint8Array(bytes)),
                  })
                : Promise.resolve({ status: "notSent" }),
            release: () => route.release(),
          },
        };
      });
      if (reply.status !== "ok" || reply.code !== undefined) return reply;
    }
    if (!current()) return denied;
    const [source, destination] = files;
    if (!source || !destination || !fingerprint) return { status: "ok" };
    const [from, to] = pair;
    if (equal(source, destination)) {
      publish({ kind: "equal", from, to });
      return action.pluginRecipient
        ? { status: "ok", comparison: { kind: "equal" } }
        : { status: "ok" };
    }
    const id = ports.id();
    if (snapshots.size >= ports.maxPending) snapshots.values().next().value?.dispose();
    const unsubscribe = scope.signal.subscribe(() => snapshots.get(id)?.dispose());
    const unsubscribeOperator = operator?.subscribe(() => snapshots.get(id)?.dispose());
    const view = Object.freeze({
      kind: "different",
      id,
      from,
      to,
      revisions: Object.freeze([ports.id(), ports.id()] as const),
    } as const);
    snapshots.set(id, {
      scope,
      pair,
      fingerprint,
      ...(transport !== undefined && { transport }),
      source,
      destination,
      view,
      ...(operator && { operator }),
      dispose() {
        snapshots.delete(id);
        unsubscribe();
        unsubscribeOperator?.();
      },
    });
    publish(view);
    return action.pluginRecipient
      ? { status: "ok", comparison: { kind: "different", diffId: id } }
      : { status: "ok" };
  }

  function copy(
    scope: Scope,
    diffId: string,
    caller?: Pick<ActionRequest, "key" | "guard">,
    operator?: { guard: ActionGuard; preview: FilePreview; conflict(): void },
  ): Promise<ActionReply> {
    return owned<ActionReply>(scope, denied, async () => {
      if (caller && (!ports.authorizeReplay(scope, caller.key) || !caller.guard?.current()))
        return denied;
      const diff = snapshots.get(diffId);
      if (!diff || diff.scope !== scope || diff.operator !== operator?.guard) return stale;
      diff.dispose();
      const [from, to] = diff.pair;
      const action: ActionRequest = {
        ...(caller ? { utilityVersion: version, ...caller } : request(scope, ports.id())),
        input: JSON.stringify(diff.view),
        ...(operator && { guard: operator.guard, filePreview: operator.preview }),
      };
      const plan = {
        ...planFor(scope, action, from, to),
        routeFingerprint: diff.fingerprint,
      };
      const current = () =>
        permits(scope, plan.action.resources) && (action.guard?.current() ?? true);
      return execute(scope, action, async (final) => {
        const facts = ports.facts(scope);
        if (!permits(scope, plan.action.resources, facts))
          throw new Error("SFTP copy grant changed");
        if (!final) return { plan, facts };
        const route = await ports.open(scope, diff.pair, diff.transport);
        if (diff.fingerprint !== route.fingerprint || !current()) {
          await route.release();
          throw new Error("SFTP copy route changed");
        }
        return {
          plan,
          facts: ports.facts(scope),
          local: {
            start: (approved) =>
              current()
                ? route.transfer(approved, {
                    kind: "replace",
                    bytes: diff.source,
                    current,
                    matches: (source, destination) => {
                      const matches =
                        equal(source, diff.source) && equal(destination, diff.destination);
                      if (!matches) operator?.conflict();
                      return matches;
                    },
                  })
                : Promise.resolve({ status: "notSent" }),
            release: () => route.release(),
          },
        };
      });
    });
  }

  return {
    copy,
    async compareForWorkbench(
      scope: Scope,
      from: FileRef,
      to: FileRef,
      guard: ActionGuard,
      preview: (source: Uint8Array, destination: Uint8Array) => readonly string[] | undefined,
    ): Promise<WorkbenchDiff> {
      let reason: "source" | "destination" = "source";
      const result: { view: DiffView } = { view: unavailable };
      if (!from.serverId || !to.serverId || from.serverId === to.serverId)
        return { kind: "unavailable", reason: "stale" };
      const reply = await owned<ActionReply>(scope, denied, () =>
        comparePair(
          scope,
          [snapshot(from), snapshot(to)],
          { ...request(scope, ports.id()), guard },
          (view) => {
            result.view = view;
          },
          guard,
          (index) => {
            reason = index === 0 ? "source" : "destination";
          },
        ),
      );
      if (!guard.current()) return { kind: "unavailable", reason: "stale" };
      const { view } = result;
      if (view.kind === "equal") return view;
      if (view.kind === "different") {
        const diff = snapshots.get(view.id);
        const lines = diff && preview(diff.source, diff.destination);
        if (lines) return { kind: "different", id: view.id, from: view.from, to: view.to, lines };
        diff?.dispose();
        return { kind: "unavailable", reason: "preview" };
      }
      return {
        kind: "unavailable",
        reason:
          "reason" in reply && reply.reason === "PERMISSION" ? `${reason}-permission` : reason,
      };
    },

    async copyForWorkbench(
      scope: Scope,
      diffId: string,
      guard: ActionGuard,
      preview: FilePreview,
    ): Promise<CopyResult> {
      let conflict = false;
      const reply = await copy(scope, diffId, undefined, {
        guard,
        preview,
        conflict: () => {
          conflict = true;
        },
      });
      if (reply.code === "STALE") return "STALE";
      if (reply.status === "unknown") return "unknown";
      if (conflict) return "conflict";
      if (reply.status === "denied" || reply.status === "notSent") return "denied";
      if (reply.status === "ok") return reply.code === "AUDIT_IO" ? "ok-audit-failed" : "ok";
      return "error";
    },
    async compare(scope: Scope, from: FileRef, to: FileRef): Promise<DiffView> {
      let view: DiffView = unavailable;
      await owned(scope, denied as ActionReply, () =>
        comparePair(scope, [snapshot(from), snapshot(to)], request(scope, ports.id()), (result) => {
          view = result;
        }),
      );
      return view;
    },

    async invokeCompare(
      scope: Scope,
      pair: readonly [FileRef, FileRef],
      request: ActionRequest,
      publish: (view: DiffView) => void,
    ): Promise<ActionReply> {
      const { key } = request;
      if (
        key.sessionId !== scope.sessionId ||
        key.chatId !== scope.chatId ||
        !ports.session.current(scope) ||
        !ports.authorizeReplay(scope, key) ||
        request.guard?.current() === false
      )
        return denied;
      const id = JSON.stringify([
        key.profileId,
        key.sessionId,
        key.chatId,
        key.dialogId,
        key.turnId,
        key.callId,
        key.actionId,
      ]);
      const fingerprint = ports.audit.fingerprint(request.utilityVersion, request.input);
      const owner = request.pluginRecipient?.owner;
      const existing = pending.get(id);
      if (existing) {
        if (existing.scope !== scope) return denied;
        if (existing.fingerprint !== fingerprint) return { status: "denied", code: "ID_REUSED" };
        const reply = await existing.reply;
        if (
          !permits(scope, pair.map(read)) ||
          !ports.authorizeReplay(scope, key) ||
          request.guard?.current() === false
        )
          return denied;
        return existing.owner === owner || reply.status === "denied"
          ? reply
          : { status: reply.status };
      }
      if (pending.size >= ports.maxPending) return denied;
      const reply = Promise.resolve()
        .then(() =>
          owned<ActionReply>(scope, denied, () =>
            comparePair(scope, [snapshot(pair[0]), snapshot(pair[1])], request, publish),
          ),
        )
        .finally(() => pending.delete(id));
      pending.set(id, { scope, fingerprint, owner, reply });
      return reply;
    },
  };
}
