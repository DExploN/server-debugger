import { utf8Size } from "./disclosure";

export type Stage = { readonly target: string; readonly revision: string } & (
  | { readonly toolId: "cat"; readonly path: string }
  | { readonly toolId: "grep"; readonly pattern: string }
  | { readonly toolId: "tail"; readonly lines: number }
);

export interface PipelineLimits {
  readonly maxBytes: number;
  readonly streams: readonly ("stdout" | "stderr")[];
}

export interface Sink {
  readonly mode: "replace" | "append";
  readonly target: string;
  readonly path: string;
}

export const pipelineId = "pipeline";
export const pipelineRevision = "1";

export function pipelineTemplate(id: Stage["toolId"]) {
  switch (id) {
    case "cat":
      return {
        executable: "/usr/bin/cat",
        args: ["--", { type: "path", parameter: "path" }],
      } as const;
    case "grep":
      return { executable: "/usr/bin/grep", args: ["-aF", "--"] } as const;
    case "tail":
      return { executable: "/usr/bin/tail", args: ["-n"] } as const;
  }
}

function fields(value: unknown, ...names: string[]): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    (Object.getPrototypeOf(value) === null || Object.getPrototypeOf(value) === Object.prototype) &&
    Reflect.ownKeys(value).length === names.length &&
    names.every((name) => {
      const field = Object.getOwnPropertyDescriptor(value, name);
      return field !== undefined && Object.hasOwn(field, "value");
    })
  );
}

function text(value: unknown, limit: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !value.includes("\0") &&
    !/[\uD800-\uDFFF]/u.test(value) &&
    utf8Size(value) <= limit
  );
}

export function pipelinePath(value: unknown): value is string {
  return (
    text(value, 4095) &&
    value.startsWith("/") &&
    value
      .slice(1)
      .split("/")
      .every((part) => part && part !== "." && part !== "..")
  );
}

function stage(value: unknown, first: boolean): Stage | undefined {
  const common = ["toolId", "target", "revision"];
  if (!(
    fields(value, ...common, "path") ||
    fields(value, ...common, "pattern") ||
    fields(value, ...common, "lines")
  ))
    return;
  const { toolId, target, revision } = value;
  if (!text(target, 128) || !text(revision, 32768)) return;
  if (first && toolId === "cat" && "path" in value && pipelinePath(value.path)) {
    return { toolId, target, revision, path: value.path };
  }
  if (
    !first &&
    toolId === "grep" &&
    "pattern" in value &&
    text(value.pattern, 1024) &&
    !value.pattern.includes("\n")
  ) {
    return { toolId, target, revision, pattern: value.pattern };
  }
  if (
    !first &&
    toolId === "tail" &&
    "lines" in value &&
    typeof value.lines === "number" &&
    Number.isSafeInteger(value.lines) &&
    value.lines >= 1 &&
    value.lines <= 1000
  ) {
    return { toolId, target, revision, lines: value.lines };
  }
}

export function parsePipeline(
  value: unknown,
): { stages: readonly Stage[]; sink?: Sink } | undefined {
  const withSink = fields(value, "stages", "sink");
  if (!withSink && !fields(value, "stages")) return;
  const raw = value.stages;
  if (
    !Array.isArray(raw) ||
    raw.length < 2 ||
    raw.length > 8 ||
    Reflect.ownKeys(raw).length !== raw.length + 1
  )
    return;

  const stages: Stage[] = [];
  for (let index = 0; index < raw.length; index++) {
    const entry = Object.getOwnPropertyDescriptor(raw, index);
    const checked = entry && Object.hasOwn(entry, "value") && stage(entry.value, index === 0);
    if (!checked || (stages[0] && checked.target !== stages[0].target)) return;
    stages.push(checked);
  }

  if (!withSink) return { stages };
  const { sink } = value;
  if (
    !fields(sink, "mode", "target", "path") ||
    (sink.mode !== "replace" && sink.mode !== "append") ||
    typeof sink.target !== "string" ||
    sink.target !== stages[0]?.target ||
    !pipelinePath(sink.path)
  )
    return;
  if (stages[0]?.toolId === "cat" && sink.path === stages[0].path) return;
  return { stages, sink: { mode: sink.mode, target: sink.target, path: sink.path } };
}
