import type { CommandArgument, CommandCall, CommandInput, CommandPart } from "../contracts/command";
import { hasFields } from "./fields";
import { rawPathPattern } from "../domain/read-command";
import { utf8Size } from "../domain/disclosure";

const limits = {
  callDepth: 8,
  calls: 32,
  nodes: 256,
  items: 64,
  textBytes: 4096,
  inputBytes: 32_768,
  identifierBytes: 128,
};

const text = { type: "string", maxLength: limits.textBytes };
const identifier = { type: "string", minLength: 1, maxLength: limits.identifierBytes };

function object(properties: Record<string, unknown>) {
  return {
    type: "object",
    additionalProperties: false,
    required: Object.keys(properties),
    properties,
  };
}

const raw = object({ _raw: { ...text, minLength: 1, pattern: rawPathPattern } });
const substitution = object({ _substitution: { $ref: "#/$defs/call" } });
const part = { anyOf: [text, raw, substitution] };
const words = {
  type: "array",
  maxItems: limits.items,
  items: {
    anyOf: [
      part,
      object({ _concat: { type: "array", minItems: 1, maxItems: limits.items, items: part } }),
    ],
  },
};
const stages = { type: "array", minItems: 2, maxItems: 8, items: { $ref: "#/$defs/utility" } };
const definitions = {
  utility: object({
    toolId: { ...identifier, pattern: "^[^_]" },
    revision: identifier,
    args: words,
  }),
  call: {
    anyOf: [
      { $ref: "#/$defs/utility" },
      object({ toolId: { const: "_pipeline" }, revision: identifier, args: stages }),
    ],
  },
};

export function commandSchema(pipeline: boolean) {
  return {
    ...object({ target: identifier, args: pipeline ? stages : words }),
    type: "object" as const,
    $defs: definitions,
  };
}

export function parseCommandInput(input: unknown): CommandInput | undefined {
  if (!hasFields(input, "toolId", "revision", "args") || !hasFields(input.args, "target", "args"))
    return;

  let calls = limits.calls;
  let nodes = limits.nodes;
  let remainingBytes = limits.inputBytes;

  function text(value: unknown, max: number, allowEmpty = false): value is string {
    if (
      typeof value !== "string" ||
      value.length > max ||
      (!allowEmpty && !value.trim()) ||
      value.includes("\0") ||
      !value.isWellFormed()
    )
      return false;
    const bytes = utf8Size(value);
    remainingBytes -= bytes;
    return bytes <= max && remainingBytes >= 0;
  }

  function parseArray<T>(
    value: unknown,
    max: number,
    parse: (item: unknown) => T | undefined,
  ): readonly T[] | undefined {
    if (
      !Array.isArray(value) ||
      value.length > max ||
      Reflect.ownKeys(value).length !== value.length + 1
    )
      return;
    const items: T[] = [];
    for (let index = 0; index < value.length; index++) {
      const item = Object.getOwnPropertyDescriptor(value, index);
      if (!item || !Object.hasOwn(item, "value")) return;
      const parsed = parse(item.value);
      if (parsed === undefined) return;
      items.push(parsed);
    }
    return Object.freeze(items);
  }

  function nested(value: unknown, depth: number, allowPipeline: boolean) {
    if (!hasFields(value, "toolId", "revision", "args")) return;
    return call(value.toolId, value.revision, value.args, depth, allowPipeline);
  }

  function argument(value: unknown, depth: number, allowConcat: false): CommandPart | undefined;
  function argument(value: unknown, depth: number, allowConcat: true): CommandArgument | undefined;
  function argument(
    value: unknown,
    depth: number,
    allowConcat: boolean,
  ): CommandArgument | undefined {
    if (--nodes < 0) return;
    if (text(value, limits.textBytes, true)) return value;
    if (hasFields(value, "_raw") && text(value._raw, limits.textBytes)) {
      return Object.freeze({ _raw: value._raw });
    }
    if (hasFields(value, "_substitution")) {
      const child = nested(value._substitution, depth + 1, true);
      if (child) return Object.freeze({ _substitution: child });
    }
    if (allowConcat && hasFields(value, "_concat")) {
      const parts = parseArray(value._concat, limits.items, (part) => argument(part, depth, false));
      if (parts?.length) return Object.freeze({ _concat: parts });
    }
  }

  function call(
    id: unknown,
    revision: unknown,
    args: unknown,
    depth: number,
    allowPipeline: boolean,
  ): CommandCall | undefined {
    if (
      depth > limits.callDepth ||
      --calls < 0 ||
      --nodes < 0 ||
      !text(id, limits.identifierBytes) ||
      !text(revision, limits.identifierBytes)
    )
      return;

    if (id === "_pipeline") {
      if (!allowPipeline) return;
      const stages = parseArray(args, 8, (stage) => {
        const child = nested(stage, depth + 1, false);
        if (child?.kind === "utility") return child;
      });
      if (stages && stages.length >= 2) {
        return Object.freeze({ kind: "pipeline", toolId: id, revision, args: stages });
      }
    } else if (!id.startsWith("_")) {
      const words = parseArray(args, limits.items, (word) => argument(word, depth, true));
      if (words) return Object.freeze({ kind: "utility", toolId: id, revision, args: words });
    }
  }

  const { target, args } = input.args;
  if (!text(target, limits.identifierBytes)) return;
  const command = call(input.toolId, input.revision, args, 1, true);
  if (!command) return;
  const wireArgs = JSON.stringify({ target, args: command.args }, (key, value: unknown) =>
    key === "kind" ? undefined : value,
  );
  if (utf8Size(wireArgs) <= limits.inputBytes) return Object.freeze({ target, command });
}

export function* commandCalls(
  call: CommandCall,
  stdin = false,
): Generator<{ call: CommandCall; stdin: boolean }> {
  yield { call, stdin };
  if (call.kind === "pipeline") {
    for (const [index, stage] of call.args.entries()) yield* commandCalls(stage, index > 0);
    return;
  }
  for (const word of call.args) {
    for (const part of commandParts(word)) {
      if (typeof part !== "string" && "_substitution" in part) {
        yield* commandCalls(part._substitution);
      }
    }
  }
}

export function commandParts(word: CommandArgument): readonly CommandPart[] {
  return typeof word !== "string" && "_concat" in word ? word._concat : [word];
}
