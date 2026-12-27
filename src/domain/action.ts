import {
  isGrepPattern,
  pipelineTemplate,
  sshReadPath,
  type PipelineLimits,
  type Stage,
} from "./pipeline";

export type Effect = "read" | "write" | "unknown";

type Substitution = { readonly parameter: string } & (
  | { readonly type: "integer"; readonly min: number; readonly max: number }
  | { readonly type: "path" }
  | { readonly type: "variable" }
);

type TemplateInput = Readonly<
  Record<
    string,
    { readonly required: boolean } & (
      | { readonly type: "string"; readonly minLength: number; readonly maxLength: number }
      | { readonly type: "number"; readonly min: number; readonly max: number }
      | { readonly type: "boolean" }
    )
  >
>;

export interface Template {
  readonly utilityId: string;
  readonly executable: string;
  readonly description: string;
  readonly args: readonly (string | Substitution)[];
  readonly effect: Effect;
  readonly input?: TemplateInput;
  readonly edition?: string;
}

export function isHostnameTemplate(template: Pick<Template, "executable" | "args">): boolean {
  return matchesReadUtility("hostname", template);
}

export function isCatTemplate(template: Pick<Template, "executable" | "args">): boolean {
  return matchesReadUtility("cat", template);
}

export function isListTemplate(template: Pick<Template, "executable" | "args">): boolean {
  return matchesReadUtility("ls", template);
}

const readUtilities = [
  { id: "hostname", flags: [], operand: undefined },
  { id: "cat", flags: ["--"], operand: { type: "path", parameter: "path" } },
  { id: "grep", flags: pipelineTemplate("grep").args, operand: undefined },
  { id: "ls", flags: ["--"], operand: { type: "path", parameter: "path" } },
  { id: "printenv", flags: ["--"], operand: { type: "variable", parameter: "name" } },
  { id: "ps", flags: ["-eo", "pid,ppid,user,stat,rss,comm"], operand: undefined },
  {
    id: "df",
    flags: ["-B1", "--output=source,size,used,avail,pcent,itotal,iused,iavail,ipcent,target", "--"],
    operand: { type: "path", parameter: "path" },
  },
  {
    id: "du",
    flags: ["-x", "-B1", "--max-depth=1", "--"],
    operand: { type: "path", parameter: "path" },
  },
] as const;

export function readUtilitySpec(id: string) {
  return readUtilities.find((spec) => spec.id === id);
}

export function matchesReadUtility(id: string, template: Pick<Template, "executable" | "args">) {
  const spec = readUtilitySpec(id);
  if (
    !spec ||
    template.executable !== `/usr/bin/${id}` ||
    template.args.length !== spec.flags.length + Number(Boolean(spec.operand)) ||
    !spec.flags.every((flag, index) => template.args[index] === flag)
  )
    return false;
  if (!spec.operand) return true;
  const arg = template.args[spec.flags.length];
  return (
    typeof arg === "object" &&
    arg !== null &&
    arg.type === spec.operand.type &&
    arg.parameter === spec.operand.parameter &&
    Reflect.ownKeys(arg).length === 2
  );
}

export function readUtilityArgs(
  id: string,
  template: Pick<Template, "executable" | "args">,
  parameters: Readonly<Record<string, unknown>>,
): { flags: readonly string[]; operands: readonly string[]; path?: string } | undefined {
  const spec = readUtilitySpec(id);
  if (!spec || !matchesReadUtility(id, template)) return;
  const keys = Reflect.ownKeys(parameters);
  const { operand } = spec;
  if (id === "grep") {
    const { pattern, path } = parameters;
    if (keys.length === 2 && isGrepPattern(pattern) && sshReadPath(path))
      return { flags: spec.flags, operands: [pattern, path], path };
    return;
  }
  if (!operand) return keys.length === 0 ? { flags: spec.flags, operands: [] } : undefined;
  if (keys.length !== 1 || keys[0] !== operand.parameter) return;
  const value = parameters[operand.parameter];
  if (operand.type === "path") {
    if (sshReadPath(value)) return { flags: spec.flags, operands: [value], path: value };
  } else if (typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(value)) {
    return { flags: spec.flags, operands: [value] };
  }
}

export function readPageParameters(parameters: Readonly<Record<string, unknown>>) {
  const { path, continuation, mask = "*" } = parameters;
  if (
    !sshReadPath(path) ||
    Object.keys(parameters).some((key) => !["path", "mask", "continuation"].includes(key)) ||
    typeof mask !== "string" ||
    mask.includes("\0") ||
    mask.includes("/") ||
    (continuation !== undefined &&
      (typeof continuation !== "string" || !/^[0-9a-f-]{36}$/.test(continuation)))
  )
    return;
  return { path, mask, continuation };
}

export type TemplateKey = string;

export function templateKey(template: Template): TemplateKey {
  const args = template.args.map((arg) => {
    if (typeof arg === "string") return arg;
    if (arg.type === "integer") return [arg.parameter, arg.type, arg.min, arg.max];
    return [arg.parameter, arg.type];
  });
  const input =
    template.input &&
    Object.entries(template.input)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, field]) => {
        const base = [name, field.type, field.required];
        if (field.type === "string") return [...base, field.minLength, field.maxLength];
        if (field.type === "number") return [...base, field.min, field.max];
        return base;
      });
  return JSON.stringify([
    template.utilityId,
    template.executable,
    args,
    template.effect,
    ...(input ? [input] : []),
    ...(template.edition ? [template.edition] : []),
  ]);
}

type FileResource<Access extends "read" | "write" = "read" | "write"> = {
  readonly kind: "file";
  readonly targetId: string;
  readonly path: string;
  readonly access: Access;
};

export type Resource = FileResource;

type Command =
  | {
      readonly kind: "pipeline";
      readonly target: string;
      readonly stages: readonly Stage[];
      readonly limits: PipelineLimits;
    }
  | {
      readonly kind: "template";
      readonly template: Template;
      readonly parameters: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: "text";
      readonly text: string;
      readonly stdin?: string;
      readonly proposal?: {
        readonly target: string;
        readonly purpose: string;
        readonly details: string;
      };
    };

export type Action = {
  readonly targetIds: readonly string[];
  readonly resources: readonly Resource[];
} & (
  | {
      readonly kind: "ssh";
      readonly containerId?: string;
      readonly command: Command;
      readonly redirect?: {
        readonly mode: ">" | ">>";
        readonly destination?: FileResource<"write">;
      };
    }
  | {
      readonly kind: "sftp";
      readonly source: FileResource<"read">;
      readonly destination?: FileResource<"write">;
    }
  | { readonly kind: "chain"; readonly steps: readonly Action[] }
  | {
      readonly kind: "compare";
      readonly left: FileResource<"read">;
      readonly right: FileResource<"read">;
    }
);

export function readUtilityAction(action: Extract<Action, { kind: "ssh" }>) {
  const { command, targetIds, resources } = action;
  if (
    command.kind !== "template" ||
    command.template.effect !== "read" ||
    targetIds.length !== 1 ||
    action.containerId !== undefined ||
    action.redirect !== undefined
  )
    return;
  const args = readUtilityArgs(command.template.utilityId, command.template, command.parameters);
  if (!args) return;
  if (args.path === undefined) return resources.length === 0 ? args : undefined;
  const [resource] = resources;
  if (
    resources.length === 1 &&
    resource?.kind === "file" &&
    resource.access === "read" &&
    resource.targetId === targetIds[0] &&
    resource.path === args.path
  )
    return args;
}

export interface Plan {
  readonly scope: {
    readonly sessionId: string;
    readonly chatId: string;
    readonly generation: number;
    readonly signal: {
      readonly revoked: boolean;
      subscribe(callback: () => void): () => void;
    };
  };
  readonly callId: string;
  readonly utilityVersion: string;
  readonly routeFingerprint?: string;
  readonly agentSshExec?: { readonly warning?: string };
  readonly action: Action;
  readonly effect: Effect;
  readonly delivery: "agent" | "private" | "save";
}
