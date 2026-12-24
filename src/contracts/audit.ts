import type { Mode } from "./results";
import { hasFields, isArrayOf } from "./shape";

interface AuditEntryFields {
  readonly version: 1;
  readonly session: string;
  /** Session-wide dispatch sequence, starting at 1. */
  readonly seq: number;
  /** ISO 8601 timestamps. */
  readonly at: string;
  readonly completedAt: string;
  readonly chatId: string;
  readonly chat: string;
  readonly target: string;
  readonly text?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly error?: string;
  readonly truncated: boolean;
  readonly status: "ok" | "error" | "partial" | "unknown" | "withheld";
}

export type AuditEntry = AuditEntryFields &
  (
    | {
        readonly type: "SSH";
        readonly headers?: string;
        readonly args?: string;
        readonly stdin?: string;
        readonly code?: number;
        readonly container?: {
          readonly id: string;
          readonly operation: "logs" | "restart";
        };
      }
    | {
        readonly type: "SFTP";
        readonly action: "read" | "copy";
        readonly paths?: readonly string[];
      }
    | {
        readonly type: "SQL";
        readonly dbms?: string;
        readonly database?: string;
        readonly mode: Mode;
        readonly rowCount?: number;
      }
  );

export interface AuditFilter {
  readonly chatId?: string;
  readonly serverId?: string;
}

export type LogSource =
  | { readonly kind: "live" }
  | { readonly kind: "archive"; readonly id: string };

export interface ArchiveLimits {
  readonly maxBytes: number;
  readonly maxLines: number;
}

export const archiveLimits: ArchiveLimits = { maxBytes: 10 * 1024 * 1024, maxLines: 10_000 };

export interface LegacyEntry {
  readonly session: string;
  readonly seq: number;
  readonly at: string;
  readonly chatId: string;
  readonly chat: string;
  readonly target: string;
  readonly type: AuditEntry["type"] | "legacy";
  readonly text: string;
  readonly output?: string;
  readonly code?: number;
  readonly approximateOrder?: true;
}

export type ArchiveEntry = AuditEntry | LegacyEntry;

export interface Archive {
  readonly session: string;
  readonly entries: readonly ArchiveEntry[];
  readonly approximateOrder: boolean;
}

export interface ArchiveView extends Archive {
  readonly id: string;
}

export interface ArchiveFile {
  readonly name: string;
  readonly bytes: Uint8Array;
}

export interface ArchiveActions {
  auditEntries(): Promise<readonly AuditEntry[]>;
  loadArchive(): Promise<ArchiveView | null>;
  exportLog(source: LogSource, filter: AuditFilter): Promise<string>;
}

export function isLogId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 256;
}

export function isLogSource(value: unknown): value is LogSource {
  return (
    (hasFields(value, "kind") && value.kind === "live") ||
    (hasFields(value, "kind", "id") && value.kind === "archive" && isLogId(value.id))
  );
}

export function isAuditFilter(value: unknown): value is AuditFilter {
  if (hasFields(value)) return true;
  if (hasFields(value, "chatId")) return isLogId(value.chatId);
  if (hasFields(value, "serverId")) return isLogId(value.serverId);
  return hasFields(value, "chatId", "serverId") && isLogId(value.chatId) && isLogId(value.serverId);
}

function string(value: unknown): value is string {
  return typeof value === "string";
}

export function isAuditDate(value: unknown): value is string {
  if (
    !string(value) ||
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  )
    return false;
  const day = value.slice(0, 10);
  return new Date(day).toISOString().slice(0, 10) === day;
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function optional(check: (value: unknown) => boolean) {
  return (value: unknown) => value === undefined || check(value);
}

const optionalText = optional(string);
const fields = {
  session: isLogId,
  seq: (value: unknown) => integer(value) && value > 0,
  at: isAuditDate,
  chatId: isLogId,
  chat: string,
  target: isLogId,
};

const types = ["SSH", "SQL", "SFTP"] as const;

function matches(value: unknown, shape: Record<string, (value: unknown) => boolean>) {
  if (!value || typeof value !== "object" || !hasFields(value, ...Object.keys(value))) return false;
  return (
    Object.keys(value).every((key) => Object.hasOwn(shape, key)) &&
    Object.entries(shape).every(([key, check]) => check((value as Record<string, unknown>)[key]))
  );
}

export function isLegacyEntry(value: unknown): value is LegacyEntry {
  return matches(value, {
    ...fields,
    type: (type) => type === "legacy" || types.some((item) => item === type),
    text: string,
    output: optionalText,
    code: optional(integer),
    approximateOrder: optional((flag) => flag === true),
  });
}

const transport = {
  SSH: {
    headers: optionalText,
    args: optionalText,
    stdin: optionalText,
    code: optional(integer),
    container: optional(
      (value) =>
        hasFields(value, "id", "operation") &&
        string(value.id) &&
        /^[0-9a-f]{64}$/.test(value.id) &&
        (value.operation === "logs" || value.operation === "restart"),
    ),
  },
  SFTP: {
    action: (value: unknown) => value === "read" || value === "copy",
    paths: optional((value) => isArrayOf(value, string)),
  },
  SQL: {
    dbms: optionalText,
    database: optionalText,
    mode: (value: unknown) => value === "agent" || value === "private" || value === "save",
    rowCount: optional((value) => integer(value) && value >= 0),
  },
};

export function isAuditEntry(value: unknown): value is AuditEntry {
  const type = types.find(
    (type) =>
      value &&
      typeof value === "object" &&
      Object.getOwnPropertyDescriptor(value, "type")?.value === type,
  );
  return (
    type !== undefined &&
    matches(value, {
      ...fields,
      ...transport[type],
      type: (value) => value === type,
      version: (value) => value === 1,
      completedAt: isAuditDate,
      truncated: (value) => typeof value === "boolean",
      status: (value) =>
        ["ok", "error", "partial", "unknown", "withheld"].some((status) => status === value),
      text: optionalText,
      stdout: optionalText,
      stderr: optionalText,
      error: optionalText,
    })
  );
}

export function isAuditEntries(value: unknown): value is readonly AuditEntry[] {
  return isArrayOf(value, isAuditEntry);
}

export function isArchiveView(value: unknown): value is ArchiveView {
  if (
    !hasFields(value, "id", "session", "entries", "approximateOrder") ||
    !isLogId(value.id) ||
    !isLogId(value.session) ||
    typeof value.approximateOrder !== "boolean" ||
    !isArrayOf(
      value.entries,
      (row): row is ArchiveEntry => isAuditEntry(row) || isLegacyEntry(row),
      archiveLimits.maxLines,
    ) ||
    !value.entries.length
  )
    return false;
  return value.entries.every(
    (row, index, rows) =>
      row.session === value.session && (index === 0 || row.seq > rows[index - 1]!.seq),
  );
}

export function isArchiveName(value: unknown): value is string {
  return (
    string(value) &&
    /^server-debugger-[\w-]{1,60}-chat-[\w-]{1,60}-server-[\w-]{1,60}\.jsonl$/.test(value)
  );
}

export function isArchiveLoad(value: unknown): value is ArchiveView | null {
  return value === null || isArchiveView(value);
}
