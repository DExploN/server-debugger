import type { CommandArgument, CommandCall, CommandInput, CommandPart } from "../contracts/command";
import { hasFields } from "./fields";
import { containerNamePattern, isContainerName } from "../domain/container";
import { dockerExecUtilities, rawPathPattern, readSudoGroup } from "../domain/read-command";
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

function utilityObject(properties: Record<string, unknown>) {
  return {
    ...object(properties),
    properties: { ...properties, sudo: { type: "boolean", default: false } },
  };
}

const raw = object({ _raw: { ...text, minLength: 1, pattern: rawPathPattern } });
const substitution = object({ _substitution: { $ref: "#/$defs/call" } });
function argumentSchema(allowSubstitution: boolean) {
  const part = { anyOf: allowSubstitution ? [text, raw, substitution] : [text, raw] };
  return {
    type: "array",
    maxItems: limits.items,
    items: {
      anyOf: [
        part,
        object({ _concat: { type: "array", minItems: 1, maxItems: limits.items, items: part } }),
      ],
    },
  };
}
const words = argumentSchema(true);
const dockerExecArgs = {
  type: "array",
  minItems: 2,
  maxItems: 2,
  prefixItems: [
    { ...identifier, pattern: containerNamePattern },
    object({
      toolId: { enum: dockerExecUtilities },
      revision: identifier,
      args: argumentSchema(false),
    }),
  ],
};
const utility = { $ref: "#/$defs/utility" };
const stages = { type: "array", minItems: 2, maxItems: 8, items: { $ref: "#/$defs/utility" } };
const definitions = {
  utility: utilityObject({
    toolId: { ...identifier, pattern: "^(?!docker-exec$)[^_]" },
    revision: identifier,
    args: words,
  }),
  call: {
    anyOf: [
      utility,
      object({ toolId: { const: "_pipeline" }, revision: identifier, args: stages }),
    ],
  },
};

export function commandSchema(toolId: string) {
  const args =
    toolId === "_pipeline"
      ? {
          ...stages,
          prefixItems: [
            {
              anyOf: [
                utility,
                utilityObject({
                  toolId: { const: "docker-exec" },
                  revision: identifier,
                  args: dockerExecArgs,
                }),
              ],
            },
          ],
        }
      : toolId === "docker-exec"
        ? dockerExecArgs
        : words;
  return {
    ...(readSudoGroup(toolId, false, false) ? utilityObject : object)({ target: identifier, args }),
    type: "object" as const,
    $defs: definitions,
  };
}

type CallPosition = "root" | "source" | "stage" | "substitution" | "container";

export function parseCommandInput(input: unknown): CommandInput | undefined {
  if (
    !hasFields(input, "toolId", "revision", "args") ||
    !(hasFields(input.args, "target", "args") || hasFields(input.args, "target", "args", "sudo"))
  )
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
    parse: (item: unknown, index: number) => T | undefined,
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
      const parsed = parse(item.value, index);
      if (parsed === undefined) return;
      items.push(parsed);
    }
    return Object.freeze(items);
  }

  function nested(value: unknown, depth: number, position: CallPosition) {
    if (
      !hasFields(value, "toolId", "revision", "args") &&
      !hasFields(value, "toolId", "revision", "args", "sudo")
    )
      return;
    return call(value.toolId, value.revision, value, depth, position);
  }

  function argument(
    value: unknown,
    depth: number,
    allowConcat: false,
    allowSubstitution: boolean,
  ): CommandPart | undefined;
  function argument(
    value: unknown,
    depth: number,
    allowConcat: true,
    allowSubstitution: boolean,
  ): CommandArgument | undefined;
  function argument(
    value: unknown,
    depth: number,
    allowConcat: boolean,
    allowSubstitution: boolean,
  ): CommandArgument | undefined {
    if (--nodes < 0) return;
    if (text(value, limits.textBytes, true)) return value;
    if (hasFields(value, "_raw") && text(value._raw, limits.textBytes)) {
      return Object.freeze({ _raw: value._raw });
    }
    if (allowSubstitution && hasFields(value, "_substitution")) {
      const child = nested(value._substitution, depth + 1, "substitution");
      if (child) return Object.freeze({ _substitution: child });
    }
    if (allowConcat && hasFields(value, "_concat")) {
      const parts = parseArray(value._concat, limits.items, (part) =>
        argument(part, depth, false, allowSubstitution),
      );
      if (parts?.length) return Object.freeze({ _concat: parts });
    }
  }

  function call(
    id: unknown,
    revision: unknown,
    fields: Record<"args", unknown>,
    depth: number,
    position: CallPosition,
  ): CommandCall | undefined {
    if (
      depth > limits.callDepth ||
      --calls < 0 ||
      --nodes < 0 ||
      !text(id, limits.identifierBytes) ||
      !text(revision, limits.identifierBytes)
    )
      return;

    const { args } = fields;
    const options: { sudo?: boolean } = {};
    if ("sudo" in fields) {
      if (
        !Object.hasOwn(fields, "sudo") ||
        typeof fields.sudo !== "boolean" ||
        id === "_pipeline" ||
        position === "container"
      )
        return;
      options.sudo = fields.sudo;
    }
    if (position === "container" && !dockerExecUtilities.some((utilityId) => id === utilityId))
      return;
    if (id === "_pipeline") {
      if (position !== "root" && position !== "substitution") return;
      const stages = parseArray(args, 8, (stage, index) => {
        const child = nested(
          stage,
          depth + 1,
          position === "root" && index === 0 ? "source" : "stage",
        );
        if (child && child.kind !== "pipeline") return child;
      });
      if (stages && stages.length >= 2) {
        return Object.freeze({ kind: "pipeline", toolId: id, revision, args: stages });
      }
    } else if (id === "docker-exec") {
      if (position !== "root" && position !== "source") return;
      const pair = parseArray<string | CommandCall>(args, 2, (item, index) => {
        if (index === 1) return nested(item, depth + 1, "container");
        if (--nodes >= 0 && isContainerName(item) && text(item, limits.identifierBytes))
          return item;
      });
      if (!pair) return;
      const [container, child] = pair;
      if (
        typeof container === "string" &&
        child &&
        typeof child !== "string" &&
        child.kind === "utility"
      ) {
        const args = Object.freeze([container, child] as const);
        return Object.freeze({ kind: "dockerExec", toolId: id, revision, args, ...options });
      }
    } else if (!id.startsWith("_")) {
      const words = parseArray(args, limits.items, (word) =>
        argument(word, depth, true, position !== "container"),
      );
      if (words)
        return Object.freeze({ kind: "utility", toolId: id, revision, args: words, ...options });
    }
  }

  const { target } = input.args;
  if (!text(target, limits.identifierBytes)) return;
  const command = call(input.toolId, input.revision, input.args, 1, "root");
  if (!command) return;
  const wireArgs = JSON.stringify(
    { target, args: command.args, ...("sudo" in command && { sudo: command.sudo }) },
    (key, value: unknown) => (key === "kind" ? undefined : value),
  );
  if (utf8Size(wireArgs) <= limits.inputBytes) return Object.freeze({ target, command });
}

export function* commandCalls(
  call: CommandCall,
  stdin = false,
  container = false,
): Generator<{ call: CommandCall; stdin: boolean; container: boolean }> {
  yield { call, stdin, container };
  if (call.kind === "pipeline") {
    for (const [index, stage] of call.args.entries()) yield* commandCalls(stage, index > 0);
    return;
  }
  if (call.kind === "dockerExec") {
    yield* commandCalls(call.args[1], false, true);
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
