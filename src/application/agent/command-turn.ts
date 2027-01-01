import { readSudoGroup } from "../../domain/read-command";
import type { CommandCall } from "../../contracts/command";
import { commandCalls, parseCommandInput } from "../command-input";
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
function commandModes(command: CommandCall) {
  return [...commandCalls(command)].flatMap(({ call, stdin, container }) => {
    const group = readSudoGroup(call.toolId, stdin, container);
    if (!group || call.kind === "pipeline") return [];
    return [{ group, elevated: call.sudo === true } as const];
  });
}

export function commandMode(session: Session, targetId: string, command: CommandCall) {
  const modes = commandModes(command);
  return () =>
    JSON.stringify(
      modes.map(({ group, elevated }) => [
        group,
        elevated,
        session.sudoEnabled(targetId, group),
        session.sudoRevision(targetId, group),
      ]),
    );
}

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
    { identity: string; targetId: string; started: boolean; rules?: string; mode: string }
  >();

  return function prepare(
    callId: string,
    input: unknown,
    parent: ActionGuard,
    dockerCurrent?: (targetId: string) => boolean,
  ) {
    if (!parent.current() || !callId) return denied;
    const request = parseCommandInput(input);
    if (!request)
      return {
        status: "denied",
        code: "INVALID",
        reason:
          "Invalid checked command. Use boolean sudo only on host utilities, never on _pipeline or the command inside docker-exec.",
      } as const;
    const identity = JSON.stringify(request);
    const previous = seen.get(callId);
    if (previous && previous.identity !== identity) return reused;
    if (!previous && seen.size >= maxCallsPerTurn) return denied;

    const scope = session.actionScope(binding.scope, [request.target]);
    if (!scope) return denied;
    const [targetId] = session.authorizedTargets(scope);
    if (!targetId) return denied;

    if (previous && previous.targetId !== targetId) return reused;
    const mode = commandMode(session, targetId, request.command);
    const expectedMode = mode();
    if (previous && previous.mode !== expectedMode) return denied;
    const record = previous ?? { identity, targetId, started: false, mode: expectedMode };
    seen.set(callId, record);

    const composition = planReadCommand(
      catalog,
      scope,
      request.command,
      argumentPolicy?.classify,
      (group) => session.sudoEnabled(targetId, group),
    );
    if (composition.status !== "planned") return composition;
    const rules = JSON.stringify(composition.ruleKeys);
    if (record.rules !== undefined && record.rules !== rules) return reused;
    record.rules = rules;

    if (
      dockerCurrent &&
      commandModes(request.command).some(({ group }) => group === "docker") &&
      !dockerCurrent(targetId)
    )
      return {
        status: "denied",
        code: "DENIED",
        reason:
          "The current Docker sudo setting was not available for this target at the start of this turn. Discard the prior container identity and wait for the next operator request.",
      } as const;
    let claimed = false;
    const currentWithoutMode = () =>
      parent.current() &&
      session.current(scope) &&
      session.actionScope(binding.scope, [request.target]) === scope &&
      composition.current();
    const current = () => currentWithoutMode() && mode() === expectedMode;
    const guard: ActionGuard = {
      current,
      afterStart: () => (claimed ? currentWithoutMode() : current()),
      subscribe(cancel) {
        const check = () => {
          if (!(claimed ? currentWithoutMode() : current())) cancel();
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
      mode: expectedMode,
      claim() {
        if (record.started || !current()) return false;
        record.started = true;
        claimed = true;
        return true;
      },
      key,
      guard: Object.freeze(guard),
    } as const satisfies PreparedCommand);
  };
}
