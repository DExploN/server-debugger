import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { TerminalChat } from "../../../contracts/terminal";
import { Icon } from "../../ui/Icon";
import { ide } from "../../platform/ide";
import { useHistory } from "./history";
import { Journal, type Position } from "./Journal";

export interface TerminalView {
  readonly collapsed: boolean;
  readonly selected?: string;
  readonly positions: ReadonlyMap<string, Position>;
  readonly seen: ReadonlyMap<string, number>;
}

const defaultWidth = 40;
function widthBetweenLimits(width: number) {
  return Math.min(65, Math.max(25, width));
}

export function Terminal({
  chat,
  view,
  remember,
  children,
}: {
  chat: TerminalChat;
  view: TerminalView;
  remember: (update: Partial<TerminalView>) => void;
  children: (toggle: ReactNode) => ReactNode;
}) {
  const { histories, status, retry } = useHistory(chat);
  const [collapsed, setCollapsed] = useState(view.collapsed);
  const [width, setWidth] = useState(() => {
    try {
      return widthBetweenLimits(Number(localStorage.getItem("terminalWidth")) || defaultWidth);
    } catch {
      return defaultWidth;
    }
  });
  const [selected, select] = useState(view.selected);
  const active = selected && histories.has(selected) ? selected : histories.keys().next().value;
  const history = active === undefined ? undefined : histories.get(active);
  const [exportStatus, setExportStatus] = useState<"idle" | "saving" | "error">("idle");
  const [searchOpen, openSearch] = useState(false);
  const [query, setQuery] = useState("");
  const [count, setCount] = useState(0);
  const [jump, setJump] = useState({ index: 0 });
  const [seen, setSeen] = useState<ReadonlyMap<string, number>>(view.seen);
  const positions = useRef(view.positions);
  const field = useRef<HTMLInputElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const reopen = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const dragStart = useRef<{ x: number; width: number } | null>(null);

  function resize(next: number) {
    const percent = widthBetweenLimits(next);
    setWidth(percent);
    try {
      localStorage.setItem("terminalWidth", String(percent));
    } catch {
      // The current layout remains usable without storage.
    }
  }

  if (
    active !== undefined &&
    !collapsed &&
    history &&
    history.outputAt !== (seen.get(active) ?? 0)
  ) {
    setSeen(new Map(seen).set(active, history.outputAt));
  }
  useLayoutEffect(() => remember({ seen }), [remember, seen]);

  const restorePosition = useCallback((serverId: string) => positions.current.get(serverId), []);
  const savePosition = useCallback(
    (serverId: string, position: Position) => {
      positions.current = new Map(positions.current).set(serverId, position);
      remember({ positions: positions.current });
    },
    [remember],
  );

  function toggle(next: boolean) {
    remember({ collapsed: next });
    setCollapsed(next);
    if (next) reopen.current?.focus();
    else requestAnimationFrame(() => panel.current?.focus());
  }

  function search() {
    openSearch(true);
    if (searchOpen) field.current?.select();
  }

  function exportLog() {
    if (active === undefined || exportStatus === "saving") return;
    setExportStatus("saving");
    ide.exportTerminal({ ...chat, serverId: active }).then(
      () => setExportStatus("idle"),
      () => setExportStatus("error"),
    );
  }
  function closeSearch() {
    openSearch(false);
    setQuery("");
    setJump({ index: 0 });
    searchButton.current?.focus();
  }
  const index = count ? Math.min(jump.index, count - 1) : 0;
  function step(by: number) {
    if (count) setJump({ index: (index + by + count) % count });
  }

  const activity =
    [...histories.values()].some(({ running }) => running) ||
    [...histories].some(([id, pair]) => (seen.get(id) ?? 0) < pair.outputAt);
  return (
    <div
      className="terminal-layout"
      ref={surface}
      style={{
        gridTemplateColumns: collapsed
          ? undefined
          : `minmax(0, 1fr) 1px clamp(250px, ${width}%, 100% - 346px)`,
      }}
    >
      <div className="terminal-chat">
        {children(
          <button
            ref={reopen}
            type="button"
            className="terminal-toggle"
            aria-controls="terminal"
            aria-expanded={!collapsed}
            onClick={() => toggle(!collapsed)}
          >
            Терминал
            {collapsed && activity && (
              <span className="terminal-unread" role="img" aria-label="Активность" />
            )}
          </button>,
        )}
      </div>
      {!collapsed && (
        <div
          className="terminal-split"
          role="separator"
          tabIndex={0}
          aria-label="Ширина терминала"
          aria-controls="terminal"
          aria-orientation="vertical"
          aria-valuemin={25}
          aria-valuemax={65}
          aria-valuenow={Math.round(width)}
          onDoubleClick={() => resize(defaultWidth)}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            dragStart.current = { x: event.clientX, width };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onLostPointerCapture={() => {
            dragStart.current = null;
          }}
          onPointerMove={(event) => {
            const start = dragStart.current;
            if (start)
              resize(
                start.width + (100 * (start.x - event.clientX)) / surface.current!.clientWidth,
              );
          }}
          onKeyDown={(event) => {
            const next = { ArrowLeft: width + 2, ArrowRight: width - 2, Home: 25, End: 65 }[
              event.key
            ];
            if (next === undefined) return;
            event.preventDefault();
            resize(next);
          }}
        />
      )}
      <section
        id="terminal"
        ref={panel}
        hidden={collapsed}
        aria-label="Терминал"
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.defaultPrevented) return;
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f" && history) {
            event.preventDefault();
            search();
          } else if (event.key === "Escape" && searchOpen) {
            event.preventDefault();
            closeSearch();
          }
        }}
      >
        <header className="terminal-header">
          <nav aria-label="Серверы журнала">
            {[...histories].map(([id, pair]) => (
              <button
                key={id}
                type="button"
                aria-pressed={id === active}
                onClick={() => {
                  remember({ selected: id });
                  select(id);
                  if (id !== active) setJump({ index: 0 });
                }}
              >
                {pair.running && (
                  <span className="terminal-busy" role="img" aria-label="Выполняется">
                    ◌
                  </span>
                )}
                {id}
                {(id !== active || collapsed) && (seen.get(id) ?? 0) < pair.outputAt && (
                  <span className="terminal-unread" role="img" aria-label="Новый вывод" />
                )}
              </button>
            ))}
          </nav>
          <button
            ref={searchButton}
            type="button"
            className="icon-button"
            disabled={!history}
            aria-label="Найти в журнале"
            title="Найти в журнале"
            aria-expanded={searchOpen}
            onClick={search}
          >
            <Icon name="search" />
          </button>
          <button
            type="button"
            className="icon-button"
            disabled={!history || exportStatus === "saving"}
            aria-label="Скачать лог"
            title="Скачать лог"
            onClick={exportLog}
          >
            <Icon name="download" />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Свернуть терминал"
            title="Свернуть терминал"
            onClick={() => toggle(true)}
          >
            <Icon name="panel" />
          </button>
        </header>
        {exportStatus === "error" && <div role="alert">Не удалось сохранить лог.</div>}
        {searchOpen && history && (
          <form className="terminal-search" onSubmit={(event) => event.preventDefault()}>
            <input
              type="search"
              ref={field}
              autoFocus
              placeholder="Найти в журнале"
              aria-label="Найти в журнале"
              value={query}
              onChange={(event) => {
                setQuery(event.currentTarget.value);
                setJump({ index: 0 });
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                event.preventDefault();
                step(event.shiftKey ? -1 : 1);
              }}
            />
            {query && (
              <output>
                {count ? index + 1 : 0} из {count}
              </output>
            )}
            <button
              type="button"
              disabled={!query || !count}
              aria-label="Предыдущее совпадение"
              onClick={() => step(-1)}
            >
              ↑
            </button>
            <button
              type="button"
              disabled={!query || !count}
              aria-label="Следующее совпадение"
              onClick={() => step(1)}
            >
              ↓
            </button>
            <button type="button" aria-label="Закрыть поиск" onClick={closeSearch}>
              ×
            </button>
          </form>
        )}
        {history && active !== undefined ? (
          <Journal
            key={active}
            serverId={active}
            history={history}
            restorePosition={restorePosition}
            savePosition={savePosition}
            visible={!collapsed}
            query={query}
            jump={jump}
            onCount={setCount}
          />
        ) : (
          <div className="terminal-empty">
            {status === "loading"
              ? "Загружается журнал…"
              : status === "ready"
                ? "Здесь появятся команды и ответы серверов"
                : "Журнал недоступен."}
            {status === "error" && (
              <button type="button" onClick={retry}>
                Повторить чтение
              </button>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
