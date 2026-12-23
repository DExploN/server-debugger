import type { Plan, Resource } from "../domain/action";
import { parsePipeline, pipelineId, pipelineRevision } from "../domain/pipeline";
import type { Sink, Stage } from "../domain/pipeline";
import { pipelineLimits } from "./pipeline-contract";
import type { Scope, Target } from "./session";
import type { createCatalog } from "./plugins/catalog";

export function createPipelinePlanner(
  catalog: Pick<ReturnType<typeof createCatalog>, "describe">,
  resolveTarget: (alias: string) => Target | undefined,
) {
  return async function planPipeline(
    scope: Scope,
    stages: readonly Stage[],
    sink?: Sink,
    callId = pipelineId,
  ): Promise<Plan> {
    const parsed = parsePipeline({ stages, ...(sink && { sink }) });
    const source = parsed?.stages[0];
    if (!parsed || source?.toolId !== "cat") throw new TypeError("Invalid pipeline");
    const target = resolveTarget(source.target);
    if (!target) throw new TypeError("Unavailable pipeline target");

    const templates = pipelineLimits(catalog, scope, parsed.stages);

    const resources: Resource[] = [
      { kind: "file", targetId: target.id, path: source.path, access: "read" },
    ];
    const destination = parsed.sink && {
      kind: "file" as const,
      targetId: target.id,
      path: parsed.sink.path,
      access: "write" as const,
    };
    if (destination) resources.push(destination);
    return {
      scope,
      callId,
      utilityVersion: pipelineRevision,
      delivery: "agent",
      effect: destination ? "write" : "read",
      action: {
        kind: "ssh",
        command: { kind: "pipeline", stages: parsed.stages, ...templates },
        targetIds: [target.id],
        resources,
        ...(destination && {
          redirect: { mode: parsed.sink?.mode === "replace" ? ">" : ">>", destination },
        }),
      },
    };
  };
}
