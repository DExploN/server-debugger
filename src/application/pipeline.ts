import type { Plan } from "../domain/action";
import { parsePipeline, pipelineRevision } from "../domain/pipeline";
import { pipelineLimits } from "./pipeline-contract";
import type { Scope, Target } from "./session";
import type { createCatalog } from "./plugins/catalog";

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
