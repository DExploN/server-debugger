import { hasFields, isArrayOf } from "./shape.js";
import type { FormSpec, FormValues } from "./sdk";
import type { ToolSpec } from "./plugin";
import { isDiffLines, isFileRef, type FilePair, type FilePreview } from "./files.js";

type FileResource<Access extends "read" | "write" = "read" | "write"> = {
  readonly kind: "file";
  readonly targetId: string;
  readonly path: string;
  readonly access: Access;
};

type Resource = FileResource;

type TemplateArgument =
  | string
  | {
      readonly type: "integer";
      readonly parameter: string;
      readonly min: number;
      readonly max: number;
    }
  | { readonly type: "path" | "variable"; readonly parameter: string };

type Command =
  | {
      readonly kind: "pipeline";
      readonly stages: readonly (
        | { readonly toolId: "cat"; readonly path: string }
        | { readonly toolId: "grep"; readonly pattern: string }
        | { readonly toolId: "sort"; readonly reverse: boolean; readonly unique: boolean }
        | { readonly toolId: "head" | "tail"; readonly lines: number }
      )[];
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
    }
  | {
      readonly kind: "template";
      readonly template: {
        readonly edition?: string;
        readonly utilityId: string;
        readonly executable: string;
        readonly description: string;
        readonly args: readonly TemplateArgument[];
        readonly effect: ApprovalPrompt["effect"];
        readonly input?: ToolSpec["input"];
      };
      readonly parameters: Readonly<Record<string, string | number>>;
    };

export type ApprovalAction = {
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
  | { readonly kind: "chain"; readonly steps: readonly ApprovalAction[] }
  | {
      readonly kind: "compare";
      readonly left: FileResource<"read">;
      readonly right: FileResource<"read">;
    }
);

export interface ApprovalPrompt {
  readonly filePreview?: FilePreview;
  readonly id: string;
  readonly chatId: string;
  readonly targetIds: readonly string[];
  readonly action: ApprovalAction;
  readonly text?: string;
  readonly warning?: string;
  readonly edited?: true;
  readonly editable?: true;
  readonly templateId?: string;
  readonly diagnostic?: true;
  readonly agentSshExec?: true;
  readonly effect: "read" | "write" | "unknown";
  readonly delivery: "agent" | "private" | "save";
}

type Decline = { readonly kind: "decline"; readonly reason?: string };

export type Decision =
  | Decline
  | { readonly kind: "allow" | "deny" }
  | { readonly kind: "edit"; readonly input: unknown };

export type PromptDecision =
  | Exclude<Decision, { kind: "edit" }>
  | { readonly kind: "edit"; readonly command: string; readonly target: string };
export interface ApprovalActions {
  replyPrompt(id: string, decision: PromptDecision): Promise<void>;
  replyFields(id: string, values: FormValues | null): Promise<void>;
  decideTemplate(id: string, allow: boolean): Promise<void>;
}

export type WorkbenchPrompt =
  | {
      readonly kind: "container";
      readonly id: string;
      readonly serverId: string;
      readonly containerId: string;
      readonly containerName?: string;
      readonly reason?: string;
    }
  | { readonly kind: "fields"; readonly id: string; readonly schema: FormSpec }
  | FilePrompt
  | CommandPrompt;

export type FilePrompt =
  | { readonly kind: "file-read"; readonly id: string; readonly file: FilePair["from"] }
  | ({
      readonly kind: "file-copy";
      readonly id: string;
    } & FilePair &
      FilePreview);

export const sshCommandMaxLength = 65_536;
export const declineReasonMaxLength = 2048;

export interface CommandPrompt {
  readonly kind: "command" | "template";
  readonly id: string;
  readonly targetIds: readonly string[];
  readonly containerId: string;
  readonly text: string;
  readonly stdin: string | null;
  readonly purpose: string;
  readonly effect: ApprovalPrompt["effect"];
  readonly warning: string;
  readonly edited: boolean;
  readonly editable: boolean;
  readonly templateId: string;
  readonly arguments: readonly string[];
  readonly agentSshExec?: true;
  readonly sshExec?: {
    readonly target: string;
    readonly targets: readonly string[];
    readonly details: string;
  };
}

export function isPromptDecision(value: unknown): value is PromptDecision {
  return hasFields(value, "kind")
    ? value.kind === "allow" || value.kind === "deny" || value.kind === "decline"
    : (hasFields(value, "kind", "reason") &&
        value.kind === "decline" &&
        typeof value.reason === "string" &&
        value.reason.length <= declineReasonMaxLength) ||
        (hasFields(value, "kind", "command", "target") &&
          value.kind === "edit" &&
          typeof value.command === "string" &&
          value.command.isWellFormed() &&
          value.command.length <= sshCommandMaxLength &&
          value.command.trim().length > 0 &&
          !value.command.includes("\0") &&
          typeof value.target === "string" &&
          value.target.length <= 128 &&
          value.target.trim().length > 0);
}

export function isFieldsReply(value: unknown): value is FormValues | null {
  if (value === null) return true;
  if (!hasFields(value, "values") || !value.values || typeof value.values !== "object")
    return false;
  const { values } = value;
  const keys = Reflect.ownKeys(values);
  return (
    keys.length <= 16 &&
    keys.every((key) => typeof key === "string") &&
    hasFields(values, ...keys) &&
    keys.every((key) => {
      const field = values[key];
      return (
        (typeof field === "string" && field.length <= 4096 && !field.includes("\0")) ||
        typeof field === "boolean" ||
        (typeof field === "number" && Number.isFinite(field))
      );
    })
  );
}

type PublishedPrompt = Exclude<WorkbenchPrompt, { kind: "container" }>;

export function isPublishedPrompt(value: unknown): value is PublishedPrompt {
  if (hasFields(value, "kind", "id", "file") && value.kind === "file-read")
    return bounded(value.id, 256) && isFileRef(value.file);
  if (
    hasFields(value, "kind", "id", "from", "to", "proposalId", "lines") &&
    value.kind === "file-copy"
  )
    return (
      bounded(value.id, 256) &&
      bounded(value.proposalId, 256) &&
      isFileRef(value.from) &&
      isFileRef(value.to) &&
      isDiffLines(value.lines)
    );
  if (hasFields(value, "kind", "id", "schema") && value.kind === "fields") {
    const { schema } = value;
    return (
      bounded(value.id, 256) &&
      hasFields(schema, "title", "fields") &&
      bounded(schema.title, 160) &&
      isArrayOf(
        schema.fields,
        (field): field is FormSpec["fields"][number] =>
          hasFields(field, "id", "label", "type", "privacy", "required") &&
          bounded(field.id, 128) &&
          bounded(field.label, 160) &&
          (field.type === "text" || field.type === "number" || field.type === "boolean") &&
          (field.privacy === "public" ||
            field.privacy === "private" ||
            field.privacy === "secret") &&
          typeof field.required === "boolean",
        16,
      )
    );
  }
  return (
    hasFields(
      value,
      "kind",
      "id",
      "targetIds",
      "containerId",
      "text",
      "stdin",
      "purpose",
      "effect",
      "warning",
      "edited",
      "editable",
      "templateId",
      "arguments",
      ...(value && typeof value === "object" && Object.hasOwn(value, "agentSshExec")
        ? (["agentSshExec"] as const)
        : []),
      ...(value && typeof value === "object" && Object.hasOwn(value, "sshExec")
        ? (["sshExec"] as const)
        : []),
    ) &&
    (value.kind === "command" || value.kind === "template") &&
    bounded(value.id, 256) &&
    isArrayOf(value.targetIds, (id): id is string => bounded(id, 256), 256) &&
    bounded(value.containerId, 256) &&
    bounded(value.text, sshCommandMaxLength) &&
    (value.stdin === null || bounded(value.stdin, sshCommandMaxLength)) &&
    bounded(value.purpose, 4096) &&
    bounded(value.warning, 4096) &&
    (value.effect === "read" || value.effect === "write" || value.effect === "unknown") &&
    typeof value.edited === "boolean" &&
    typeof value.editable === "boolean" &&
    bounded(value.templateId, 256) &&
    isArrayOf(value.arguments, (argument): argument is string => bounded(argument, 65536), 128) &&
    (!("agentSshExec" in value) ||
      (value.agentSshExec === true && value.kind === "command" && "sshExec" in value)) &&
    (!("sshExec" in value) ||
      (hasFields(value.sshExec, "target", "targets", "details") &&
        bounded(value.sshExec.target, 128) &&
        isArrayOf(value.sshExec.targets, (alias): alias is string => bounded(alias, 128), 256) &&
        bounded(value.sshExec.details, 8192)))
  );
}

function bounded(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max;
}
