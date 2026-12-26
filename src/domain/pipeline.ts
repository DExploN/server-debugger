import { utf8Size } from "./disclosure.js";

export type Stage = { readonly revision: string } & (
  | { readonly toolId: "cat"; readonly path: string }
  | { readonly toolId: "grep"; readonly pattern: string }
  | { readonly toolId: "sort"; readonly reverse: boolean; readonly unique: boolean }
  | { readonly toolId: "head" | "tail"; readonly lines: number }
);

export interface PipelineLimits {
  readonly maxBytes: number;
  readonly streams: readonly ("stdout" | "stderr")[];
}

export const pipelineId = "pipeline";
export const pipelineRevision = "2";

const templates = {
  cat: { executable: "/usr/bin/cat", args: ["--", { type: "path", parameter: "path" }] },
  grep: { executable: "/usr/bin/grep", args: ["-aF", "--"] },
  head: { executable: "/usr/bin/head", args: ["-n"] },
  sort: { executable: "/usr/bin/sort", args: [] },
  tail: { executable: "/usr/bin/tail", args: ["-n"] },
} as const;

export function pipelineTemplate<Id extends Stage["toolId"]>(id: Id) {
  return templates[id];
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

export function sshReadPath(value: unknown): value is string {
  return text(value, 4095) && value.startsWith("/");
}

export function isGrepPattern(value: unknown): value is string {
  return text(value, 1024) && !value.includes("\n");
}

function stage(value: unknown, first: boolean): Stage | undefined {
  const common = ["toolId", "revision"];
  if (!(
    fields(value, ...common, "path") ||
    fields(value, ...common, "pattern") ||
    fields(value, ...common, "reverse", "unique") ||
    fields(value, ...common, "lines")
  ))
    return;
  const { toolId, revision } = value;
  if (!text(revision, 128)) return;
  if (first && toolId === "cat" && "path" in value && sshReadPath(value.path)) {
    return { toolId, revision, path: value.path };
  }
  if (!first && toolId === "grep" && "pattern" in value && isGrepPattern(value.pattern)) {
    return { toolId, revision, pattern: value.pattern };
  }
  if (
    !first &&
    toolId === "sort" &&
    typeof value.reverse === "boolean" &&
    typeof value.unique === "boolean"
  ) {
    return { toolId, revision, reverse: value.reverse, unique: value.unique };
  }
  if (
    !first &&
    (toolId === "head" || toolId === "tail") &&
    "lines" in value &&
    typeof value.lines === "number" &&
    Number.isSafeInteger(value.lines) &&
    value.lines >= 1 &&
    value.lines <= 1000
  ) {
    return { toolId, revision, lines: value.lines };
  }
}

export function parsePipeline(
  value: unknown,
): { target: string; stages: readonly Stage[] } | undefined {
  if (!fields(value, "target", "stages") || !text(value.target, 128)) return;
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
    if (!checked) return;
    stages.push(checked);
  }
  return { target: value.target, stages };
}
