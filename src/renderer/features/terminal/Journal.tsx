import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { History } from "./history";
import { Operation } from "./Operation";
import { searchJournal } from "./search";

export interface Position {
  readonly top: number;
  readonly follow: boolean;
  readonly seen: number;
  readonly open: ReadonlySet<number>;
}

const initialPosition: Position = { top: 0, follow: true, seen: 0, open: new Set() };

export function Journal({
  serverId,
  history,
  restorePosition,
  savePosition,
  visible,
  query,
  jump,
  onCount,
}: {
  serverId: string;
  history: History;
  restorePosition: (serverId: string) => Position | undefined;
  savePosition: (serverId: string, position: Position) => void;
  visible: boolean;
  query: string;
  jump: { index: number };
  onCount: (count: number) => void;
}) {
  const view = useRef<HTMLDivElement>(null);
  const matches = useRef<ReturnType<typeof searchJournal> | undefined>(undefined);
  const [initial] = useState(() => restorePosition(serverId) ?? initialPosition);
  const location = useRef(initial);
  const [pausedAt, setPausedAt] = useState(initial.follow ? null : initial.seen);
  const [open, setOpen] = useState(initial.open);
  const lastJump = useRef<{ index: number } | undefined>(undefined);
  const blocks = useMemo(
    () =>
      [...history.blocks].sort(([, left], [, right]) => {
        const a = left.at(-1)!.operation;
        const b = right.at(-1)!.operation;
        return (a.sent?.order ?? Infinity) - (b.sent?.order ?? Infinity) || a.id - b.id;
      }),
    [history.blocks],
  );

  useLayoutEffect(() => {
    const element = view.current!;
    const { follow, top } = location.current;
    if (visible) element.scrollTop = follow ? element.scrollHeight : top;
  }, [visible]);

  useLayoutEffect(() => {
    if (!visible) return;
    const element = view.current!;
    if (location.current.follow) {
      element.scrollTop = element.scrollHeight;
      location.current = { ...location.current, top: element.scrollTop, seen: history.outputAt };
    }
  }, [history, visible]);

  useLayoutEffect(() => {
    const retained = new Set([...open].filter((id) => history.blocks.has(id)));
    location.current = { ...location.current, open: retained };
    savePosition(serverId, location.current);
  }, [history, open, savePosition, serverId]);

  const toggleInput = useCallback((id: number, opened: boolean) => {
    setOpen((current) => {
      if (current.has(id) === opened) return current;
      const next = new Set(current);
      if (opened) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  useLayoutEffect(() => {
    if (!visible || !query) {
      onCount(0);
      return;
    }
    const found = searchJournal(view.current!, query);
    matches.current = found;
    onCount(found.total);
    return () => {
      found.dispose();
      matches.current = undefined;
    };
  }, [history, visible, query, onCount]);

  useLayoutEffect(() => {
    if (!visible || !query) {
      lastJump.current = undefined;
      return;
    }
    const found = matches.current;
    const range = found?.at(Math.min(jump.index, found.total - 1));
    if (!range) return;
    const highlight = new Highlight(range);
    highlight.priority = 1;
    CSS.highlights.set("terminal-current", highlight);
    if (lastJump.current === jump) return;
    lastJump.current = jump;
    const details = range.startContainer.parentElement?.closest("details");
    if (details) details.open = true;
    const element = view.current!;
    const bounds = element.getBoundingClientRect();
    const match = range.getBoundingClientRect();
    if (match.top < bounds.top || match.bottom > bounds.bottom) {
      element.scrollTop += match.top - bounds.top - element.clientHeight / 3;
    }
  }, [history, visible, query, jump]);

  return (
    <>
      <div
        ref={view}
        className="terminal-stream"
        tabIndex={0}
        aria-label="Журнал сервера"
        onScroll={(event) => {
          if (!visible) return;
          const element = event.currentTarget;
          const top = element.scrollTop;
          const follow = element.scrollHeight - element.clientHeight - top < 4;
          location.current = {
            ...location.current,
            top,
            follow,
            seen: follow ? history.outputAt : location.current.seen,
          };
          savePosition(serverId, location.current);
          setPausedAt(follow ? null : location.current.seen);
        }}
      >
        {history.dropped > 0 && <p className="terminal-loss">Начало истории вытеснено</p>}
        {blocks.map(([id, entries]) => (
          <Operation
            key={id}
            serverId={serverId}
            entries={entries}
            stdinOpen={open.has(id)}
            onStdinToggle={toggleInput}
          />
        ))}
      </div>
      {pausedAt !== null && pausedAt < history.outputAt && (
        <button
          type="button"
          className="terminal-latest"
          onClick={() => {
            const element = view.current!;
            element.scrollTop = element.scrollHeight;
            element.focus();
            location.current = {
              ...location.current,
              follow: true,
              seen: history.outputAt,
              top: element.scrollTop,
            };
            savePosition(serverId, location.current);
            setPausedAt(null);
          }}
        >
          ↓ К последнему выводу
        </button>
      )}
    </>
  );
}
