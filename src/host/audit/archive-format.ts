import { createHash } from "node:crypto";
import { TextDecoder, TextEncoder } from "node:util";
import {
  archiveLimits,
  isAuditDate,
  isAuditEntry,
  isLegacyEntry,
  isLogId,
} from "../../contracts/audit";
import type {
  Archive,
  ArchiveEntry,
  ArchiveFile,
  ArchiveLimits,
  AuditFilter,
  LegacyEntry,
} from "../../contracts/audit";

function invalid(): never {
  throw new Error("Invalid JSONL archive");
}

export function readArchive(bytes: Uint8Array, limits: ArchiveLimits = archiveLimits): Archive {
  if (bytes.byteLength > limits.maxBytes) invalid();
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    invalid();
  }
  const lines = (raw.endsWith("\n") ? raw.slice(0, -1) : raw).split("\n", limits.maxLines + 1);
  if (lines.length > limits.maxLines) invalid();

  const entries: ArchiveEntry[] = [];
  let session: string | undefined;
  let explicit: boolean | undefined;
  let pending: { operation: number | string; entry: LegacyEntry } | undefined;
  let previous = 0;
  for (const [index, line] of lines.entries()) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      invalid();
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
    const row = value as Record<string, unknown>;
    const hasOrder = Object.hasOwn(row, "session") || Object.hasOwn(row, "seq");
    if (explicit !== undefined && hasOrder !== explicit) invalid();
    explicit = hasOrder;
    const { at, chat, chatId, target, text, type } = row;
    if (!isAuditDate(at) || typeof chat !== "string" || !isLogId(chatId) || !isLogId(target))
      invalid();
    const seq = hasOrder ? row.seq : index + 1;
    const id = hasOrder ? row.session : (session ?? "legacy-" + Date.parse(at));
    if (
      !isLogId(id) ||
      (session !== undefined && session !== id) ||
      typeof seq !== "number" ||
      !Number.isSafeInteger(seq) ||
      seq <= previous
    )
      invalid();
    session = id;
    previous = seq;

    if (Object.hasOwn(row, "version")) {
      if (pending || !isAuditEntry(row)) invalid();
      if (row.type === "SQL" && (row.mode !== "agent" || row.rowCount !== undefined)) {
        const { stdout: _stdout, stderr: _stderr, error: _error, ...entry } = row;
        entries.push(entry);
      } else entries.push(row);
      continue;
    }

    if (typeof text !== "string") invalid();
    const base = {
      session,
      seq,
      at,
      chat,
      chatId,
      target,
      text,
      ...((!hasOrder || row.approximateOrder === true) && { approximateOrder: true as const }),
    };
    if (pending && type !== "result") invalid();
    if (type === "command") {
      const { operation, detail } = row;
      if (
        (typeof operation !== "string" && !Number.isSafeInteger(operation)) ||
        (detail !== undefined && typeof detail !== "string")
      )
        invalid();
      const sql =
        /postgres|clickhouse|mariadb|mysql|shop-db|\bsql\b/i.test(
          [detail, target, text].join(" "),
        ) ||
        /^\s*(?:select|with|insert|update|delete|create|alter|drop|truncate|show)\b/i.test(text);
      const type = sql ? "SQL" : detail === "SSH" ? "SSH" : "legacy";
      pending = { operation: operation as string | number, entry: { ...base, type } };
    } else if (type === "result") {
      if (
        !pending ||
        pending.operation !== row.operation ||
        pending.entry.chatId !== chatId ||
        pending.entry.target !== target
      )
        invalid();
      entries.push({
        ...pending.entry,
        ...(pending.entry.type === "SSH" && { output: text }),
      });
      pending = undefined;
    } else if (type !== "agent") {
      const { output, code } = row;
      if (type !== "SQL" && type !== "legacy" && typeof output !== "string") invalid();
      const entry = {
        ...base,
        type,
        ...(type !== "SQL" && type !== "legacy" && { output }),
        ...(code !== undefined && { code }),
      };
      if (!isLegacyEntry(entry)) invalid();
      entries.push(entry);
    }
  }
  if (!session || pending || !entries.length) invalid();
  return {
    session,
    entries,
    approximateOrder:
      !explicit ||
      entries.some((entry) => "approximateOrder" in entry && entry.approximateOrder === true),
  };
}

function filePart(id: string | undefined) {
  if (id === undefined) return "all";
  if (
    id.length <= 60 &&
    !/[^a-zA-Z0-9_-]/.test(id) &&
    id !== "all" &&
    !id.startsWith("_id_") &&
    !/-chat(?:-|$)|-server(?:-|$)/.test(id)
  )
    return id;
  return "_id_" + createHash("sha256").update(JSON.stringify(id)).digest("hex").slice(0, 56);
}

export function formatArchive(
  session: string,
  rows: readonly ArchiveEntry[],
  { chatId, serverId }: AuditFilter,
): ArchiveFile {
  const name = `server-debugger-${filePart(session)}-chat-${filePart(chatId)}-server-${filePart(serverId)}.jsonl`;
  const bytes = new TextEncoder().encode(rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  return { name, bytes };
}
