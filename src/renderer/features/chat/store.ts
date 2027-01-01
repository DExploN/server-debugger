import type { QueueCommand } from "../../../contracts/queue";
import { createContext, useContext, useSyncExternalStore } from "react";
import type { Ide, SelectedModel, SessionView } from "../../../contracts/session";
import { diagnosticMessage, ide } from "../../platform/ide";

export interface ChatProps {
  chatId: string;
}

export type QueueAction = Exclude<QueueCommand, { kind: "enqueue" }>;

interface Draft {
  readonly text: string;
  readonly pending?: object | undefined;
  readonly sent?: object | undefined;
  readonly revision?: object;
  readonly recovery?:
    | {
        text: string;
        command?: Extract<QueueCommand, { kind: "enqueue" }>;
        revision?: object | undefined;
      }
    | undefined;
  readonly action?: QueueAction | undefined;
  readonly actionError?: string | undefined;
  readonly edit?: { id: string; text: string } | undefined;
  readonly error?: string | undefined;
}

interface ModelChange {
  readonly pending?: SelectedModel;
  readonly failed?: boolean;
}

interface View {
  readonly session?: SessionView;
  readonly ready: boolean;
  readonly failed: boolean;
  readonly drafts: ReadonlyMap<string, Draft>;
  readonly modelChanges: ReadonlyMap<string, ModelChange>;
}

const emptyDraft: Draft = { text: "" };
const initial: View = {
  ready: false,
  failed: false,
  drafts: new Map(),
  modelChanges: new Map(),
};

export function createChatStore(api: Ide = ide) {
  let view = initial;
  let latest: SessionView | undefined;
  let retry: (() => Promise<void>) | undefined;
  let release: (() => void) | undefined;
  const listeners = new Set<() => void>();

  function publish(next: View) {
    view = next;
    for (const listener of listeners) listener();
  }

  function start() {
    let active = true;
    let reading: Promise<void> | undefined;
    let dirty = false;
    let retried = false;

    async function read() {
      await Promise.resolve();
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
            const modelChanges = new Map<string, ModelChange>();
            if (previous?.sessionId === next.sessionId) {
              for (const { id, queue } of next.chats) {
                const draft = view.drafts.get(id);
                if (draft)
                  drafts.set(
                    id,
                    draft.edit && draft.edit.id !== queue?.editing
                      ? { ...draft, edit: undefined }
                      : draft,
                  );
                const change = view.modelChanges.get(id);
                if (change) modelChanges.set(id, change);
              }
            }
            publish({ session: next, drafts, modelChanges, ready: true, failed: false });
          } else {
            publish({ ...view, session: latest, ready: true, failed: false });
          }
        } catch {
          if (!active || dirty) continue;
          if (retried)
            publish({
              drafts: view.drafts,
              modelChanges: view.modelChanges,
              ready: false,
              failed: true,
            });
          else {
            retried = true;
            dirty = true;
          }
        }
      } while (active && dirty);
      reading = undefined;
    }

    function refresh() {
      dirty = true;
      retried = false;
      if (view.ready || view.failed) publish({ ...view, ready: false, failed: false });
      reading ??= read();
      return reading;
    }

    function invalidate() {
      refresh().catch(() => {
        if (active)
          publish({
            drafts: view.drafts,
            modelChanges: view.modelChanges,
            ready: false,
            failed: true,
          });
      });
    }

    retry = refresh;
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

  function saveModelChange(chatId: string, change?: ModelChange) {
    const modelChanges = new Map(view.modelChanges);
    if (change) modelChanges.set(chatId, change);
    else modelChanges.delete(chatId);
    publish({ ...view, modelChanges });
  }

  async function queueCommand(chatId: string, command: QueueCommand) {
    const sessionId = latest?.sessionId;
    if (!latest?.chats.find((chat) => chat.id === chatId)?.queue)
      throw new Error("Queue unavailable");
    try {
      return await api.queueCommand(chatId, command);
    } finally {
      if (latest?.sessionId === sessionId) await retry?.();
    }
  }

  return {
    getSnapshot: () => view,
    retry(this: void) {
      retry?.().catch(() => {});
    },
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
      save(chatId, { ...current, text, revision: {} });
    },
    setEdit(chatId: string, id: string, text: string) {
      save(chatId, { ...(view.drafts.get(chatId) ?? emptyDraft), edit: { id, text } });
    },
    resolveDraft(chatId: string, restore: boolean) {
      const draft = view.drafts.get(chatId);
      if (!draft?.recovery || draft.pending) return;
      if (restore && draft.text) return;
      save(chatId, {
        ...draft,
        text: restore ? draft.recovery.text : draft.text,
        recovery: undefined,
        error: undefined,
      });
    },
    async setModel(chatId: string, model: SelectedModel) {
      const running = view.modelChanges.get(chatId)?.pending;
      saveModelChange(chatId, { pending: model });
      if (running) return;
      let next: SelectedModel | undefined = model;
      while (next) {
        let failed = false;
        try {
          await api.setModel(chatId, next.id, next.effort);
        } catch {
          failed = true;
        }
        if (view.modelChanges.get(chatId)?.pending === next) await retry?.();
        const pending = view.modelChanges.get(chatId)?.pending;
        if (pending === next) {
          saveModelChange(chatId, failed ? { failed } : undefined);
          return;
        }
        next = pending;
      }
    },
    queueCommand,
    async actOnQueue(chatId: string, command: QueueAction) {
      const draft = view.drafts.get(chatId) ?? emptyDraft;
      if (draft.action || !view.ready) return;
      save(chatId, { ...draft, action: command, actionError: undefined });
      let actionError: string | undefined;
      try {
        const reply = await queueCommand(chatId, command);
        if ("error" in reply) actionError = reply.error;
      } catch {
        actionError = "Не удалось подтвердить действие. Проверьте состояние очереди.";
      }
      const current = view.drafts.get(chatId);
      if (current?.action === command) save(chatId, { ...current, action: undefined, actionError });
    },
    async send(chatId: string, retryOriginal = false) {
      const chat = view.session?.chats.find(({ id }) => id === chatId);
      const draft = view.drafts.get(chatId);
      const original = draft?.recovery?.command;
      if (
        !view.ready ||
        view.modelChanges.get(chatId)?.pending ||
        !chat?.serverIds.length ||
        !draft ||
        (retryOriginal ? !original : draft.recovery || !draft.text.trim()) ||
        chat.queue?.closing ||
        (chat.queue && !chat.queue.ready) ||
        draft.pending ||
        (chat.agent?.check && chat.agent.check.status !== "ready") ||
        chat.agent?.availability === "unavailable" ||
        (chat.agent?.turns.length && chat.agent.availability !== "connected") ||
        (!chat.queue && chat.agent?.turns.some(({ status }) => status === "inProgress"))
      )
        return;
      const command =
        original ??
        (chat.queue && {
          kind: "enqueue" as const,
          requestId: chat.queue.requestId,
          text: draft.text,
        });
      const pending = { ...draft, pending: {}, error: undefined };
      save(chatId, pending);
      let error: string | undefined;
      let uncertain: typeof command;
      try {
        if (command) {
          const reply = await queueCommand(chatId, command);
          if ("error" in reply) error = reply.error;
        } else {
          await api.sendMessage(chatId, draft.text);
        }
      } catch (cause) {
        uncertain = command;
        error = command
          ? "Постановка не подтверждена. Проверьте очередь и историю перед повтором."
          : (diagnosticMessage(cause) ??
            "Не удалось отправить сообщение. Проверьте запуск Codex и вход в ChatGPT, затем повторите отправку.");
      }
      const current = view.drafts.get(chatId);
      if (current?.pending !== pending.pending) return;
      const sent = command?.text ?? draft.text;
      const revision = original ? draft.recovery?.revision : draft.revision;
      const unchanged = current.revision === revision;
      const text = !error && unchanged ? "" : current.text;
      const recovery = uncertain
        ? { text: sent, command: uncertain, revision }
        : error && text !== sent
          ? { text: sent }
          : undefined;
      save(chatId, {
        ...current,
        text,
        pending: undefined,
        error,
        recovery,
        sent: error ? current.sent : pending.pending,
      });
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
  const { session, drafts, modelChanges, ready } = useSession();
  const chat = session?.chats.find(({ id }) => id === chatId);
  const servers = session?.targetImport?.servers ?? [];
  return {
    chat,
    draft: drafts.get(chatId) ?? emptyDraft,
    modelChange: modelChanges.get(chatId),
    ready,
    servers,
    targetImport: session?.targetImport,
    revision: session?.revision,
    turn:
      chat?.agent?.availability === "connected"
        ? chat.agent.turns.find(({ status }) => status === "inProgress")
        : undefined,
  };
}
