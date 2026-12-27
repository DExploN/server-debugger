import { hasFields, isArrayOf, isSessionIdentifier, isSessionRevision } from "./shape";

const terminalPageEntries = 128;
const terminalChunkBytes = 64 * 1024;
const terminalPageBytes = 512 * 1024;

export interface TerminalChat {
  readonly sessionId: string;
  readonly chatId: string;
}

export interface TerminalAddress extends TerminalChat {
  readonly serverId: string;
}

export interface TerminalRead extends TerminalAddress {
  readonly after: number;
  readonly operationId: number | null;
}

export type TerminalStream = "stdout" | "stderr";
export type TerminalDispatch =
  | { readonly kind: "ssh"; readonly command: string }
  | {
      readonly kind: "sftp";
      readonly direction: "read" | "write";
      readonly path: string;
      readonly peerPath: string | null;
    };

export interface TerminalOutcome {
  readonly status: "ok" | "error" | "unknown";
  readonly delivery: "sent" | "not-sent" | "unknown";
  readonly reason: TerminalStopReason | null;
  readonly exitCode: number | null;
  readonly durationMs: number;
}

const stopReasons = [
  "host-key",
  "authentication",
  "connection",
  "cancelled",
  "timeout",
  "status-lost",
  "target-revoked",
  "io",
] as const;
type TerminalStopReason = (typeof stopReasons)[number];

export type TerminalEvent =
  | { readonly kind: "start" }
  | { readonly kind: "sent"; readonly dispatch: TerminalDispatch }
  | { readonly kind: "stdin"; readonly text: string }
  | { readonly kind: "output"; readonly stream: TerminalStream; readonly text: string | null }
  | { readonly kind: "binary"; readonly stream: TerminalStream; readonly bytes: number }
  | { readonly kind: "progress"; readonly bytes: number; readonly total: number | null }
  | { readonly kind: "finish"; readonly outcome: TerminalOutcome };

export interface TerminalOperation {
  readonly id: number;
  readonly kind: TerminalDispatch["kind"];
  readonly startedAt: number;
  readonly sent: { readonly order: number; readonly at: number } | null;
}

export interface TerminalEntry {
  readonly seq: number;
  readonly operation: TerminalOperation;
  readonly event: TerminalEvent;
}

export interface TerminalPage {
  readonly droppedThrough: number;
  readonly nextAfter: number;
  readonly latest: number;
  readonly entries: readonly TerminalEntry[];
}

export interface TerminalServers {
  readonly serverIds: readonly string[];
  readonly nextAfter: number;
  readonly latest: number;
}

export interface TerminalActions {
  terminalServers(chat: TerminalChat, after?: number): Promise<TerminalServers>;
  readTerminal(request: TerminalRead): Promise<TerminalPage>;
  exportTerminal(address: TerminalAddress): Promise<void>;
  onTerminalChange(chat: TerminalChat, callback: (closed: boolean) => void): () => void;
}

export function isTerminalChat(value: unknown): value is TerminalChat {
  return (
    hasFields(value, "sessionId", "chatId") &&
    isSessionIdentifier(value.sessionId) &&
    isSessionIdentifier(value.chatId)
  );
}

export function isTerminalAddress(value: unknown): value is TerminalAddress {
  return (
    hasFields(value, "sessionId", "chatId", "serverId") &&
    isSessionIdentifier(value.sessionId) &&
    isSessionIdentifier(value.chatId) &&
    isSessionIdentifier(value.serverId)
  );
}

function isOperationId(value: unknown): value is number {
  return isSessionRevision(value) && value > 0;
}

export function isTerminalRead(value: unknown): value is TerminalRead {
  return (
    hasFields(value, "sessionId", "chatId", "serverId", "after", "operationId") &&
    isSessionIdentifier(value.sessionId) &&
    isSessionIdentifier(value.chatId) &&
    isSessionIdentifier(value.serverId) &&
    isSessionRevision(value.after) &&
    (value.operationId === null || isOperationId(value.operationId))
  );
}

function boundedText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length <= limit;
}

function isDispatch(value: unknown): value is TerminalDispatch {
  return (
    (hasFields(value, "kind", "command") &&
      value.kind === "ssh" &&
      boundedText(value.command, terminalPageBytes)) ||
    (hasFields(value, "kind", "direction", "path", "peerPath") &&
      value.kind === "sftp" &&
      (value.direction === "read" || value.direction === "write") &&
      boundedText(value.path, 4096) &&
      (value.peerPath === null || boundedText(value.peerPath, 4096)))
  );
}

function isOutcome(value: unknown): value is TerminalOutcome {
  return (
    hasFields(value, "status", "delivery", "reason", "exitCode", "durationMs") &&
    (value.status === "ok" || value.status === "error" || value.status === "unknown") &&
    (value.delivery === "sent" || value.delivery === "not-sent" || value.delivery === "unknown") &&
    (value.reason === null || stopReasons.some((reason) => reason === value.reason)) &&
    (value.exitCode === null || (isSessionRevision(value.exitCode) && value.exitCode <= 255)) &&
    isSessionRevision(value.durationMs)
  );
}

function isStream(value: unknown): value is TerminalStream {
  return value === "stdout" || value === "stderr";
}

function isTerminalEvent(value: unknown): value is TerminalEvent {
  return (
    (hasFields(value, "kind") && value.kind === "start") ||
    (hasFields(value, "kind", "dispatch") && value.kind === "sent" && isDispatch(value.dispatch)) ||
    (hasFields(value, "kind", "text") &&
      value.kind === "stdin" &&
      boundedText(value.text, terminalChunkBytes)) ||
    (hasFields(value, "kind", "stream", "text") &&
      value.kind === "output" &&
      isStream(value.stream) &&
      (value.text === null || boundedText(value.text, terminalChunkBytes))) ||
    (hasFields(value, "kind", "stream", "bytes") &&
      value.kind === "binary" &&
      isStream(value.stream) &&
      isSessionRevision(value.bytes)) ||
    (hasFields(value, "kind", "bytes", "total") &&
      value.kind === "progress" &&
      isSessionRevision(value.bytes) &&
      (value.total === null || isSessionRevision(value.total))) ||
    (hasFields(value, "kind", "outcome") && value.kind === "finish" && isOutcome(value.outcome))
  );
}

function isOperation(value: unknown): value is TerminalOperation {
  return (
    hasFields(value, "id", "kind", "startedAt", "sent") &&
    isOperationId(value.id) &&
    (value.kind === "ssh" || value.kind === "sftp") &&
    isSessionRevision(value.startedAt) &&
    (value.sent === null ||
      (hasFields(value.sent, "order", "at") &&
        isOperationId(value.sent.order) &&
        isSessionRevision(value.sent.at)))
  );
}

function isEntry(value: unknown): value is TerminalEntry {
  return (
    hasFields(value, "seq", "operation", "event") &&
    isOperationId(value.seq) &&
    isOperation(value.operation) &&
    isTerminalEvent(value.event)
  );
}

export function isTerminalPage(value: unknown): value is TerminalPage {
  if (
    !hasFields(value, "droppedThrough", "nextAfter", "latest", "entries") ||
    !isSessionRevision(value.droppedThrough) ||
    !isSessionRevision(value.nextAfter) ||
    !isSessionRevision(value.latest) ||
    value.droppedThrough > value.nextAfter ||
    value.nextAfter > value.latest ||
    !isArrayOf(value.entries, isEntry, terminalPageEntries)
  )
    return false;
  let previous = value.droppedThrough;
  for (const entry of value.entries) {
    if (entry.seq <= previous || entry.seq > value.nextAfter) return false;
    previous = entry.seq;
  }
  return true;
}

export function isTerminalServers(value: unknown): value is TerminalServers {
  return (
    hasFields(value, "serverIds", "nextAfter", "latest") &&
    isSessionRevision(value.nextAfter) &&
    isSessionRevision(value.latest) &&
    value.nextAfter <= value.latest &&
    isArrayOf(value.serverIds, isSessionIdentifier, terminalPageEntries)
  );
}
