import { hasFields, isArrayOf } from "./shape";
import type { FormSpec, FormValues } from "./sdk";
import type { ToolSpec } from "./plugin";
import type { DbDestination } from "./database";
import { isDiffLines, isFileRef, type FilePair, type FilePreview } from "./files";
import { isConnectionId, isDbDestination, isDbError, isDbMode, isSql, isSqlNote } from "./database";
import type { Mode } from "./results";

type FileResource<Access extends "read" | "write" = "read" | "write"> = {
  readonly kind: "file";
  readonly targetId: string;
  readonly path: string;
  readonly access: Access;
};

type Resource =
  | FileResource
  | {
      readonly kind: "database";
      readonly targetId: string;
      readonly connectionId: string;
    };

type TemplateArgument =
  | string
  | {
      readonly type: "integer";
      readonly parameter: string;
      readonly min: number;
      readonly max: number;
    }
  | { readonly type: "path"; readonly parameter: string };

type Command =
  | {
      readonly kind: "pipeline";
      readonly stages: readonly (
        | { readonly toolId: "cat"; readonly path: string }
        | { readonly toolId: "grep"; readonly pattern: string }
        | { readonly toolId: "tail"; readonly lines: number }
      )[];
    }
  | { readonly kind: "text"; readonly text: string; readonly stdin?: string }
  | {
      readonly kind: "template";
      readonly template: {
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
  readonly effect: "read" | "write" | "unknown";
  readonly delivery: "agent" | "private" | "save";
}

export type Decision =
  | { readonly kind: "allow" | "deny" | "develop" }
  | { readonly kind: "edit"; readonly input: unknown };

export type PromptDecision =
  | Exclude<Decision, { kind: "edit" }>
  | { readonly kind: "beginSqlEdit" }
  | { readonly kind: "edit"; readonly command: string; readonly serverId: string }
  | {
      readonly kind: "editSql";
      readonly connectionId: string;
      readonly sql: string;
      readonly delivery: Mode;
      readonly note: string;
    };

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
  | SqlPrompt
  | SqlResultCard
  | CommandPrompt;

interface SqlCard {
  readonly id: string;
  readonly key: string;
  readonly serverId: string;
  readonly connectionId: string;
  readonly destination: DbDestination;
  readonly sql: string;
  readonly delivery: Mode;
  readonly locks: boolean;
}

export interface SqlPrompt extends SqlCard {
  readonly kind: "sql";
  readonly note: string;
  readonly develop: boolean;
  readonly retarget: boolean;
  readonly editing: boolean;
}

export interface SqlResultCard extends SqlCard {
  readonly kind: "sql-result";
  readonly status: "denied" | "notSent" | "ok" | "error" | "unknown";
  readonly issue: "AUDIT_IO" | "RESULT_LIMIT" | "DELIVERY" | null;
  readonly reason: string;
  readonly resultId: string | null;
}
export type FilePrompt =
  | { readonly kind: "file-read"; readonly id: string; readonly file: FilePair["from"] }
  | ({
      readonly kind: "file-copy";
      readonly id: string;
    } & FilePair &
      FilePreview);

export const sshCommandMaxLength = 65_536;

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
  readonly develop: boolean;
  readonly templateId: string;
  readonly arguments: readonly string[];
}

export function isPromptDecision(value: unknown): value is PromptDecision {
  if (hasFields(value, "kind", "connectionId", "sql", "delivery", "note")) {
    return (
      value.kind === "editSql" &&
      isConnectionId(value.connectionId) &&
      isSql(value.sql) &&
      isDbMode(value.delivery) &&
      isSqlNote(value.note)
    );
  }
  return hasFields(value, "kind")
    ? value.kind === "allow" ||
        value.kind === "deny" ||
        value.kind === "develop" ||
        value.kind === "beginSqlEdit"
    : hasFields(value, "kind", "command", "serverId") &&
        value.kind === "edit" &&
        typeof value.command === "string" &&
        value.command.length <= sshCommandMaxLength &&
        value.command.trim().length > 0 &&
        !value.command.includes("\0") &&
        typeof value.serverId === "string" &&
        value.serverId.length <= 256 &&
        value.serverId.trim().length > 0;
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
  const sqlFields = [
    "kind",
    "id",
    "key",
    "serverId",
    "connectionId",
    "destination",
    "sql",
    "delivery",
    "locks",
  ] as const;
  if (
    hasFields(value, ...sqlFields, "note", "develop", "retarget", "editing") ||
    hasFields(value, ...sqlFields, "status", "reason", "resultId", "issue")
  ) {
    return (
      bounded(value.id, 256) &&
      bounded(value.key, 256) &&
      bounded(value.serverId, 256) &&
      isConnectionId(value.connectionId) &&
      isDbDestination(value.destination) &&
      isSql(value.sql) &&
      isDbMode(value.delivery) &&
      typeof value.locks === "boolean" &&
      ((value.kind === "sql" &&
        "note" in value &&
        isSqlNote(value.note) &&
        typeof value.develop === "boolean" &&
        typeof value.retarget === "boolean" &&
        typeof value.editing === "boolean") ||
        (value.kind === "sql-result" &&
          "status" in value &&
          (value.status === "denied" ||
            value.status === "notSent" ||
            value.status === "ok" ||
            value.status === "error" ||
            value.status === "unknown") &&
          (value.reason === "" || isDbError(value.reason)) &&
          (value.issue === null ||
            value.issue === "AUDIT_IO" ||
            value.issue === "RESULT_LIMIT" ||
            value.issue === "DELIVERY") &&
          (value.resultId === null || bounded(value.resultId, 256))))
    );
  }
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
      "develop",
      "templateId",
      "arguments",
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
    typeof value.develop === "boolean" &&
    bounded(value.templateId, 256) &&
    isArrayOf(value.arguments, (argument): argument is string => bounded(argument, 65536), 128)
  );
}

function bounded(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max;
}
