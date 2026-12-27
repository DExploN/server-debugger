import type {
  TerminalAddress,
  TerminalChat,
  TerminalDispatch,
  TerminalEntry,
  TerminalEvent,
  TerminalOperation,
  TerminalOutcome,
  TerminalPage,
  TerminalRead,
  TerminalServers,
  TerminalStream,
} from "../contracts/terminal";
import { truncateValue, utf8Size } from "../domain/disclosure";

const historyBytes = 100_000_000;
const terminalPageBytes = 512 * 1024;
const terminalPageEntries = 128;
const terminalChunkBytes = 64 * 1024;
const terminalRecordOverhead = 256;

interface Operation<S> {
  view: TerminalOperation;
  scope: S | undefined;
  binary: Set<TerminalStream>;
}

interface Stored<S> {
  operation: Operation<S>;
  event: TerminalEvent;
  bytes: number;
}

interface Pair<S> {
  latest: number;
  droppedThrough: number;
  sent: number;
  bytes: number;
  entries: Map<number, Stored<S>>;
  operations: Map<number, Set<number>>;
}

type Listener = (closed: boolean) => void;
interface ChatJournal<S> {
  pairs: Map<string, Pair<S>>;
  servers: string[];
  listener?: Listener;
  exportClosers?: Set<() => void>;
}

export interface TerminalSnapshot {
  readonly title: string;
  readonly droppedThrough: number;
  readonly entries: readonly TerminalEntry[];
}

function cost(event: TerminalEvent) {
  switch (event.kind) {
    case "output":
    case "stdin":
      return terminalRecordOverhead + utf8Size(event.text ?? "");
    case "sent": {
      const { dispatch } = event;
      return (
        terminalRecordOverhead +
        (dispatch.kind === "ssh"
          ? utf8Size(dispatch.command)
          : utf8Size(dispatch.path) + utf8Size(dispatch.peerPath ?? ""))
      );
    }
    default:
      return terminalRecordOverhead;
  }
}

function append<S>(
  pair: Pair<S>,
  operation: Operation<S>,
  event: TerminalEvent,
  bytes = cost(event),
) {
  const seq = ++pair.latest;
  pair.entries.set(seq, { operation, event, bytes });
  let sequences = pair.operations.get(operation.view.id);
  if (!sequences) pair.operations.set(operation.view.id, (sequences = new Set()));
  sequences.add(seq);
  pair.bytes += bytes;
  while (pair.bytes > historyBytes) {
    const first = ++pair.droppedThrough;
    const removed = pair.entries.get(first)!;
    pair.entries.delete(first);
    pair.bytes -= removed.bytes;
    const retained = pair.operations.get(removed.operation.view.id)!;
    retained.delete(first);
    if (retained.size === 0) pair.operations.delete(removed.operation.view.id);
  }
}

function notify<S>(chat: ChatJournal<S>, closed = false) {
  try {
    chat.listener?.(closed);
  } catch {
    // Publication cannot interrupt a transport callback or a session transition.
  }
}

export type BeginTerminal = (
  kind: TerminalDispatch["kind"],
  startedAt: number,
) => ReturnType<ReturnType<typeof createTerminalJournal>["begin"]>;

export function createTerminalJournal<S extends { readonly chatId: string }>(
  sessionId: string,
  chatTitle: (chatId: string) => string | undefined,
  authorized: (scope: S, serverId: string) => boolean,
) {
  const chats = new Map<string, ChatJournal<S>>();
  let nextOperation = 0;

  function journal(chatId: string) {
    let chat = chats.get(chatId);
    if (!chat) {
      chat = { pairs: new Map(), servers: [] };
      chats.set(chatId, chat);
    }
    return chat;
  }

  function open(address: TerminalChat) {
    return address.sessionId === sessionId && chatTitle(address.chatId) !== undefined;
  }

  return {
    begin(scope: S, serverId: string, kind: TerminalDispatch["kind"], startedAt = Date.now()) {
      const { chatId } = scope;
      if (
        chatTitle(chatId) === undefined ||
        !authorized(scope, serverId) ||
        !Number.isSafeInteger(startedAt) ||
        startedAt < 0
      )
        return;
      const chat = journal(chatId);
      let pair = chat.pairs.get(serverId);
      if (!pair) {
        pair = {
          latest: 0,
          droppedThrough: 0,
          sent: 0,
          bytes: 0,
          entries: new Map(),
          operations: new Map(),
        };
        chat.pairs.set(serverId, pair);
        chat.servers.push(serverId);
      }
      const operation: Operation<S> = {
        view: { id: ++nextOperation, kind, startedAt, sent: null },
        scope,
        binary: new Set(),
      };
      append(pair, operation, { kind: "start" });
      notify(chat);

      function current() {
        const owner = operation.scope;
        if (!owner || !authorized(owner, serverId)) return;
        const live = chats.get(chatId);
        const active = live?.pairs.get(serverId);
        if (live && active) return { live, active };
      }

      function text(kind: "stdin" | TerminalStream, value: string) {
        const state = current();
        if (!state || operation.view.kind !== "ssh") return;
        const { live, active } = state;
        if (kind !== "stdin" && (operation.binary.has(kind) || !value)) return;
        let offset = 0;
        do {
          const part = truncateValue(value.slice(offset), terminalChunkBytes).value;
          // Copy a fragment so a retained suffix does not keep an evicted string alive.
          const content =
            offset === 0 && part.length === value.length ? value : part.split("").join("");
          append(
            active,
            operation,
            kind === "stdin"
              ? { kind, text: content }
              : { kind: "output", stream: kind, text: content },
          );
          offset += part.length;
        } while (offset < value.length);
        notify(live);
      }

      return {
        sent(dispatch: TerminalDispatch, at = Date.now()) {
          const state = current();
          const event = { kind: "sent", dispatch } as const;
          if (
            !state ||
            operation.view.sent ||
            dispatch.kind !== kind ||
            !Number.isSafeInteger(at) ||
            at < 0
          )
            return;
          const bytes = cost(event);
          if (bytes > terminalPageBytes) return;
          const { live, active } = state;
          operation.view = { ...operation.view, sent: { order: ++active.sent, at } };
          append(active, operation, { kind: "sent", dispatch: { ...dispatch } }, bytes);
          notify(live);
        },
        stdin(value: string) {
          text("stdin", value);
        },
        output(stream: TerminalStream, value: string) {
          text(stream, value);
        },
        binary(stream: TerminalStream, bytes: number) {
          const state = current();
          const event = { kind: "binary", stream, bytes } as const;
          if (!state || kind !== "ssh") return;
          const { live, active } = state;
          if (!operation.binary.has(stream)) {
            operation.binary.add(stream);
            for (const seq of active.operations.get(operation.view.id) ?? []) {
              const record = active.entries.get(seq)!;
              if (record.event.kind !== "output" || record.event.stream !== stream) continue;
              active.bytes -= record.bytes - terminalRecordOverhead;
              record.bytes = terminalRecordOverhead;
              record.event = { kind: "output", stream, text: null };
            }
          }
          append(active, operation, event);
          notify(live);
        },
        progress(bytes: number, total: number | null) {
          const state = current();
          const event = { kind: "progress", bytes, total } as const;
          if (!state || kind !== "sftp") return;
          append(state.active, operation, event);
          notify(state.live);
        },
        finish(outcome: TerminalOutcome) {
          const state = current();
          if (!state) return;
          operation.scope = undefined;
          append(state.active, operation, { kind: "finish", outcome: { ...outcome } });
          notify(state.live);
        },
      };
    },
    retireInvalid(chatId: string) {
      const chat = chats.get(chatId);
      if (!chat) return;
      let changed = false;
      for (const [serverId, pair] of chat.pairs) {
        for (const sequences of pair.operations.values()) {
          const operation = pair.entries.get(sequences.values().next().value!)!.operation;
          if (!operation.scope || authorized(operation.scope, serverId)) continue;
          operation.scope = undefined;
          append(pair, operation, {
            kind: "finish",
            outcome: {
              status: "unknown",
              delivery: operation.view.sent ? "sent" : "unknown",
              reason: "target-revoked",
              exitCode: null,
              durationMs: Math.max(0, Date.now() - operation.view.startedAt),
            },
          });
          changed = true;
        }
      }
      if (changed) notify(chat);
    },
    servers(address: TerminalChat, after: number): TerminalServers | undefined {
      if (!open(address)) return;
      const servers = chats.get(address.chatId)?.servers ?? [];
      if (after > servers.length) return;
      const serverIds = servers.slice(after, after + terminalPageEntries);
      return { serverIds, nextAfter: after + serverIds.length, latest: servers.length };
    },
    read(request: TerminalRead): TerminalPage | undefined {
      if (!open(request)) return;
      const pair = chats.get(request.chatId)?.pairs.get(request.serverId);
      const { after, operationId } = request;
      if (
        !pair ||
        after > pair.latest ||
        (operationId !== null && !pair.operations.has(operationId))
      )
        return;

      const { droppedThrough, latest } = pair;
      const entries: TerminalEntry[] = [];
      let bytes = 0;
      let nextAfter = Math.max(after, droppedThrough);
      const end = Math.min(latest, nextAfter + terminalPageEntries);
      while (nextAfter < end) {
        const seq = nextAfter + 1;
        const { operation, event, bytes: size } = pair.entries.get(seq)!;
        if (operationId === null || operation.view.id === operationId) {
          if (bytes + size > terminalPageBytes) break;
          bytes += size;
          entries.push({ seq, operation: operation.view, event });
        }
        nextAfter = seq;
      }
      return { droppedThrough, nextAfter, latest, entries };
    },
    capture(address: TerminalAddress, onClose: () => void) {
      if (address.sessionId !== sessionId) return;
      const title = chatTitle(address.chatId);
      const chat = chats.get(address.chatId);
      const pair = chat?.pairs.get(address.serverId);
      if (title === undefined || !chat || !pair) return;
      const snapshot: TerminalSnapshot = {
        title,
        droppedThrough: pair.droppedThrough,
        entries: Array.from(pair.entries, ([seq, { operation, event }]) => ({
          seq,
          operation: operation.view,
          event,
        })),
      };
      const closers = (chat.exportClosers ??= new Set());
      closers.add(onClose);
      return { snapshot, stop: () => closers.delete(onClose) };
    },
    subscribe(address: TerminalChat, listener: Listener) {
      if (!open(address)) return;
      const chat = journal(address.chatId);
      chat.listener = listener;
      return () => {
        if (chat.listener === listener) delete chat.listener;
      };
    },
    closeChat(chatId: string) {
      const chat = chats.get(chatId);
      if (!chat) return;
      chats.delete(chatId);
      for (const close of chat.exportClosers ?? []) close();
      notify(chat, true);
      delete chat.listener;
    },
  };
}
