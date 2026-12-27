import type { CommandArgument, CommandCall, UtilityCall } from "../contracts/command";
import type { Plan } from "../domain/action";
import type { DataClass } from "../domain/disclosure";
import { parsePipeline, pipelineRevision, type PipelineLimits } from "../domain/pipeline";
import { checkReadCommand } from "../domain/policy";
import { commandCalls, commandParts } from "./command-input";
import { limitPipelineOutput, pipelineLimits } from "./pipeline-contract";
import type { Scope, Target } from "./session";
import type { createCatalog } from "./plugins/catalog";

export const commandPipelineRevision = "1";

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
) {
  const calls = [...commandCalls(root)];
  const tools = new Map<UtilityCall, NonNullable<ReturnType<typeof catalog.describe>>>();
  const commands = new Map<UtilityCall, CheckedUtility>();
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

  for (const { call, stdin } of calls) {
    if (call.kind === "pipeline") {
      if (call.revision !== commandPipelineRevision) return stale;
      continue;
    }
    const tool = catalog.describe(scope, call.toolId);
    if (!tool || tool.program || !tool.allowedArgs)
      return { status: "denied", code: "UNAVAILABLE" } as const;
    if (tool.revision !== call.revision) return stale;
    const checked = checkReadCommand(
      { id: call.toolId, executable: tool.templates[0]?.executable, allowedArgs: tool.allowedArgs },
      call.args,
      stdin,
    );
    if (!checked.ok) return invalid(checked.reason);
    if (calls.length > 1 && checked.id === "printenv")
      return invalid("Environment values are forbidden in composed commands");
    tools.set(call, tool);
    commands.set(call, Object.freeze(checked));
  }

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
    composed: calls.length > 1,
    command: (call: UtilityCall) => commands.get(call)!,
    limits: (call: CommandCall) => limits.get(call)!,
    current: () =>
      [...tools.keys()].every(
        (call) => catalog.describe(scope, call.toolId)?.revision === call.revision,
      ) && sources.every(argumentAllowed),
  } as const;
}

export function createPipelinePlanner(
  catalog: Pick<ReturnType<typeof createCatalog>, "describe">,
  resolveTarget: (alias: string) => Target | undefined,
) {
  return function planPipeline(scope: Scope, input: unknown, callId: string): Plan {
    const parsed = parsePipeline(input);
    const source = parsed?.stages[0];
    if (!parsed || source?.toolId !== "cat") throw new TypeError("Invalid pipeline");
    const target = resolveTarget(parsed.target);
    if (!target) throw new TypeError("Unavailable pipeline target");

    return {
      scope,
      callId,
      utilityVersion: pipelineRevision,
      delivery: "agent",
      effect: "read",
      action: {
        kind: "ssh",
        command: {
          kind: "pipeline",
          ...parsed,
          limits: pipelineLimits(catalog, scope, parsed.target, parsed.stages),
        },
        targetIds: [target.id],
        resources: [{ kind: "file", targetId: target.id, path: source.path, access: "read" }],
      },
    };
  };
}
