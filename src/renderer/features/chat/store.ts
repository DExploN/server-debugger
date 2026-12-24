import { createContext, useContext, useSyncExternalStore } from "react";
import type { Ide, SessionView } from "../../../contracts/session";
import { ide } from "../../platform/ide";

export interface ChatProps {
  chatId: string;
}

interface Draft {
  readonly text: string;
  readonly pending?: boolean;
  readonly error?: string;
}

interface SqlDraft {
  readonly sql: string;
  readonly connectionId: string;
  readonly open: boolean;
}

type ShareStatus = "pending" | "sent" | "unknown";

const emptySqlDraft: SqlDraft = { sql: "", connectionId: "", open: false };

interface View {
  readonly session?: SessionView;
  readonly ready: boolean;
  readonly failed: boolean;
  readonly drafts: ReadonlyMap<string, Draft>;
  readonly sqlDrafts: ReadonlyMap<string, SqlDraft>;
  readonly shares: ReadonlyMap<string, ShareStatus>;
}

const emptyDraft: Draft = { text: "" };
const initial: View = {
  ready: false,
  failed: false,
  drafts: new Map(),
  sqlDrafts: new Map(),
  shares: new Map(),
};

export function createChatStore(api: Ide = ide) {
  let view = initial;
  let latest: SessionView | undefined;
  let retry: (() => void) | undefined;
  let release: (() => void) | undefined;
  const listeners = new Set<() => void>();

  function publish(next: View) {
    view = next;
    for (const listener of listeners) listener();
  }

  function start() {
    let active = true;
    let reading = false;
    let dirty = false;
    let retried = false;

    async function refresh() {
      dirty = true;
      retried = false;
      if (view.ready || view.failed) publish({ ...view, ready: false, failed: false });
      if (reading) return;
      reading = true;
      do {
        dirty = false;
        try {
          const next = await api.snapshot();
          if (!active || dirty) continue;
          if (latest?.sessionId === next.sessionId && next.revision < latest.revision) {
            throw new Error("Stale session snapshot");
          }
          if (latest?.sessionId !== next.sessionId || next.revision !== latest.revision) {
            const previous = latest;
            latest = next;
            const drafts = new Map<string, Draft>();
            const sqlDrafts = new Map<string, SqlDraft>();
            const shares = new Map<string, ShareStatus>();
            if (previous?.sessionId === next.sessionId) {
              for (const { id } of next.chats) {
                const draft = view.drafts.get(id);
                if (draft) drafts.set(id, draft);
                const sqlDraft = view.sqlDrafts.get(id);
                if (sqlDraft) sqlDrafts.set(id, sqlDraft);
                const status = view.shares.get(id);
                if (status) shares.set(id, status);
              }
            }
            publish({ session: next, drafts, sqlDrafts, shares, ready: true, failed: false });
          } else {
            publish({ ...view, session: latest, ready: true, failed: false });
          }
        } catch {
          if (!active || dirty) continue;
          if (retried)
            publish({
              drafts: view.drafts,
              sqlDrafts: view.sqlDrafts,
              shares: view.shares,
              ready: false,
              failed: true,
            });
          else {
            retried = true;
            dirty = true;
          }
        }
      } while (active && dirty);
      reading = false;
    }

    function invalidate() {
      refresh().catch(() => {
        if (active)
          publish({
            drafts: view.drafts,
            sqlDrafts: view.sqlDrafts,
            shares: view.shares,
            ready: false,
            failed: true,
          });
      });
    }

    retry = invalidate;
    const unsubscribe = api.onChange(invalidate);
    invalidate();
    return () => {
      active = false;
      unsubscribe();
      retry = undefined;
      latest = undefined;
      view = initial;
    };
  }

  function save(chatId: string, draft: Draft) {
    const drafts = new Map(view.drafts);
    drafts.set(chatId, draft);
    publish({ ...view, drafts });
  }

  return {
    getSnapshot: () => view,
    retry: () => retry?.(),
    subscribe(this: void, listener: () => void) {
      listeners.add(listener);
      release ??= start();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          release?.();
          release = undefined;
        }
      };
    },
    setDraft(chatId: string, text: string) {
      const current = view.drafts.get(chatId) ?? emptyDraft;
      save(chatId, { ...current, text });
    },
    setSqlDraft(chatId: string, change: Partial<SqlDraft>) {
      if (!latest?.chats.some(({ id }) => id === chatId)) return;
      const sqlDrafts = new Map(view.sqlDrafts);
      sqlDrafts.set(chatId, { ...(sqlDrafts.get(chatId) ?? emptySqlDraft), ...change });
      publish({ ...view, sqlDrafts });
    },
    async shareCells(chatId: string, previewId: string, note: string) {
      if (!view.ready || view.shares.get(chatId) === "pending")
        throw new Error("Share unavailable");
      const sessionId = latest?.sessionId;
      const setStatus = (status: ShareStatus) => {
        if (latest?.sessionId !== sessionId || !latest?.chats.some(({ id }) => id === chatId))
          return;
        publish({ ...view, shares: new Map(view.shares).set(chatId, status) });
      };
      setStatus("pending");
      try {
        await api.shareCells(previewId, note);
        setStatus("sent");
      } catch {
        setStatus("unknown");
      }
    },
    async send(chatId: string) {
      const chat = view.session?.chats.find(({ id }) => id === chatId);
      const draft = view.drafts.get(chatId);
      if (
        !view.ready ||
        !chat?.serverIds.length ||
        !draft?.text.trim() ||
        draft.pending ||
        chat.agent?.availability === "unavailable" ||
        (chat.agent?.turns.length && chat.agent.availability !== "connected") ||
        chat.agent?.turns.some(({ status }) => status === "inProgress")
      )
        return;
      const pending = { text: draft.text, pending: true };
      save(chatId, pending);
      let accepted = false;
      try {
        await api.sendMessage(chatId, draft.text);
        accepted = true;
      } catch {
        // Keep the draft when the command is refused.
      } finally {
        const current = view.drafts.get(chatId);
        if (current === pending)
          save(
            chatId,
            accepted
              ? emptyDraft
              : {
                  text: current.text,
                  error:
                    "Не удалось отправить сообщение. Проверьте запуск Codex и вход в ChatGPT, затем повторите отправку.",
                },
          );
      }
    },
  };
}

export const ChatStoreContext = createContext<ReturnType<typeof createChatStore> | null>(null);

export function useChatStore() {
  const store = useContext(ChatStoreContext);
  if (!store) throw new Error("Missing chat store");
  return store;
}

export function useSession() {
  const { subscribe, getSnapshot } = useChatStore();
  return useSyncExternalStore(subscribe, getSnapshot);
}

export function useChat(chatId: string) {
  const { session, drafts, sqlDrafts, shares, ready } = useSession();
  const chat = session?.chats.find(({ id }) => id === chatId);
  const servers = session?.diagnostics?.servers ?? [];
  return {
    chat,
    draft: drafts.get(chatId) ?? emptyDraft,
    sqlDraft: sqlDrafts.get(chatId) ?? emptySqlDraft,
    shareStatus: shares.get(chatId),
    ready,
    servers,
    turn:
      chat?.agent?.availability === "connected"
        ? chat.agent.turns.find(({ status }) => status === "inProgress")
        : undefined,
    actions:
      session?.diagnostics?.actions.filter(
        (action) => action.chatId === chatId && chat?.serverIds.includes(action.serverId),
      ) ?? [],
  };
}
