import type { ToolSpec } from "../../contracts/plugin";
import type { FormField, FormSpec, Scalar, SdkMessage } from "../../contracts/sdk";
import { parseCommandInput } from "../command-input";
import { hasFields } from "../fields";

type File = Extract<SdkMessage, { op: "compare" }>["from"];
type Args = Readonly<Record<string, Scalar>>;

function bounded(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= max &&
    !value.includes("\0") &&
    !/[\uD800-\uDFFF]/u.test(value)
  );
}

function text(value: unknown, max: number): value is string {
  return bounded(value, max) && value.trim().length > 0;
}

function label(value: unknown): value is string {
  if (!text(value, 160) || /[<>]|\b\w+:\/\/|\b(?:javascript|data):/i.test(value)) return false;
  for (const character of value) if (character.charCodeAt(0) < 32) return false;
  return true;
}

export function sdkIdentifier(value: unknown): value is string {
  return (
    text(value, 128) &&
    /^[a-zA-Z][a-zA-Z0-9_.-]*$/.test(value) &&
    !Object.hasOwn(Object.prototype, value)
  );
}

function ref(value: unknown): value is string {
  return text(value, 256) && /^[a-zA-Z0-9_.:-]+$/.test(value);
}

function path(value: unknown): value is string {
  return (
    text(value, 4096) &&
    value.startsWith("/") &&
    value.split("/").every((part) => part !== "." && part !== "..")
  );
}

function file(value: unknown): value is File {
  return hasFields(value, "serverId", "path") && ref(value.serverId) && path(value.path);
}

export function sdkScalar(value: unknown): value is Scalar {
  return (
    bounded(value, 65536) ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function args(value: unknown): value is Args {
  if (!value || typeof value !== "object") return false;
  const keys = Reflect.ownKeys(value);
  return (
    keys.length <= 64 &&
    keys.every(sdkIdentifier) &&
    hasFields(value, ...keys) &&
    keys.every((key) => key !== "approved" && key !== "confirmed" && sdkScalar(value[key]))
  );
}

function formField(value: unknown): value is FormField {
  return (
    hasFields(value, "id", "label", "type", "privacy", "required") &&
    sdkIdentifier(value.id) &&
    label(value.label) &&
    (value.type === "text" || value.type === "number" || value.type === "boolean") &&
    (value.privacy === "public" || value.privacy === "private" || value.privacy === "secret") &&
    typeof value.required === "boolean"
  );
}

function form(value: unknown): value is FormSpec {
  if (!hasFields(value, "title", "fields") || !label(value.title) || !Array.isArray(value.fields))
    return false;
  const fields: unknown[] = value.fields;
  return (
    fields.length > 0 &&
    fields.length <= 16 &&
    fields.every(formField) &&
    new Set(fields.map(({ id }) => id)).size === fields.length
  );
}

// Snapshot data descriptors only. Bound the entire message before a port sees any fields.
function messageData(value: unknown): unknown {
  let remaining = 524288;
  const op =
    typeof value === "object" && value && Object.getOwnPropertyDescriptor(value, "op")?.value;
  // A command level can include a call, its words, a concat, its parts and a substitution.
  const maxDepth = op === "ssh" || op === "runPipeline" ? 42 : 8;
  function copy(input: unknown, depth: number): unknown {
    if (depth > maxDepth || --remaining < 0) throw new TypeError();
    if (typeof input === "string") {
      remaining -= input.length * 3;
      if (remaining < 0 || !bounded(input, 65536)) throw new TypeError();
      return input;
    }
    if (sdkScalar(input)) return input;
    if (input === null || typeof input !== "object") throw new TypeError();
    const array = Array.isArray(input);
    const proto: unknown = Object.getPrototypeOf(input);
    if (
      array
        ? proto !== Array.prototype || input.length > 64
        : proto !== null && proto !== Object.prototype
    )
      throw new TypeError();
    const keys = Reflect.ownKeys(input);
    if (keys.length > 65 || (array && keys.length !== input.length + 1)) throw new TypeError();
    const output: object = array ? [] : (Object.create(null) as object);
    for (const key of keys) {
      if (array && key === "length") continue;
      if (typeof key !== "string" || !bounded(key, 128)) throw new TypeError();
      if (
        array &&
        (!/^\d+$/.test(key) || String(Number(key)) !== key || Number(key) >= input.length)
      )
        throw new TypeError();
      remaining -= key.length * 3;
      const field = Object.getOwnPropertyDescriptor(input, key);
      if (!field?.enumerable || !Object.hasOwn(field, "value")) throw new TypeError();
      Object.defineProperty(output, key, { enumerable: true, value: copy(field.value, depth + 1) });
    }
    return Object.freeze(output);
  }
  return copy(value, 0);
}

export function parseSdk(raw: unknown): SdkMessage | undefined {
  let data: unknown;
  try {
    data = messageData(raw);
  } catch {
    return;
  }
  if (!data || typeof data !== "object" || !("op" in data)) return;
  switch (data.op) {
    case "commandRevision":
      if (
        hasFields(data, "op", "toolId") &&
        (data.toolId === "_pipeline" || sdkIdentifier(data.toolId))
      )
        return { op: data.op, toolId: data.toolId };
      return;
    case "ssh":
      if (
        hasFields(data, "op", "toolId", "revision", "args") &&
        sdkIdentifier(data.toolId) &&
        typeof data.revision === "string" &&
        hasFields(data.args, "target", "args") &&
        parseCommandInput({ toolId: data.toolId, revision: data.revision, args: data.args })
      )
        return { op: data.op, toolId: data.toolId, revision: data.revision, args: data.args };
      return;
    case "invoke":
      if (hasFields(data, "op", "toolId", "args") && sdkIdentifier(data.toolId) && args(data.args))
        return { op: data.op, toolId: data.toolId, args: data.args };
      return;
    case "proposeSsh":
      if (
        hasFields(data, "op", "target", "command", "purpose", "details") &&
        ref(data.target) &&
        text(data.command, 4096) &&
        text(data.purpose, 2048) &&
        text(data.details, 8192)
      )
        return {
          op: data.op,
          target: data.target,
          command: data.command,
          purpose: data.purpose,
          details: data.details,
        };
      return;
    case "readFile":
      if (hasFields(data, "op", "target", "path") && ref(data.target) && path(data.path))
        return { op: data.op, target: data.target, path: data.path };
      return;
    case "compare":
      if (hasFields(data, "op", "from", "to") && file(data.from) && file(data.to))
        return { op: data.op, from: data.from, to: data.to };
      return;
    case "writeFile":
      if (hasFields(data, "op", "diffId") && ref(data.diffId))
        return { op: data.op, diffId: data.diffId };
      return;
    case "runPipeline":
      if (
        hasFields(data, "op", "revision", "args") &&
        typeof data.revision === "string" &&
        hasFields(data.args, "target", "args") &&
        parseCommandInput({ toolId: "_pipeline", revision: data.revision, args: data.args })
      )
        return { op: data.op, revision: data.revision, args: data.args };
      return;
    case "form":
    case "editor":
      if (
        hasFields(data, "op", "schema") &&
        form(data.schema) &&
        (data.op !== "editor" ||
          (data.schema.fields.length === 1 && data.schema.fields[0]?.type === "text"))
      )
        return { op: data.op, schema: data.schema };
      return;
    case "table":
    case "read":
    case "save":
      if (hasFields(data, "op", "resultId") && ref(data.resultId))
        return { op: data.op, resultId: data.resultId };
      return;
    case "filter":
      if (
        hasFields(data, "op", "resultId", "pattern") &&
        ref(data.resultId) &&
        text(data.pattern, 1024)
      )
        return { op: data.op, resultId: data.resultId, pattern: data.pattern };
  }
}

export function matchesToolInput(
  input: ToolSpec["input"],
  args: unknown,
): args is Readonly<Record<string, Scalar>> {
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  const values = args as Record<string, unknown>;
  return (
    Object.entries(input).every(([key, field]) => {
      const value = values[key];
      if (!Object.hasOwn(args, key)) return !field.required;
      switch (field.type) {
        case "string":
          return (
            typeof value === "string" &&
            value.length >= field.minLength &&
            value.length <= field.maxLength
          );
        case "number":
          return typeof value === "number" && value >= field.min && value <= field.max;
        case "boolean":
          return typeof value === "boolean";
      }
    }) && Object.keys(args).every((key) => Object.hasOwn(input, key))
  );
}
