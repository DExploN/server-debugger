import { useEffect, useState } from "react";
import type {
  TerminalChat,
  TerminalEntry,
  TerminalPage,
  TerminalStream,
} from "../../../contracts/terminal";
import { ide } from "../../platform/ide";

export interface History {
  readonly after: number;
  readonly outputAt: number;
  readonly dropped: number;
  readonly blocks: ReadonlyMap<number, readonly TerminalEntry[]>;
  readonly running: boolean;
}

const empty: History = { after: 0, outputAt: 0, dropped: 0, blocks: new Map(), running: false };

function append(history: History, pages: readonly TerminalPage[]): History {
  const page = pages.at(-1)!;
  if (history.after === page.nextAfter && history.dropped === page.droppedThrough) return history;
  const blocks = new Map(history.blocks);
  if (page.droppedThrough > history.dropped) {
    for (const [id, events] of blocks) {
      if (events[0]!.seq > page.droppedThrough) continue;
      const retained = events.filter(({ seq }) => seq > page.droppedThrough);
      if (retained.length) blocks.set(id, retained);
      else blocks.delete(id);
    }
  }

  // Copy each updated block once. A binary classification also retires any
  // text the window previously read from that stream.
  const changed = new Map<number, TerminalEntry[]>();
  const binary = new Map<number, Set<TerminalStream>>();
  let outputAt = history.outputAt;
  for (const entry of pages.flatMap(({ entries }) => entries)) {
    if (entry.seq <= page.droppedThrough) continue;
    const { operation, event, seq } = entry;
    let events = changed.get(operation.id);
    if (!events) {
      events = [...(blocks.get(operation.id) ?? [])];
      changed.set(operation.id, events);
    }
    if (event.kind === "binary") {
      const streams = binary.get(operation.id) ?? new Set<TerminalStream>();
      streams.add(event.stream);
      binary.set(operation.id, streams);
    }
    events.push(entry);
    if (event.kind !== "start") outputAt = seq;
  }
  for (const [id, events] of changed) {
    const streams = binary.get(id);
    if (streams) {
      for (const [index, previous] of events.entries()) {
        const { event } = previous;
        if (event.kind === "output" && event.text !== null && streams.has(event.stream)) {
          events[index] = { ...previous, event: { ...event, text: null } };
        }
      }
    }
    blocks.set(id, events);
  }
  return {
    after: page.nextAfter,
    dropped: page.droppedThrough,
    outputAt,
    blocks,
    running: [...blocks.values()].some((events) => events.at(-1)?.event.kind !== "finish"),
  };
}

export function useHistory({ sessionId, chatId }: TerminalChat) {
  const [histories, setHistories] = useState<ReadonlyMap<string, History>>(() => new Map());
  const [status, setStatus] = useState<"loading" | "ready" | "error" | "closed">("loading");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const chat = { sessionId, chatId };
    const pairs = new Map<string, History>();
    let cursor = 0;
    let live = true;
    let busy = false;
    let dirty = false;

    async function refresh() {
      dirty = true;
      if (busy) return;
      busy = true;
      try {
        while (live && dirty) {
          dirty = false;
          let latest: number;
          do {
            const page = await ide.terminalServers(chat, cursor);
            if (!live) return;
            cursor = page.nextAfter;
            latest = page.latest;
            for (const id of page.serverIds) pairs.set(id, empty);
          } while (cursor < latest);

          for (const [serverId, previous] of pairs) {
            const pages: TerminalPage[] = [];
            let after = previous.after;
            let through: number | undefined;
            do {
              const page = await ide.readTerminal({
                ...chat,
                serverId,
                after,
                operationId: null,
              });
              if (!live) return;
              through ??= page.latest;
              after = page.nextAfter;
              pages.push(page);
            } while (after < through);
            pairs.set(serverId, append(previous, pages));
          }
          setHistories(new Map(pairs));
          setStatus("ready");
        }
      } finally {
        busy = false;
      }
    }

    const unsubscribe = ide.onTerminalChange(chat, (closed) => {
      if (!live) return;
      if (closed) {
        live = false;
        setHistories(new Map());
        setStatus("closed");
      } else {
        refresh().catch(() => {
          if (!live) return;
          setHistories(new Map());
          setStatus("error");
        });
      }
    });
    return () => {
      live = false;
      unsubscribe();
    };
  }, [sessionId, chatId, attempt]);
  return { histories, status, retry: () => setAttempt(attempt + 1) };
}
