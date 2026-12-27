import { parseCommandInput } from "../command-input";
import { planReadCommand, type ClassifyArgumentSource } from "../pipeline";
import type { createCatalog } from "../plugins/catalog";
import type { ActionGuard, ActionKey, PreparedCommand } from "../ports";
import type { Session } from "../session";
import { diagnosticCallKey, type Binding } from "./tools";

interface ArgumentSourcePolicy {
  classify: ClassifyArgumentSource;
  subscribe(notify: () => void): () => void;
}

const maxCallsPerTurn = 256;
const denied = { status: "denied", code: "DENIED" } as const;
const reused = { status: "denied", code: "ID_REUSED" } as const;

type Catalog = Pick<ReturnType<typeof createCatalog>, "describe" | "subscribe">;

/** The host owns this preparer for one turn. It binds commands without granting execution. */
export function createCommandTurn(
  session: Session,
  catalog: Catalog,
  binding: Binding,
  argumentPolicy?: ArgumentSourcePolicy,
) {
  const seen = new Map<
    string,
    { identity: string; targetId: string; started: boolean; rules?: string }
  >();

  return function prepare(callId: string, input: unknown, parent: ActionGuard) {
    if (!parent.current() || !callId) return denied;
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
    const record = previous ?? { identity, targetId, started: false };
    seen.set(callId, record);

    const composition = planReadCommand(catalog, scope, request.command, argumentPolicy?.classify);
    if (composition.status !== "planned") return composition;
    const rules = JSON.stringify(composition.ruleKeys);
    if (record.rules !== undefined && record.rules !== rules) return reused;
    record.rules = rules;

    const current = () =>
      parent.current() &&
      session.current(scope) &&
      session.actionScope(binding.scope, [request.target]) === scope &&
      composition.current();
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
        const stopArgumentPolicy = argumentPolicy?.subscribe(check);
        check();
        return () => {
          stopArgumentPolicy?.();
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
    return Object.freeze({
      status: "prepared",
      scope,
      input: Object.freeze({ targetId, ...request }),
      composition: Object.freeze(composition),
      claim() {
        if (record.started || !current()) return false;
        record.started = true;
        return true;
      },
      key,
      guard: Object.freeze(guard),
    } as const satisfies PreparedCommand);
  };
}
