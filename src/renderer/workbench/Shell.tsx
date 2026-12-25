import type { Draft } from "../../contracts/development";
import { Console } from "../features/console/public";
import { Catalog, Studio } from "../features/plugins/public";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SessionView, TargetRegistryReason } from "../../contracts/session";
import {
  Chat,
  ChatStoreContext,
  Composer,
  Servers,
  createChatStore,
  useChatStore,
  useSession,
} from "../features/chat/public";
import { ide } from "../platform/ide";
import { Dialog } from "../ui/Dialog";
import { Icon } from "../ui/Icon";

const registryMessages: Record<TargetRegistryReason, string> = {
  "missing-profile-files": "В профиле SSH отсутствуют необходимые файлы.",
  "invalid-profile": "Не удалось загрузить профиль SSH. Проверьте настройки и права доступа.",
  "empty-list": "В профиле SSH нет серверов.",
};

const narrowViewport = "(max-width: 800px)";

export function Shell() {
  const [store] = useState(() => createChatStore());
  return (
    <ChatStoreContext.Provider value={store}>
      <Workbench />
    </ChatStoreContext.Provider>
  );
}

function Workbench() {
  const { session, ready, failed } = useSession();
  const { retry } = useChatStore();
  const status = failed
    ? "Не удалось прочитать сессию."
    : session?.targetImport?.status === "unavailable"
      ? "Не удалось прочитать конфигурацию SSH. Диагностика приостановлена."
      : session?.targetImport?.status === "loading"
        ? "Загружается конфигурация SSH."
        : session?.targetRegistryReason && registryMessages[session.targetRegistryReason];
  const [changing, setChanging] = useState(false);
  const [error, setError] = useState<string>();
  const [narrow, setNarrow] = useState(() => window.matchMedia(narrowViewport).matches);
  const [wideSidebar, setWideSidebar] = useState(true);
  const [drawer, setDrawer] = useState(false);
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [pluginView, setPluginView] = useState<"catalog" | Draft>();
  const title = useRef<HTMLHeadingElement>(null);
  const leaveStudio = useRef<(leave: () => void) => void>(null);
  const [selectedId, setSelectedId] = useState<string>();
  const [opening, setOpening] = useState<{ id?: string }>();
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
  const chats = session?.chats ?? [];
  const active = opening
    ? chats.find(({ id }) => id === opening.id)
    : (chats.find(({ id }) => id === selectedId) ?? chats[0]);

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

  useLayoutEffect(() => {
    if (pluginView) title.current?.focus();
  }, [pluginView]);

  function navigate(leave: () => void) {
    if (leaveStudio.current) {
      setSearchOpen(false);
      if (drawerOpen) dismissDrawer();
      leaveStudio.current(leave);
    } else {
      leave();
    }
  }

  function openCatalog() {
    selectionRevision.current += 1;
    setPluginView("catalog");
    if (drawerOpen) setDrawer(false);
  }

  async function developPrompt(id: string) {
    const revision = selectionRevision.current;
    try {
      const draft = await ide.developPrompt(id);
      if (revision === selectionRevision.current) setPluginView(draft);
    } catch {
      if (revision === selectionRevision.current)
        setError("Не удалось открыть черновик из согласования.");
      throw new Error("DENIED");
    }
  }

  function selectChat(id: string) {
    selectionRevision.current += 1;
    setOpening(undefined);
    setSelectedId(id);
    setPluginView(undefined);
    setSearchOpen(false);
    if (drawerOpen) dismissDrawer();
  }

  async function changeChat(action: "open" | "close", chatId?: string) {
    if (!ready || changing) return;
    setChanging(true);
    setError(undefined);
    try {
      if (action === "open") {
        const revision = ++selectionRevision.current;
        setOpening({});
        setPluginView(undefined);
        if (drawerOpen) dismissDrawer();
        try {
          const id = await ide.openChat("Новый чат");
          if (revision === selectionRevision.current) setOpening({ id });
        } catch (error) {
          if (revision === selectionRevision.current) setOpening(undefined);
          throw error;
        }
      } else if (chatId) await ide.closeChat(chatId);
    } finally {
      setChanging(false);
    }
  }

  function chatButton(chat: SessionView["chats"][number]) {
    const current = chat.id === active?.id;
    return (
      <button
        key={chat.id}
        type="button"
        className={current ? "sidebar-item active" : "sidebar-item"}
        aria-current={current ? "true" : undefined}
        title={chat.title}
        onClick={() => navigate(() => selectChat(chat.id))}
        onFocus={(event) => {
          focusedChat.current = event.currentTarget;
        }}
      >
        <Icon name="chat" />
        <span className="clip">{chat.title}</span>
        {((ready && (chat.containerRequests.length > 0 || Boolean(chat.prompts?.length))) ||
          (chat.agent?.availability === "connected" &&
            chat.agent.turns.some(({ status }) => status === "inProgress"))) && (
          <span className="chat-waiting" role="img" aria-label="Ожидание">
            ●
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

  const navigation = selectionRevision.current;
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
        <button
          type="button"
          className="new-chat"
          disabled={!ready || changing}
          onClick={() =>
            navigate(() => {
              changeChat("open").catch(() => setError("Не удалось создать чат."));
            })
          }
        >
          <Icon name="new" />
          Новый чат
        </button>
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
          {chats.map(chatButton)}
        </nav>
        <button
          type="button"
          className="sidebar-item plugins"
          disabled={!ready}
          onClick={() => navigate(openCatalog)}
        >
          <Icon name="puzzle" />
          Плагины
        </button>
      </aside>

      <main id="diagnostics" inert={drawerOpen}>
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
            ref={title}
            tabIndex={-1}
            title={pluginView ? undefined : active?.title}
          >
            {pluginView === "catalog"
              ? "Серверные утилиты"
              : pluginView
                ? "Студия разработки"
                : (active?.title ?? (opening ? "Новый чат" : "Server Debugger"))}
          </h1>
          {!pluginView && active && <Servers key={active.id} chatId={active.id} />}
          {!pluginView && active && (
            <button
              type="button"
              className="icon-button"
              disabled={!ready || changing}
              aria-label="Закрыть чат"
              title="Закрыть чат"
              onClick={() => {
                changeChat("close", active.id).catch(() => setError("Не удалось закрыть чат."));
              }}
            >
              <Icon name="close" />
            </button>
          )}
          <button
            type="button"
            className="journal"
            hidden={Boolean(pluginView)}
            disabled={!ready}
            onClick={() => setConsoleOpen(true)}
          >
            <Icon name="history" />
            Консоль
          </button>
        </header>
        {pluginView === "catalog" && (
          <>
            <button
              type="button"
              onClick={() => {
                selectionRevision.current += 1;
                setPluginView(undefined);
                title.current?.focus();
              }}
            >
              К чату
            </button>
            <Catalog
              onOpen={(draft) => {
                if (navigation === selectionRevision.current) setPluginView(draft);
              }}
            />
          </>
        )}
        {pluginView && pluginView !== "catalog" && (
          <Studio
            key={pluginView.id}
            ref={leaveStudio}
            initial={pluginView}
            onCatalog={() => {
              if (navigation === selectionRevision.current) openCatalog();
            }}
            onChat={() => {
              if (navigation !== selectionRevision.current) return;
              selectionRevision.current += 1;
              setPluginView(undefined);
              title.current?.focus();
            }}
          />
        )}
        <div id="thread" hidden={Boolean(pluginView)}>
          <div id="messages" data-chat-id={active?.id} className="thread-width">
            {status && <p role="status">{status}</p>}
            {failed && (
              <button type="button" onClick={retry}>
                Повторить чтение
              </button>
            )}
            {opening && !active && !failed && <p role="status">Открывается новый чат…</p>}
            {error && <p role="alert">{error}</p>}
            {active && <Chat key={active.id} chatId={active.id} onDevelop={developPrompt} />}
          </div>
        </div>
        <footer className="thread-footer thread-width" hidden={Boolean(pluginView)}>
          <Composer key={active?.id} chatId={active?.id ?? ""} />
        </footer>
      </main>

      {consoleOpen && (
        <Console {...(active && { chatId: active.id })} onClose={() => setConsoleOpen(false)} />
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
    </div>
  );
}
