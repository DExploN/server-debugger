import { isAgentInput, maxTurnMessages } from "./agent.js";
import { hasFields, isArrayOf, isSessionIdentifier, isSessionRevision } from "./shape.js";

interface QueueEntry {
  readonly id: string;
  readonly position: number;
  readonly text: string;
  readonly status: "waiting" | "sending" | "unknown";
}

export interface QueueView {
  readonly entries: readonly QueueEntry[];
  readonly requestId: string;
  readonly token: string;
  readonly attempt: { readonly id: string; readonly kind: "start" | "steer" } | null;
  readonly editing: string | null;
  readonly error: string | null;
  readonly ready: boolean;
  readonly awaitingEnd: boolean;
  readonly stopping: boolean;
  readonly manual: boolean;
  readonly changedTargets: boolean;
  readonly failed: boolean;
  readonly closing: boolean;
  readonly canStop: boolean;
  readonly canResume: boolean;
}

export type QueueCommand =
  | { kind: "enqueue"; requestId: string; text: string }
  | { kind: "edit" | "remove" | "retry"; token: string; id: string }
  | { kind: "save"; token: string; id: string; text: string }
  | { kind: "cancel"; token: string; id: string }
  | { kind: "resume" | "stop"; token: string };

export type QueueReply = { messageId: string } | { applied: true } | { error: string };

export function isQueueReply(value: unknown, command: QueueCommand): value is QueueReply {
  if (hasFields(value, "error")) return isSessionIdentifier(value.error);
  return command.kind === "enqueue"
    ? hasFields(value, "messageId") && isSessionIdentifier(value.messageId)
    : hasFields(value, "applied") && value.applied === true;
}

export function isQueueCommand(value: unknown): value is QueueCommand {
  if (hasFields(value, "kind", "requestId", "text"))
    return (
      value.kind === "enqueue" && isSessionIdentifier(value.requestId) && isAgentInput(value.text)
    );
  if (hasFields(value, "kind", "token"))
    return (value.kind === "resume" || value.kind === "stop") && isSessionIdentifier(value.token);
  return (
    ((hasFields(value, "kind", "token", "id") &&
      (value.kind === "edit" ||
        value.kind === "remove" ||
        value.kind === "retry" ||
        value.kind === "cancel")) ||
      (hasFields(value, "kind", "token", "id", "text") &&
        value.kind === "save" &&
        isAgentInput(value.text))) &&
    isSessionIdentifier(value.token) &&
    isSessionIdentifier(value.id)
  );
}

function isEntry(value: unknown): value is QueueEntry {
  return (
    hasFields(value, "id", "position", "text", "status") &&
    isSessionIdentifier(value.id) &&
    isSessionRevision(value.position) &&
    value.position > 0 &&
    isAgentInput(value.text) &&
    (value.status === "waiting" || value.status === "sending" || value.status === "unknown")
  );
}

export function isQueueView(value: unknown): value is QueueView {
  const flags = [
    "ready",
    "awaitingEnd",
    "stopping",
    "manual",
    "changedTargets",
    "failed",
    "closing",
    "canStop",
    "canResume",
  ] as const;
  if (
    !hasFields(value, "entries", "token", "requestId", "attempt", "editing", "error", ...flags) ||
    !flags.every((key) => typeof value[key] === "boolean") ||
    !isSessionIdentifier(value.token) ||
    !isSessionIdentifier(value.requestId) ||
    !(value.error === null || isSessionIdentifier(value.error)) ||
    !isArrayOf(value.entries, isEntry, maxTurnMessages)
  )
    return false;
  const { entries, attempt, editing } = value;
  return (
    new Set(entries.map((entry) => entry.id)).size === entries.length &&
    entries.every((entry, index) => !index || entry.position > entries[index - 1]!.position) &&
    (editing === null ||
      entries.some((entry) => entry.id === editing && entry.status === "waiting")) &&
    (attempt === null ||
      (hasFields(attempt, "id", "kind") &&
        isSessionIdentifier(attempt.id) &&
        (attempt.kind === "start" || attempt.kind === "steer"))) &&
    (attempt !== null) === entries.some((entry) => entry.status === "sending")
  );
}
