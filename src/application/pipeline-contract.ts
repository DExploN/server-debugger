import type { ToolSpec } from "../contracts/plugin";
import { pipelineTemplate } from "../domain/pipeline";
import type { PipelineLimits, Stage } from "../domain/pipeline";
import type { Scope } from "./session";

type Catalog = {
  describe(scope: Scope, id: string): (ToolSpec & { readonly revision: string }) | undefined;
};

export function pipelineInput(tool: ToolSpec, id: Stage["toolId"]) {
  const name = id === "cat" ? "path" : id === "grep" ? "pattern" : "lines";
  const [template] = tool.templates;
  const shape = pipelineTemplate(id);
  const target = tool.input.target;
  const argument = tool.input[name];
  if (
    tool.id !== id ||
    tool.program ||
    tool.templates.length !== 1 ||
    template?.target !== "target" ||
    template.executable !== shape.executable ||
    JSON.stringify(template.args) !== JSON.stringify(shape.args) ||
    tool.result.type !== "text" ||
    Object.keys(tool.input).length !== 2 ||
    target?.type !== "string" ||
    !target.required ||
    !argument?.required ||
    argument.type !== (id === "cat" || id === "grep" ? "string" : "number")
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
  let maxBytes = 4096;
  let streams: ToolSpec["streams"] = ["stdout", "stderr"];
  for (const stage of stages) {
    const tool = catalog.describe(scope, stage.toolId);
    const input = tool && pipelineInput(tool, stage.toolId);
    if (!tool || !input || tool.revision !== stage.revision)
      throw new TypeError("Unavailable pipeline template");
    const { argument, target } = input;
    const value =
      stage.toolId === "cat" ? stage.path : stage.toolId === "grep" ? stage.pattern : stage.lines;
    const valid =
      typeof value === "string"
        ? argument.type === "string" &&
          value.length >= argument.minLength &&
          value.length <= argument.maxLength
        : argument.type === "number" && value >= argument.min && value <= argument.max;
    if (!valid || alias.length < target.minLength || alias.length > target.maxLength) {
      throw new TypeError("Pipeline argument exceeds template limits");
    }
    maxBytes = Math.min(maxBytes, tool.result.maxBytes);
    streams = streams.filter((stream) => tool.streams.includes(stream));
  }
  return { maxBytes, streams };
}
