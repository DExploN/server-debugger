import type { ToolSpec } from "../contracts/plugin";
import { pipelineTemplate } from "../domain/pipeline";
import type { PipelineLimits, Stage } from "../domain/pipeline";
import type { Scope } from "./session";

export function limitPipelineOutput(limits: PipelineLimits, stage: PipelineLimits): PipelineLimits {
  return {
    maxBytes: Math.min(limits.maxBytes, stage.maxBytes),
    streams: limits.streams.filter((stream) => stage.streams.includes(stream)),
  };
}

type Catalog = {
  describe(scope: Scope, id: string): (ToolSpec & { readonly revision: string }) | undefined;
};

export function pipelineInput(tool: ToolSpec, id: Stage["toolId"]) {
  const name =
    id === "cat" ? "path" : id === "grep" ? "pattern" : id === "sort" ? "reverse" : "lines";
  const [template] = tool.templates;
  const shape = pipelineTemplate(id);
  const target = tool.input.target;
  const argument = tool.input[name];
  const fileInput = id === "grep" && tool.input.path?.type === "string" && tool.input.path.required;
  const argumentType =
    id === "cat" || id === "grep" ? "string" : id === "sort" ? "boolean" : "number";
  if (
    tool.id !== id ||
    tool.program ||
    tool.templates.length !== 1 ||
    template?.target !== "target" ||
    template.executable !== shape.executable ||
    JSON.stringify(template.args) !== JSON.stringify(shape.args) ||
    tool.result.type !== "text" ||
    Object.keys(tool.input).length !== (fileInput || id === "sort" ? 3 : 2) ||
    target?.type !== "string" ||
    !target.required ||
    !argument?.required ||
    argument.type !== argumentType ||
    (id === "sort" && (tool.input.unique?.type !== "boolean" || !tool.input.unique.required))
  )
    return;
  return { target, argument };
}

export function pipelineLimits(
  catalog: Catalog,
  scope: Scope,
  alias: string,
  stages: readonly Stage[],
): PipelineLimits {
  let limits: PipelineLimits = { maxBytes: 4096, streams: ["stdout", "stderr"] };
  for (const stage of stages) {
    const tool = catalog.describe(scope, stage.toolId);
    const input = tool && pipelineInput(tool, stage.toolId);
    if (!tool || !input || tool.revision !== stage.revision)
      throw new TypeError("Unavailable pipeline template");
    const { argument, target } = input;
    const value =
      stage.toolId === "cat"
        ? stage.path
        : stage.toolId === "grep"
          ? stage.pattern
          : stage.toolId === "sort"
            ? stage.reverse
            : stage.lines;
    const valid =
      typeof value === "string"
        ? argument.type === "string" &&
          value.length >= argument.minLength &&
          value.length <= argument.maxLength
        : typeof value === "number"
          ? argument.type === "number" && value >= argument.min && value <= argument.max
          : argument.type === "boolean";
    if (!valid || alias.length < target.minLength || alias.length > target.maxLength) {
      throw new TypeError("Pipeline argument exceeds template limits");
    }
    limits = limitPipelineOutput(limits, { maxBytes: tool.result.maxBytes, streams: tool.streams });
  }
  return limits;
}
