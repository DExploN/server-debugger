import { hasFields } from "./shape";
import { isPluginSourcePath, pluginExamples } from "./draft-path";
import type { SdkCapability } from "./sdk";

export interface ToolSummary {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly revision?: string;
}

type InputField = { readonly required: boolean } & (
  | { readonly type: "string"; readonly minLength: number; readonly maxLength: number }
  | { readonly type: "number"; readonly min: number; readonly max: number }
  | { readonly type: "boolean" }
);

interface SshTemplate {
  readonly id: string;
  readonly target: string;
  readonly executable: string;
  readonly args: readonly (string | { readonly type: "path"; readonly parameter: "path" })[];
}

export interface ToolSpec extends ToolSummary {
  readonly version: string;
  readonly sdkVersion: string;
  readonly input: Readonly<Record<string, InputField>>;
  readonly capabilities: readonly (SdkCapability | "sftp")[];
  readonly program?: PluginProgram;
  readonly templates: readonly SshTemplate[];
  readonly result: {
    readonly type: "text" | "json";
    readonly maxBytes: number;
  };
  readonly proposalSql?: string;
  readonly streams: readonly ("stdout" | "stderr")[];
}

export interface PluginProgram {
  readonly entry: string;
  readonly files: Readonly<Record<string, string>>;
}

export { pluginExamples } from "./draft-path";
const sdkCapabilities: readonly SdkCapability[] = [
  "ssh",
  "ssh-proposal",
  "files",
  "sql",
  "pipeline",
  "form",
  "editor",
  "table",
  "results",
  "invoke",
];

export interface ToolCall {
  readonly key: {
    readonly profileId: string;
    readonly sessionId: string;
    readonly chatId: string;
    readonly dialogId: string;
    readonly turnId: string;
    readonly callId: string;
  };
  readonly toolId: string;
  readonly revision: string;
  readonly args: unknown;
}

/** A declaration selected by the trusted SDK registry for one installed revision. */
export interface SdkToolSpec {
  readonly id: string;
  readonly revision: string;
  readonly input: ToolSpec["input"];
  readonly capabilities: readonly SdkCapability[];
}

export class ManifestError extends Error {
  constructor(
    readonly code: "INVALID" | "UNSUPPORTED",
    message: string,
  ) {
    super(message);
  }
}

const sqlExecId = "sql-exec";
const postgresLocksId = "postgres-locks";

function isSqlTool(id: string) {
  return id === sqlExecId || id === postgresLocksId;
}
const sdkVersion = "1.0.0";
const manifestFields = [
  "id",
  "name",
  "description",
  "version",
  "sdkVersion",
  "input",
  "capabilities",
  "templates",
  "result",
  "streams",
] as const;

function invalid(field: string): never {
  throw new ManifestError("INVALID", `Invalid manifest field: ${field}`);
}

function text(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= max &&
    value.trim().length > 0 &&
    !value.includes("\0")
  );
}

export function pluginId(value: unknown): value is string {
  return text(value, 128) && /^[a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)*$/.test(value);
}

function version(value: unknown): value is string {
  return text(value, 64) && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value);
}

function size(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function list<T>(value: unknown, max: number, field: string, parse: (item: unknown) => T): T[] {
  if (
    !Array.isArray(value) ||
    value.length > max ||
    Reflect.ownKeys(value).length !== value.length + 1
  ) {
    invalid(field);
  }
  const items: T[] = [];
  for (let index = 0; index < value.length; index++) {
    const item = Object.getOwnPropertyDescriptor(value, index);
    if (!item || !Object.hasOwn(item, "value")) invalid(field);
    items.push(parse(item.value));
  }
  return items;
}

function parseInputField(raw: unknown): InputField {
  if (
    hasFields(raw, "type", "required", "minLength", "maxLength") &&
    raw.type === "string" &&
    typeof raw.required === "boolean" &&
    size(raw.minLength, 0, 65_536) &&
    size(raw.maxLength, raw.minLength, 65_536)
  ) {
    return {
      type: raw.type,
      required: raw.required,
      minLength: raw.minLength,
      maxLength: raw.maxLength,
    };
  }
  if (
    hasFields(raw, "type", "required", "min", "max") &&
    raw.type === "number" &&
    typeof raw.required === "boolean" &&
    typeof raw.min === "number" &&
    Number.isFinite(raw.min) &&
    typeof raw.max === "number" &&
    Number.isFinite(raw.max) &&
    raw.max >= raw.min
  ) {
    return { type: raw.type, required: raw.required, min: raw.min, max: raw.max };
  }
  if (
    hasFields(raw, "type", "required") &&
    raw.type === "boolean" &&
    typeof raw.required === "boolean"
  ) {
    return { type: raw.type, required: raw.required };
  }
  invalid("input");
}

export function parsePluginInput(raw: unknown, toolId: string): ToolSpec["input"] {
  if (raw === null || typeof raw !== "object") invalid("input");
  const keys = Reflect.ownKeys(raw);
  if (
    keys.length > 64 ||
    !keys.every((key) => typeof key === "string") ||
    !keys.every(
      (key) =>
        (pluginId(key) || (isSqlTool(toolId) && key === "connectionId")) &&
        !Object.hasOwn(Object.prototype, key),
    )
  ) {
    invalid("input");
  }
  if (!hasFields(raw, ...keys)) invalid("input");
  return Object.fromEntries(keys.map((key) => [key, parseInputField(raw[key])]));
}

function parseTemplate(raw: unknown, input: ToolSpec["input"], toolId: string): SshTemplate {
  if (!hasFields(raw, "id", "target", "executable", "args")) invalid("templates");
  const { id, target, executable } = raw;
  if (!pluginId(id) || !pluginId(target) || !Object.hasOwn(input, target)) invalid("templates");
  const field = input[target];
  if (field?.type !== "string" || !field.required) invalid("templates.target");
  if (
    typeof executable !== "string" ||
    executable.length > 1024 ||
    !/^(?:\/[a-zA-Z0-9_.-]+)+$/.test(executable) ||
    executable.split("/").some((part) => part === "." || part === "..")
  ) {
    invalid("templates.executable");
  }
  const cat = toolId === "cat" && executable === "/usr/bin/cat";
  const args = list<SshTemplate["args"][number]>(raw.args, 64, "templates.args", (arg) => {
    if (
      cat &&
      hasFields(arg, "type", "parameter") &&
      arg.type === "path" &&
      arg.parameter === "path"
    ) {
      return { type: "path", parameter: "path" };
    }
    if (typeof arg !== "string" || arg.length > 4096 || arg.includes("\0"))
      invalid("templates.args");
    return arg;
  });
  if (
    toolId === "cat" &&
    (!cat ||
      target !== "target" ||
      args.length !== 2 ||
      args[0] !== "--" ||
      typeof args[1] !== "object")
  ) {
    invalid("templates");
  }
  return { id, target, executable, args };
}

export function parseManifest(raw: unknown): ToolSpec {
  const legacyEntry = hasFields(raw, ...manifestFields, "entry");
  if (legacyEntry) throw new ManifestError("UNSUPPORTED", "TypeScript plugins are unavailable");
  const hasEntry = hasFields(raw, ...manifestFields, "entry", "files");
  const hasProposal = hasFields(raw, ...manifestFields, "proposalSql");
  if (!hasEntry && !hasProposal && !hasFields(raw, ...manifestFields)) invalid("manifest");
  const { id, name, description, version: release } = raw;
  if (!pluginId(id) || id === "pipeline" || id === "container-restart") invalid("id");
  const proposalSql = hasProposal ? raw.proposalSql : undefined;
  if (id === postgresLocksId ? !text(proposalSql, 65_536) : hasProposal) invalid("proposalSql");
  if (!text(name, 128)) invalid("name");
  if (!text(description, 4096)) invalid("description");
  if (!version(release)) invalid("version");
  if (!version(raw.sdkVersion)) invalid("sdkVersion");
  if (raw.sdkVersion !== sdkVersion) {
    throw new ManifestError("UNSUPPORTED", "Unsupported plugin SDK version");
  }

  const input = parsePluginInput(raw.input, id);
  const capabilities = list<ToolSpec["capabilities"][number]>(
    raw.capabilities,
    hasEntry ? sdkCapabilities.length : 1,
    "capabilities",
    (capability) => {
      if (hasEntry) {
        const found = sdkCapabilities.find((item) => item === capability);
        if (found) return found;
      } else {
        const expected = isSqlTool(id) ? "sql" : id === "nginx-compare" ? "sftp" : "ssh";
        if (capability === expected) return expected;
      }
      return invalid("capabilities");
    },
  );
  if (new Set(capabilities).size !== capabilities.length) invalid("capabilities");
  const templates = list(raw.templates, 16, "templates", (item) => parseTemplate(item, input, id));
  if (
    new Set(templates.map((item) => item.id)).size !== templates.length ||
    (templates.length > 0 && !capabilities.includes("ssh"))
  ) {
    invalid("templates");
  }

  const { result } = raw;
  if (
    !hasFields(result, "type", "maxBytes") ||
    (result.type !== "text" && result.type !== "json") ||
    !size(result.maxBytes, 1, 1_048_576)
  ) {
    invalid("result");
  }
  const streams = list(raw.streams, 2, "streams", (stream) => {
    if (stream !== "stdout" && stream !== "stderr") invalid("streams");
    return stream;
  });
  if (new Set(streams).size !== streams.length) invalid("streams");

  let program: PluginProgram | undefined;
  if (hasEntry) {
    const { entry, files } = raw;
    if (!isPluginSourcePath(entry)) invalid("entry");
    if (files === null || typeof files !== "object") invalid("files");
    const paths = Reflect.ownKeys(files);
    if (
      paths.length > 65 ||
      !paths.every(
        (path): path is string =>
          typeof path === "string" &&
          path.length <= 256 &&
          (path === pluginExamples || isPluginSourcePath(path)),
      ) ||
      !hasFields(files, ...paths) ||
      !Object.hasOwn(files, entry) ||
      !Object.hasOwn(files, pluginExamples)
    )
      invalid("files");
    program = {
      entry,
      files: Object.fromEntries(
        paths.sort().map((path) => {
          const hash = files[path];
          if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) invalid("files");
          return [path, hash];
        }),
      ),
    };
    if (templates.length || streams.length || result.type !== "text") invalid("program");
    if (
      [
        "hostname",
        "ssh-command",
        "cat",
        "grep",
        "tail",
        "nginx-compare",
        "nginx-logs",
        sqlExecId,
        postgresLocksId,
      ].includes(id)
    )
      invalid("id");
  } else if (id === "nginx-compare") {
    if (templates.length !== 0 || !capabilities.includes("sftp")) invalid("capabilities");
    if (result.type !== "json" || streams.length !== 0) invalid("result");
    const fields = ["from_server_id", "from_path", "to_server_id", "to_path"] as const;
    if (
      fields.some((name) => {
        const field = input[name];
        return field?.type !== "string" || !field.required || field.minLength < 1;
      }) ||
      !hasFields(input, ...fields)
    )
      invalid("input");
  } else if (isSqlTool(id)) {
    if (templates.length || capabilities.length !== 1 || streams.length) invalid("capabilities");
    if (result.type !== "json" || !size(result.maxBytes, 128, 32_768)) invalid("result");
    const { connectionId, sql } = input;
    if (
      !(id === sqlExecId
        ? hasFields(input, "connectionId", "sql")
        : hasFields(input, "connectionId")) ||
      connectionId?.type !== "string" ||
      !connectionId.required ||
      connectionId.minLength < 1 ||
      connectionId.maxLength > 128 ||
      (id === sqlExecId && (sql?.type !== "string" || !sql.required || sql.minLength < 1))
    )
      invalid("input");
  } else if (id === "ssh-command") {
    if (templates.length !== 0) invalid("templates");
    if (!capabilities.includes("ssh")) invalid("capabilities");
    if (result.type !== "text") invalid("result");
    const { target, command, stdin } = input;
    const validShape =
      hasFields(input, "target", "command") || hasFields(input, "target", "command", "stdin");
    if (
      !validShape ||
      target?.type !== "string" ||
      !target.required ||
      target.minLength < 1 ||
      command?.type !== "string" ||
      !command.required ||
      command.minLength < 1 ||
      (stdin !== undefined && (stdin.type !== "string" || stdin.required || stdin.minLength !== 0))
    ) {
      invalid("input");
    }
  } else if (id === "cat") {
    if (templates.length !== 1) invalid("templates");
    if (result.type !== "text") invalid("result");
    const { target, path } = input;
    if (
      !hasFields(input, "target", "path") ||
      target?.type !== "string" ||
      !target.required ||
      target.minLength < 1 ||
      path?.type !== "string" ||
      !path.required ||
      path.minLength < 1
    ) {
      invalid("input");
    }
  } else if (templates.length === 0) {
    invalid("templates");
  }

  return {
    id,
    name,
    description,
    version: release,
    sdkVersion,
    input,
    capabilities,
    templates,
    result: { type: result.type, maxBytes: result.maxBytes },
    streams,
    ...(program && { program }),
    ...(typeof proposalSql === "string" && { proposalSql }),
  };
}
