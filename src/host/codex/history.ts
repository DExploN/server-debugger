import type { AgentEvent } from "../../application/agent/session.js";
import {
  isAgentId,
  isTurnStatus,
  maxMessageLength,
  maxTurnMessages,
} from "../../contracts/agent.js";
import type { AgentMessage, AgentTurn } from "../../contracts/agent.js";
import type { ServerNotification } from "./protocol.js";

export const selectedTargetsPrefix = "Current SSH aliases selected in Server Debugger: ";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function message(value: unknown, complete: boolean, echoes?: ReadonlySet<string>) {
  if (!record(value) || !isAgentId(value.id)) return;
  const role = value.type === "agentMessage" ? "assistant" : "user";
  let text = "";
  if (value.type === "agentMessage" && typeof value.text === "string") {
    text = value.text;
  } else if (value.type === "userMessage" && Array.isArray(value.content)) {
    // Queued input is projected from the acknowledged local batch, never from its echo.
    if (typeof value.clientId === "string" && echoes?.has(value.clientId)) return;
    for (const [index, part] of value.content.entries()) {
      if (record(part) && part.type === "text" && typeof part.text === "string") {
        if (
          index > 0 &&
          index === value.content.length - 1 &&
          part.text.startsWith(selectedTargetsPrefix)
        )
          continue;
        text += part.text.slice(0, maxMessageLength + 1 - text.length);
      }
    }
  } else {
    return;
  }
  const item: AgentMessage = {
    id: value.id,
    role,
    text: text.slice(0, maxMessageLength),
    complete: complete || role === "user",
  };
  return { item, partial: text.length > maxMessageLength };
}

export function projectTurn(value: unknown, echoes?: ReadonlySet<string>) {
  if (
    !record(value) ||
    !isAgentId(value.id) ||
    !isTurnStatus(value.status) ||
    !Array.isArray(value.items)
  )
    return;
  const messages: AgentMessage[] = [];
  let partial = false;
  for (const raw of value.items as unknown[]) {
    const projected = message(
      raw,
      value.status !== "inProgress" || (record(raw) && Number.isSafeInteger(raw.completedAtMs)),
      echoes,
    );
    if (!projected) continue;
    if (messages.length >= maxTurnMessages) {
      partial = true;
      break;
    }
    messages.push(projected.item);
    partial ||= projected.partial;
  }
  const turn: AgentTurn = { id: value.id, status: value.status, messages };
  return { turn, partial };
}

export function projectEvent(
  frame: ServerNotification,
  echoes?: ReadonlySet<string>,
): AgentEvent | undefined {
  const { method, params } = frame;
  if (!record(params) || !isAgentId(params.threadId)) return;
  const { threadId } = params;
  if (method === "turn/started" || method === "turn/completed") {
    const projected = projectTurn(params.turn, echoes);
    if (projected) return { kind: "turn", threadId, ...projected };
    return;
  }
  if (!isAgentId(params.turnId)) return;
  const { turnId } = params;
  if (method === "item/started" || method === "item/completed") {
    const projected = message(params.item, method === "item/completed", echoes);
    if (projected) return { kind: "item", threadId, turnId, ...projected };
  }
  if (
    method === "item/agentMessage/delta" &&
    isAgentId(params.itemId) &&
    typeof params.delta === "string"
  ) {
    return {
      kind: "delta",
      threadId,
      turnId,
      itemId: params.itemId,
      text: params.delta.slice(0, maxMessageLength + 1),
    };
  }
}

interface ThreadMetadata {
  threadId: string;
  profileId: string;
  chatId: string;
  mode: string;
  ephemeral: boolean;
}

interface HistorySource {
  // Resolve against the host's ownership records. A thread ID from Codex is insufficient.
  metadata(threadId: string): ThreadMetadata | undefined;
  verify(metadata: ThreadMetadata): Promise<boolean>;
  resume(threadId: string): Promise<unknown>;
  page?(threadId: string, cursor: string, limit: number): Promise<unknown>;
}

const pageSize = 8;
const maxPages = 4;

export async function restoreCodexHistory(
  source: HistorySource,
  known: Pick<ThreadMetadata, "threadId" | "profileId" | "chatId">,
  authorized: () => boolean,
) {
  const metadata = source.metadata(known.threadId);
  if (
    !authorized() ||
    !metadata ||
    metadata.threadId !== known.threadId ||
    metadata.chatId !== known.chatId ||
    metadata.profileId !== known.profileId ||
    metadata.mode !== "diagnostic" ||
    metadata.ephemeral ||
    !(await source.verify(metadata)) ||
    !authorized()
  )
    throw new Error("History unavailable");

  const snapshot = await source.resume(known.threadId);
  if (
    !authorized() ||
    !record(snapshot) ||
    !record(snapshot.thread) ||
    snapshot.thread.id !== known.threadId ||
    snapshot.thread.ephemeral !== false
  )
    throw new Error("History unavailable");
  // When the server returns a page, it is newest first. Keep the newest copy of each turn.
  const first = snapshot.initialTurnsPage;
  if (first == null && Array.isArray(snapshot.thread.turns)) {
    const all = snapshot.thread.turns as unknown[];
    return projectPages(all.slice(-pageSize * maxPages), all.length > pageSize * maxPages);
  }
  if (!record(first) || !Array.isArray(first.data) || first.data.length > pageSize) {
    throw new Error("History unavailable");
  }
  const turns: unknown[] = [...first.data];
  const cursors = new Set<string>();
  let cursor = first.nextCursor;
  const revision = snapshot.itemsRevision;
  while (
    typeof cursor === "string" &&
    cursor.length > 0 &&
    cursor.length <= 4096 &&
    cursors.size < maxPages - 1 &&
    !cursors.has(cursor) &&
    source.page &&
    typeof revision === "string" &&
    revision.length > 0
  ) {
    if (!authorized()) throw new Error("History unavailable");
    cursors.add(cursor);
    const page = await source.page(known.threadId, cursor, pageSize);
    if (!authorized()) throw new Error("History unavailable");
    if (
      !record(page) ||
      !Array.isArray(page.data) ||
      page.data.length > pageSize ||
      page.itemsRevision !== revision
    )
      break;
    turns.push(...page.data);
    cursor = page.nextCursor;
  }
  return projectPages(turns.reverse(), cursor !== null);
}

function projectPages(rawTurns: readonly unknown[], partial: boolean) {
  const turns = new Map<string, AgentTurn>();
  for (const raw of rawTurns) {
    const projected = projectTurn(raw);
    if (!projected || turns.has(projected.turn.id) || (record(raw) && raw.itemsView !== "full"))
      partial = true;
    if (projected) {
      partial ||= projected.partial;
      turns.set(projected.turn.id, projected.turn);
    }
  }
  if ([...turns.values()].filter(({ status }) => status === "inProgress").length > 1) {
    throw new Error("History unavailable");
  }
  return { turns: [...turns.values()], partial };
}
