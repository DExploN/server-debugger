import type { CommandArgument, CommandCall, CommandStage } from "../contracts/command";
import type { DataClass } from "../domain/disclosure";
import type { PipelineLimits } from "../domain/pipeline";
import { isDockerReadId, isSystemSnapshotId, readSudoGroup } from "../domain/read-command";
import type { SudoGroup } from "../contracts/session";
import { checkReadCommand } from "../domain/policy";
import { commandCalls, commandParts } from "./command-input";
import { limitPipelineOutput } from "./pipeline-contract";
import type { Scope } from "./session";
import type { createCatalog } from "./plugins/catalog";

export const commandPipelineRevision = "5";

export type ClassifyArgumentSource = (scope: Scope, source: CommandCall) => DataClass;
type CheckedUtility = Extract<
  ReturnType<typeof checkReadCommand<readonly CommandArgument[]>>,
  { ok: true }
>;

export function planReadCommand(
  catalog: Pick<ReturnType<typeof createCatalog>, "describe">,
  scope: Scope,
  root: CommandCall,
  classifyArgument: ClassifyArgumentSource | undefined,
  sudo: (group: SudoGroup) => boolean,
) {
  const calls = [...commandCalls(root)];
  const composed = calls.length > (root.kind === "dockerExec" ? 2 : 1);
  const tools = new Map<CommandStage, NonNullable<ReturnType<typeof catalog.describe>>>();
  const commands = new Map<CommandStage, CheckedUtility & { readonly elevated: boolean }>();
  const limits = new Map<CommandCall, PipelineLimits>();
  const sources: CommandCall[] = [];
  const invalid = (reason: string) => ({ status: "denied", code: "INVALID", reason }) as const;
  const stale = { status: "denied", code: "STALE" } as const;
  const argumentAllowed = (source: CommandCall) => {
    const classification = classifyArgument?.(scope, source);
    return (
      classification === "public" ||
      (classification === undefined &&
        source.toolId === "hostname" &&
        !source.args.some((arg) => typeof arg === "string" && /^-I+$/.test(arg)))
    );
  };

  for (const { call, stdin, container } of calls) {
    if (call.kind === "pipeline") {
      if (call.revision !== commandPipelineRevision) return stale;
      continue;
    }
    const tool = catalog.describe(scope, call.toolId);
    if (!tool || tool.program || !tool.allowedArgs)
      return { status: "denied", code: "UNAVAILABLE" } as const;
    if (tool.revision !== call.revision) return stale;
    const [template] = tool.templates;
    if (
      (isDockerReadId(call.toolId) || isSystemSnapshotId(call.toolId)) &&
      template?.id !== call.toolId
    )
      return invalid("Untrusted command declaration");
    const checked = checkReadCommand(
      {
        id: call.toolId,
        executable: template?.executable,
        templateArgs: template?.args,
        allowedArgs: tool.allowedArgs,
      },
      call.kind === "dockerExec" ? [call.args[0]] : call.args,
      stdin,
    );
    if (!checked.ok) return invalid(checked.reason);
    if (
      (isSystemSnapshotId(checked.id) ||
        checked.id === "docker-stats" ||
        checked.id === "docker-network-inspect") &&
      (container || (call !== root && (root.kind !== "pipeline" || call !== root.args[0])))
    )
      return invalid(`${checked.id}: use alone or first in an outer pipeline`);
    if (composed && checked.id === "printenv")
      return invalid("Environment values are forbidden in composed commands");
    if (
      composed &&
      checked.id === "hostname" &&
      checked.args.some((arg) => typeof arg === "string" && /^-I+$/.test(arg))
    )
      return invalid("Hostname address lists are only supported in standalone commands");
    const group = readSudoGroup(checked.id, stdin, container);
    const elevated = call.sudo === true;
    if (elevated && !group)
      return invalid(`${checked.id}: sudo is unavailable for this command form`);
    if (elevated && group && !sudo(group))
      return {
        status: "denied",
        code: "DENIED",
        reason: `${checked.id}: ${group} sudo is disabled for this server`,
      } as const;
    if (elevated && ["cat", "head", "tail", "grep"].includes(checked.id))
      return invalid(
        `${checked.id}: sudo file reads on the SSH host require a guaranteed safe open of a regular file. This command cannot provide it.`,
      );
    tools.set(call, tool);
    commands.set(call, Object.freeze({ ...checked, elevated }));
  }

  const walks = calls.filter(({ call }) => call.toolId === "du").length;
  if (walks > 1) return invalid("Only one directory size traversal is allowed per command");

  for (const { call } of calls.reverse()) {
    if (call.kind === "pipeline") {
      let budget: PipelineLimits = { maxBytes: 4096, streams: ["stdout", "stderr"] };
      for (const [index, stage] of call.args.entries()) {
        const stageLimits = limits.get(stage)!;
        if (index < call.args.length - 1 && !stageLimits.streams.includes("stdout"))
          return invalid("Pipeline stage cannot supply stdout");
        budget = limitPipelineOutput(budget, stageLimits);
      }
      limits.set(call, budget);
      continue;
    }
    const tool = tools.get(call)!;
    let budget: PipelineLimits = { maxBytes: tool.result.maxBytes, streams: tool.streams };
    if (call.kind === "dockerExec") {
      limits.set(call, limitPipelineOutput(budget, limits.get(call.args[1])!));
      continue;
    }
    for (const word of call.args) {
      for (const part of commandParts(word)) {
        if (typeof part === "string" || !("_substitution" in part)) continue;
        const source = part._substitution;
        const sourceLimits = limits.get(source)!;
        if (!sourceLimits.streams.includes("stdout") || !argumentAllowed(source))
          return invalid("Substitution output is not authorized for process arguments");
        sources.push(source);
        budget = limitPipelineOutput(budget, sourceLimits);
      }
    }
    limits.set(call, budget);
  }

  return {
    status: "planned",
    composed,
    walks: walks > 0,
    ruleKeys: Object.freeze([...commands.values()].map(({ key }) => key)),
    command: (call: CommandStage) => commands.get(call)!,
    limits: (call: CommandCall) => limits.get(call)!,
    current: () =>
      [...tools.keys()].every(
        (call) => catalog.describe(scope, call.toolId)?.revision === call.revision,
      ) && sources.every(argumentAllowed),
  } as const;
}
