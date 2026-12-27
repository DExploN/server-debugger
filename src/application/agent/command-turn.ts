import type { CommandArgument } from "../../contracts/command";
import { readCommandRules } from "../../domain/read-command";
import { checkReadCommand } from "../../domain/policy";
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

export type PreparedCommand = Extract<
  ReturnType<ReturnType<typeof createCommandTurn>>,
  { status: "prepared" }
>;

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
    const declarations = () => {
      const utilities = [];
      for (const { call, stdin } of calls) {
        if (call.kind === "pipeline") {
          if (call.revision !== commandPipelineRevision) return stale;
          continue;
        }
        const tool = catalog.describe(scope, call.toolId);
        if (!tool || tool.program || !tool.allowedArgs)
          return { status: "denied", code: "UNAVAILABLE" } as const;
        if (tool.revision !== call.revision) return stale;
        const utility = {
          id: call.toolId,
          executable: tool.templates[0]?.executable,
          allowedArgs: tool.allowedArgs,
        };
        utilities.push({ utility, args: call.args, stdin });
      }
      return utilities;
    };

    const utilities = declarations();
    if (!Array.isArray(utilities)) return utilities;
    const commands: Extract<
      ReturnType<typeof checkReadCommand<readonly CommandArgument[]>>,
      { ok: true }
    >[] = [];
    for (const { utility, args, stdin } of utilities) {
      const checked = checkReadCommand(utility, args, stdin);
      if (!checked.ok)
        return { status: "denied", code: "INVALID", reason: checked.reason } as const;
      commands.push(Object.freeze(checked));
    }

    const unchanged = () => {
      const current = declarations();
      return (
        Array.isArray(current) &&
        current.every(
          ({ utility }, index) =>
            readCommandRules(utility.id, utility.executable, utility.allowedArgs)?.key ===
            commands[index]?.key,
        )
      );
    };

    const current = () =>
      parent.current() &&
      session.current(scope) &&
      session.actionScope(binding.scope, [request.target]) === scope &&
      unchanged();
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
    return Object.freeze({
      status: "prepared",
      scope,
      input: Object.freeze({ targetId, ...request }),
      commands: Object.freeze(commands),
      key,
      guard: Object.freeze(guard),
    } as const);
  };
}
