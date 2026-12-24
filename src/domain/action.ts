import type { PipelineLimits, Stage } from "./pipeline";
interface DbDestination {
  readonly engine: string;
  readonly database: string;
  readonly service: string;
  readonly port: number;
}

export type Effect = "read" | "write" | "unknown";

type Substitution = { readonly parameter: string } & (
  | { readonly type: "integer"; readonly min: number; readonly max: number }
  | { readonly type: "path" }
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
}

export function isHostnameTemplate(template: Pick<Template, "executable" | "args">): boolean {
  return template.executable === "/usr/bin/hostname" && template.args.length === 0;
}

export function isCatTemplate(template: Pick<Template, "executable" | "args">): boolean {
  const [separator, path] = template.args;
  return (
    template.executable === "/usr/bin/cat" &&
    template.args.length === 2 &&
    separator === "--" &&
    typeof path === "object" &&
    path !== null &&
    path.type === "path" &&
    path.parameter === "path" &&
    Reflect.ownKeys(path).length === 2
  );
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
  ]);
}

type FileResource<Access extends "read" | "write" = "read" | "write"> = {
  readonly kind: "file";
  readonly targetId: string;
  readonly path: string;
  readonly access: Access;
};

export type Resource =
  | FileResource
  | {
      readonly kind: "database";
      readonly targetId: string;
      readonly connectionId: string;
    };

type Command =
  | {
      readonly kind: "pipeline";
      readonly stages: readonly Stage[];
      readonly limits: PipelineLimits;
      readonly templateInputs?: readonly TemplateInput[];
    }
  | {
      readonly kind: "template";
      readonly template: Template;
      readonly parameters: Readonly<Record<string, unknown>>;
    }
  | { readonly kind: "text"; readonly text: string; readonly stdin?: string };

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
  | {
      readonly kind: "sql";
      readonly connectionId: string;
      readonly text: string;
      readonly destination?: DbDestination;
      readonly reviewKey?: string;
      readonly locks?: true;
      readonly retarget?: true;
      readonly note?: string;
    }
  | { readonly kind: "chain"; readonly steps: readonly Action[] }
  | {
      readonly kind: "compare";
      readonly left: FileResource<"read">;
      readonly right: FileResource<"read">;
    }
);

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
  readonly action: Action;
  readonly effect: Effect;
  readonly delivery: "agent" | "private" | "save";
}
