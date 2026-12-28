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

const templates = {
  cat: { executable: "cat", args: ["--", { type: "path", parameter: "path" }] },
  grep: { executable: "grep", args: ["-aF", "--"] },
  head: { executable: "head", args: ["-n"] },
  sort: { executable: "sort", args: [] },
  tail: { executable: "tail", args: ["-n"] },
} as const;

export function pipelineTemplate<Id extends Stage["toolId"]>(id: Id) {
  return templates[id];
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
