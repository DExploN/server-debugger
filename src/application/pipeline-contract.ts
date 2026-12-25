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
    tool.templates.length !== 1 ||
    template?.target !== "target" ||
    template.executable !== shape.executable ||
    JSON.stringify(template.args) !== JSON.stringify(shape.args) ||
    tool.result.type !== "text" ||
    Object.entries(tool.input).some(
      ([key, field]) =>
        key !== "target" &&
        key !== name &&
        (id !== "cat" ||
          field.required ||
          !["start_line", "end_line", "continuation"].includes(key)),
    ) ||
    target?.type !== "string" ||
    !target.required ||
    !argument?.required ||
    argument.type !== (id === "tail" ? "number" : "string")
  )
    return;
  return { target, argument };
}

export function pipelineLimits(
  catalog: Catalog,
  scope: Scope,
  stages: readonly Stage[],
): { readonly limits: PipelineLimits; readonly templateInputs: readonly ToolSpec["input"][] } {
  let maxBytes = 4096;
  let streams: ToolSpec["streams"] = ["stdout", "stderr"];
  const templateInputs: ToolSpec["input"][] = [];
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
    if (
      !valid ||
      stage.target.length < target.minLength ||
      stage.target.length > target.maxLength
    ) {
      throw new TypeError("Pipeline argument exceeds template limits");
    }
    templateInputs.push(tool.input);
    maxBytes = Math.min(maxBytes, tool.result.maxBytes);
    streams = streams.filter((stream) => tool.streams.includes(stream));
  }
  return { limits: { maxBytes, streams }, templateInputs };
}
