import { readUtilitySpec } from "../../domain/action";
import { commandCalls, parseCommandInput } from "../command-input";
import type { createCatalog } from "../plugins/catalog";
import type { ActionGuard, ActionKey } from "../ports";
import type { Session } from "../session";
import { diagnosticCallKey, type Binding } from "./tools";

const commandPipelineRevision = "1";
const maxCallsPerTurn = 256;
const denied = { status: "denied", code: "DENIED" } as const;
const reused = { status: "denied", code: "ID_REUSED" } as const;
const stale = { status: "denied", code: "STALE" } as const;

type Catalog = Pick<ReturnType<typeof createCatalog>, "describe" | "subscribe">;

/** The host owns this preparer for one turn. It binds commands without granting execution. */
export function createCommandTurn(session: Session, catalog: Catalog, binding: Binding) {
  const seen = new Map<string, { identity: string; targetId: string }>();

  return function prepare(callId: string, input: unknown, parent: ActionGuard) {
    if (!parent.current() || !callId || callId.length > 128) return denied;
    const request = parseCommandInput(input);
    if (!request) return { status: "denied", code: "INVALID" } as const;
    const identity = JSON.stringify(request);
    const previous = seen.get(callId);
    if (previous && previous.identity !== identity) return reused;
    if (!previous && seen.size >= maxCallsPerTurn) return denied;

    const scope = session.actionScope(binding.scope, [request.target]);
    if (!scope) return denied;
    const [targetId] = session.authorizedTargets(scope);
    if (!targetId) return denied;

    if (previous && previous.targetId !== targetId) return reused;
    seen.set(callId, { identity, targetId });

    const calls = [...commandCalls(request.command)];
    const checkRevisions = () => {
      for (const call of calls) {
        if (call.kind === "pipeline") {
          if (call.revision !== commandPipelineRevision) return stale;
          continue;
        }
        const tool = catalog.describe(scope, call.toolId);
        if (
          !tool ||
          tool.program ||
          (!readUtilitySpec(call.toolId) && !["head", "tail", "sort"].includes(call.toolId))
        )
          return { status: "denied", code: "UNAVAILABLE" } as const;
        if (tool.revision !== call.revision) return stale;
      }
    };

    const refusal = checkRevisions();
    if (refusal) return refusal;

    const current = () =>
      parent.current() &&
      session.current(scope) &&
      session.actionScope(binding.scope, [request.target]) === scope &&
      !checkRevisions();
    const guard: ActionGuard = {
      current,
      subscribe(cancel) {
        const check = () => {
          if (!current()) cancel();
        };
        const stopParent = parent.subscribe(check);
        const stopScope = scope.signal.subscribe(check);
        const stopContext = binding.scope.signal.subscribe(check);
        const stopSession = session.onChange(check);
        const stopCatalog = catalog.subscribe(check);
        check();
        return () => {
          stopCatalog();
          stopSession();
          stopContext();
          stopScope();
          stopParent();
        };
      },
    };
    const key: ActionKey = Object.freeze({
      ...diagnosticCallKey(binding, callId),
      actionId: "command",
    });
    return {
      status: "prepared",
      scope,
      input: Object.freeze({ targetId, ...request }),
      key,
      guard,
    } as const;
  };
}
