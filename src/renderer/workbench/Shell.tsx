import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SessionView } from "../../contracts/session";
import { Dialog } from "../ui/Dialog";
import { Icon } from "../ui/Icon";

interface ShellProps {
  session: SessionView | undefined;
  status?: string | undefined;
}

const narrowViewport = "(max-width: 800px)";

export function Shell({ session, status }: ShellProps) {
  const [narrow, setNarrow] = useState(() => window.matchMedia(narrowViewport).matches);
  const [wideSidebar, setWideSidebar] = useState(true);
  const [drawer, setDrawer] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string>();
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
  const active = chats.find(({ id }) => id === selectedId) ?? chats[0];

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
    setSelectedId(id);
    setSearchOpen(false);
    if (drawerOpen) dismissDrawer();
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
        onClick={() => selectChat(chat.id)}
        onFocus={(event) => {
          focusedChat.current = event.currentTarget;
        }}
      >
        <Icon name="chat" />
        <span className="clip">{chat.title}</span>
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
        <button type="button" className="new-chat" disabled>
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
        <button type="button" className="sidebar-item plugins" disabled>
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
          <h1 id="title" className="clip" title={active?.title}>
            {active?.title ?? "Server Debugger"}
          </h1>
          <button type="button" className="journal" disabled>
            <Icon name="history" />
            Консоль
          </button>
        </header>
        <div id="thread">
          <div id="messages" className="thread-width">
            {status && <p role="status">{status}</p>}
          </div>
        </div>
        <footer className="thread-footer thread-width">
          <div className="composer">
            <textarea
              id="draft"
              rows={1}
              aria-label="Сообщение"
              placeholder="Напишите сообщение…"
              disabled
            />
            <div className="compose-actions">
              <button type="button" className="results" title="Результаты чата" disabled>
                @result
              </button>
              <button
                type="button"
                className="send"
                aria-label="Отправить"
                title="Отправить (Enter)"
                disabled
              >
                <Icon name="up" />
              </button>
            </div>
          </div>
        </footer>
      </main>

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
