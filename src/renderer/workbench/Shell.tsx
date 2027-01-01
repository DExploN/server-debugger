import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SessionView } from "../../contracts/session";
import {
  Chat,
  ChatStoreContext,
  Composer,
  SelfCheck,
  Servers,
  createChatStore,
  queuePaused,
  useChatStore,
  useSession,
} from "../features/chat/public";
import { Terminal, type TerminalView } from "../features/terminal/public";
import { diagnosticMessage, ide } from "../platform/ide";
import { Dialog } from "../ui/Dialog";
import { Icon } from "../ui/Icon";
import { chatStatus, labels, useReading } from "./reading";

const narrowViewport = "(max-width: 800px)";
const initialTerminal: TerminalView = { collapsed: false, positions: new Map(), seen: new Map() };

export function Shell() {
  const [store] = useState(() => createChatStore());
  return (
    <ChatStoreContext.Provider value={store}>
      <Workbench />
    </ChatStoreContext.Provider>
  );
}

export function Workbench({
  initialChatId,
  initiallyCollapsed,
}: {
  initialChatId?: string | undefined;
  initiallyCollapsed?: (chatId: string) => boolean;
}) {
  const { session, ready, failed, drafts } = useSession();
  const { retry } = useChatStore();
  const imported = session?.targetImport;
  const status = failed
    ? "Не удалось прочитать сессию."
    : imported?.status === "unavailable"
      ? "Не удалось прочитать конфигурацию SSH. Диагностика приостановлена."
      : imported?.status === "loading"
        ? "Загружается конфигурация SSH."
        : imported?.servers.length === 0
          ? "В конфигурации SSH нет алиасов серверов."
          : undefined;
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState<string>();
  const [narrow, setNarrow] = useState(() => window.matchMedia(narrowViewport).matches);
  const [wideSidebar, setWideSidebar] = useState(true);
  const [drawer, setDrawer] = useState(false);
  const [terminalViews] = useState(() => new Map<string, TerminalView>());
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState(initialChatId);
  const [rename, setRename] = useState<{ id: string; title: string }>();
  const [renameError, setRenameError] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [opening, setOpening] = useState<{ id?: string }>();
  const [creating, setCreating] = useState(false);
  const [createFailure, setCreateFailure] = useState<string>();
  const createPending = useRef(false);
  const selectionRevision = useRef(0);
  const toggle = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLButtonElement>(null);
  const queryField = useRef<HTMLInputElement>(null);
  const focusedChat = useRef<HTMLButtonElement>(null);
  const viewportOpener = useRef<HTMLElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const restoreDrawerFocus = useRef(false);
  const drawerClose = useRef<HTMLButtonElement>(null);

  const drawerOpen = narrow && drawer;
  const sidebarVisible = narrow ? drawerOpen : wideSidebar;
  const chats = session?.chats.toReversed() ?? [];
  const index = chats.findIndex((chat) => chat.id === selectedId);
  const active = opening
    ? chats.find(({ id }) => id === opening.id)
    : chats[index < 0 ? Math.min(selectedIndex, chats.length - 1) : index];

  if (session && !opening) {
    if (selectedId !== active?.id) setSelectedId(active?.id);
    if (index >= 0 && index !== selectedIndex) setSelectedIndex(index);
  }

  const request = session?.closeRequest;
  const notes = request
    ? session.chats.filter(
        (chat) =>
          (request.chatId === null || request.chatId === chat.id) &&
          (drafts.get(chat.id)?.text.trim() ||
            drafts.get(chat.id)?.recovery ||
            drafts.get(chat.id)?.pending),
      ).length
    : 0;
  const warn = request && (request.agents || request.messages || notes);
  const requestId = request?.id;
  const [warned, setWarned] = useState<string>();
  if (warn && warned !== requestId) setWarned(requestId);
  function decideClose(confirm: boolean) {
    if (requestId)
      ide.decideClose(requestId, confirm).catch(() => setError("Не удалось завершить закрытие."));
  }
  useLayoutEffect(() => {
    if (requestId && !warn && warned !== requestId) {
      ide.decideClose(requestId, true).catch(() => setError("Не удалось завершить закрытие."));
    }
  }, [requestId, warn, warned]);

  function startRename(chat: SessionView["chats"][number]) {
    setRenameError(false);
    setRename({ id: chat.id, title: chat.title });
  }

  if (opening && active && ready) {
    setSelectedId(active.id);
    setOpening(undefined);
  }

  useLayoutEffect(() => {
    if (drawerOpen) drawerClose.current?.focus();
  }, [drawerOpen]);

  useEffect(() => {
    const media = window.matchMedia(narrowViewport);
    function onViewportChange(event?: MediaQueryListEvent) {
      const focused = document.activeElement;
      if (event && focused instanceof HTMLElement && sidebar.current?.contains(focused)) {
        viewportOpener.current = focused;
      }
      setNarrow(media.matches);
      if (!media.matches) setDrawer(false);
    }
    media.addEventListener("change", onViewportChange);
    onViewportChange();
    return () => media.removeEventListener("change", onViewportChange);
  }, []);

  function openSearch() {
    focusedChat.current = null;
    setQuery("");
    setSearchOpen(true);
  }

  useLayoutEffect(() => {
    if (!drawerOpen && restoreDrawerFocus.current) {
      restoreDrawerFocus.current = false;
      toggle.current?.focus();
    }
  }, [drawerOpen]);

  useLayoutEffect(() => {
    const opener = viewportOpener.current;
    viewportOpener.current = null;
    if (opener && (!opener.isConnected || opener.closest("[hidden]"))) {
      toggle.current?.focus();
    }
  }, [narrow]);

  function dismissDrawer() {
    restoreDrawerFocus.current = true;
    setDrawer(false);
  }

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]"))
        return;

      if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        (event.code === "KeyK" || (!event.code && event.key.toLowerCase() === "k"))
      ) {
        event.preventDefault();
        if (!event.repeat) openSearch();
      } else if (event.key === "Escape" && drawerOpen) {
        event.preventDefault();
        if (!event.repeat) dismissDrawer();
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [drawerOpen]);

  function selectChat(id: string) {
    selectionRevision.current += 1;
    setOpening(undefined);
    setSelectedId(id);
    setSearchOpen(false);
    if (drawerOpen) dismissDrawer();
  }

  async function createChat() {
    if (!ready || changing || createPending.current) return;
    createPending.current = true;
    setCreating(true);
    const revision = ++selectionRevision.current;
    setCreateFailure(undefined);
    try {
      const id = await ide.openChat("Новый чат");
      if (revision === selectionRevision.current) {
        setOpening({ id });
        if (drawerOpen) dismissDrawer();
      }
    } finally {
      createPending.current = false;
      setCreating(false);
    }
  }

  async function closeChat(chatId: string) {
    if (!ready || changing) return;
    setChanging(true);
    setError(undefined);
    try {
      await ide.closeChat(chatId);
    } finally {
      setChanging(false);
    }
  }

  const reading = useReading(
    session,
    active?.id,
    active?.agent?.turns.at(-1),
    active && drafts.get(active.id)?.sent,
    drawerOpen,
  );

  function chatButton(chat: SessionView["chats"][number]) {
    const current = chat.id === active?.id;
    const state = chatStatus(chat, reading.seen.get(chat.id));
    const count = chat.queue?.entries.length;
    const paused = chat.queue && queuePaused(chat.queue);
    return (
      <button
        key={chat.id}
        type="button"
        className={current ? "sidebar-item active" : "sidebar-item"}
        aria-current={current ? "true" : undefined}
        title={chat.title}
        onClick={() => selectChat(chat.id)}
        onDoubleClick={() => startRename(chat)}
        onKeyDown={(event) => {
          if (event.key === "F2") startRename(chat);
        }}
        onFocus={(event) => {
          focusedChat.current = event.currentTarget;
        }}
      >
        <span
          className="chat-dot"
          data-state={state}
          role={state ? "img" : undefined}
          title={state ? labels[state] : "Свободен"}
          aria-label={state && labels[state]}
        />
        <span className="clip">{chat.title}</span>
        {!!count && (
          <span
            className="chat-count"
            role="img"
            aria-label={`${paused ? "Очередь приостановлена" : "В очереди"}: ${count}`}
          >
            {paused && "Ⅱ "}
            {count}
          </span>
        )}
      </button>
    );
  }

  const found = searchOpen
    ? chats.filter(({ title }) =>
        title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
      )
    : [];

  function sidebarFocusTarget() {
    return sidebarVisible ? search.current : toggle.current;
  }

  useLayoutEffect(() => {
    if (
      focusedChat.current &&
      !focusedChat.current.isConnected &&
      document.activeElement === document.body
    ) {
      focusedChat.current = null;
      const fallback = searchOpen ? queryField.current : sidebarFocusTarget();
      fallback?.focus();
    }
  });

  const address =
    session && active ? { sessionId: session.sessionId, chatId: active.id } : undefined;
  const viewId = address && JSON.stringify([address.sessionId, address.chatId]);
  const terminalView =
    viewId && active
      ? (terminalViews.get(viewId) ?? {
          ...initialTerminal,
          collapsed: initiallyCollapsed?.(active.id) ?? false,
        })
      : undefined;
  function rememberTerminal(update: Partial<TerminalView>) {
    if (viewId && terminalView) {
      terminalViews.set(viewId, { ...(terminalViews.get(viewId) ?? terminalView), ...update });
    }
  }

  useEffect(() => {
    if (!session) return;
    const open = new Set(session.chats.map(({ id }) => JSON.stringify([session.sessionId, id])));
    for (const id of terminalViews.keys()) {
      if (!open.has(id)) terminalViews.delete(id);
    }
  }, [session, terminalViews]);

  const newChat = (
    <button
      type="button"
      className="new-chat"
      disabled={!ready || changing || creating || !!opening}
      onClick={() => {
        createChat().catch((error: unknown) =>
          setCreateFailure(
            diagnosticMessage(error) ??
              "Не удалось создать чат. Каталог моделей недоступен или пуст. Повторите попытку.",
          ),
        );
      }}
    >
      <Icon name="new" />
      Новый чат
    </button>
  );

  const createFeedback = creating ? (
    <p className="create-chat-feedback" role="status">
      Загружается каталог моделей для нового чата…
    </p>
  ) : createFailure ? (
    <p className="create-chat-feedback" role="alert">
      {createFailure}
    </p>
  ) : null;

  function thread(terminalToggle?: React.ReactNode) {
    return (
      <>
        <header className="thread-header">
          <button
            type="button"
            className="icon-button"
            ref={toggle}
            aria-label="Список чатов"
            title="Список чатов"
            aria-controls="sidebar"
            aria-expanded={sidebarVisible}
            onClick={() => (narrow ? setDrawer(true) : setWideSidebar(!wideSidebar))}
          >
            <Icon name="panel" />
          </button>
          <h1
            id="title"
            className="clip"
            title={active?.title}
            tabIndex={active ? 0 : undefined}
            onDoubleClick={() => active && startRename(active)}
            onKeyDown={(event) => {
              if (active && (event.key === "F2" || event.key === "Enter")) startRename(active);
            }}
          >
            {active?.title ?? (opening ? "Новый чат" : "Server Debugger")}
          </h1>
          {active && <SelfCheck key={viewId} chatId={active.id} />}
          {active && <Servers key={active.id} chatId={active.id} />}
          {terminalToggle}
        </header>
        {!sidebarVisible && createFeedback}
        <div id="thread" ref={reading.thread}>
          <div id="messages" data-chat-id={active?.id} className="thread-width">
            {!sidebarVisible && !active && !opening && newChat}
            {status && <p role="status">{status}</p>}
            {failed && (
              <button type="button" onClick={retry}>
                Повторить чтение
              </button>
            )}
            {opening && !active && !failed && <p role="status">Открывается новый чат…</p>}
            {error && <p role="alert">{error}</p>}
            {active && <Chat key={active.id} chatId={active.id} />}
          </div>
        </div>
        <footer className="thread-footer thread-width">
          {active && reading.newText && (
            <button type="button" className="jump-chat" onClick={reading.jump}>
              ↓ Новые сообщения
            </button>
          )}
          <Composer key={active?.id} chatId={active?.id ?? ""} />
        </footer>
      </>
    );
  }

  return (
    <div className="workbench">
      {drawerOpen && (
        <button
          className="sidebar-backdrop"
          type="button"
          tabIndex={-1}
          aria-hidden="true"
          aria-label="Закрыть список чатов"
          onClick={dismissDrawer}
        />
      )}
      <aside id="sidebar" ref={sidebar} hidden={!sidebarVisible} aria-label="Список чатов">
        <div className="brand">
          <Icon name="logo" />
          <span>Server Debugger</span>
          {narrow && (
            <button
              type="button"
              className="icon-button drawer-close"
              ref={drawerClose}
              aria-label="Закрыть список чатов"
              onClick={dismissDrawer}
            >
              <Icon name="close" />
            </button>
          )}
        </div>
        {sidebarVisible && newChat}
        {sidebarVisible && createFeedback}
        <button
          type="button"
          className="sidebar-item"
          aria-label="Поиск"
          ref={search}
          aria-keyshortcuts="Control+K Meta+K"
          onClick={openSearch}
        >
          <Icon name="search" />
          Поиск
          <kbd aria-hidden="true">Ctrl K</kbd>
        </button>
        <nav id="chats" aria-label="Чаты">
          {chats.length > 0 && <p className="chat-section">Диагностика</p>}
          {chats.map((chat) => (
            <div key={chat.id} className="chat-row" data-chat-id={chat.id}>
              {chatButton(chat)}
              <button
                type="button"
                className="icon-button close-chat"
                disabled={!ready || changing}
                aria-label="Закрыть чат"
                title="Закрыть чат"
                onFocus={(event) => {
                  focusedChat.current = event.currentTarget;
                }}
                onClick={() => {
                  closeChat(chat.id).catch(() => setError("Не удалось закрыть чат."));
                }}
              >
                <Icon name="close" />
              </button>
            </div>
          ))}
        </nav>
      </aside>

      <main id="diagnostics" inert={drawerOpen}>
        {address && terminalView ? (
          <Terminal key={viewId} chat={address} view={terminalView} remember={rememberTerminal}>
            {thread}
          </Terminal>
        ) : (
          thread()
        )}
      </main>

      {rename && chats.some((chat) => chat.id === rename.id) && (
        <Dialog title="Переименовать чат" onClose={() => setRename(undefined)}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!rename.title.trim()) return;
              ide.renameChat(rename.id, rename.title.trim()).then(
                () => setRename(undefined),
                () => setRenameError(true),
              );
            }}
          >
            <input
              type="text"
              data-dialog-autofocus
              aria-label="Название чата"
              maxLength={120}
              required
              value={rename.title}
              onFocus={(event) => event.currentTarget.select()}
              onChange={(event) => setRename({ ...rename, title: event.currentTarget.value })}
            />
            {renameError && <p role="alert">Не удалось переименовать чат.</p>}
            <button type="submit" disabled={!rename.title.trim()}>
              Сохранить
            </button>
          </form>
        </Dialog>
      )}

      {searchOpen && (
        <Dialog
          title="Поиск по чатам"
          onClose={() => setSearchOpen(false)}
          fallbackFocus={sidebarFocusTarget}
        >
          <input
            type="search"
            ref={queryField}
            data-dialog-autofocus
            aria-label="Название чата"
            placeholder="Название чата"
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
          <div className="search-results">
            {found.length ? found.map(chatButton) : <p role="status">Нет совпадений</p>}
          </div>
        </Dialog>
      )}
      {request && warned === request.id && (
        <Dialog
          title={
            request.chatId === null
              ? "Закрыть приложение?"
              : "Закрыть чат «" + chats.find((chat) => chat.id === request.chatId)?.title + "»?"
          }
          onClose={() => decideClose(false)}
        >
          {request.agents > 0 && (
            <p>
              Активные агенты будут остановлены ({request.agents}). Уже отправленные SSH-команды
              могут продолжить работу.
            </p>
          )}
          {request.messages > 0 && <p>Будут удалены сообщения из очереди ({request.messages}).</p>}
          {notes > 0 && <p>Будут потеряны черновики ({notes}).</p>}
          <button type="button" data-dialog-autofocus onClick={() => decideClose(false)}>
            Отмена
          </button>
          <button type="button" onClick={() => decideClose(true)}>
            {request.chatId === null ? "Закрыть приложение" : "Закрыть чат"}
          </button>
        </Dialog>
      )}
    </div>
  );
}
