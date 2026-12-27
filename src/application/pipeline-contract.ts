import type { ToolSpec } from "../contracts/plugin";
import { pipelineTemplate } from "../domain/pipeline";
import type { PipelineLimits, Stage } from "../domain/pipeline";

export function limitPipelineOutput(limits: PipelineLimits, stage: PipelineLimits): PipelineLimits {
  return {
    maxBytes: Math.min(limits.maxBytes, stage.maxBytes),
    streams: limits.streams.filter((stream) => stage.streams.includes(stream)),
  };
}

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
