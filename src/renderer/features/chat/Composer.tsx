import { useState } from "react";
import { maxMessageLength } from "../../../contracts/agent";
import { ide } from "../../platform/ide";
import { Icon } from "../../ui/Icon";
import { useChat, useChatStore, type ChatProps } from "./store";

export function Composer({ chatId }: ChatProps) {
  const store = useChatStore();
  const { chat, draft, ready, servers, targetImport, turn } = useChat(chatId);
  const [request, setRequest] = useState<"stop" | "resume">();
  const [error, setError] = useState<string>();
  const unavailable = chat?.agent?.availability === "unavailable";
  const reconnect =
    !unavailable &&
    chat?.agent?.availability === "disconnected" &&
    Boolean(chat.agent.turns.length);
  const importing = targetImport !== undefined && targetImport.status !== "ready";
  const blocked =
    !chat ||
    !ready ||
    unavailable ||
    !servers.length ||
    importing ||
    Boolean(draft.pending || turn || reconnect || request);

  function send() {
    if (!draft.text.trim() || blocked) return;
    if (!chat?.serverIds.length) {
      document.getElementById("chat-servers")?.click();
      return;
    }
    store.send(chatId).catch(() => setError("Не удалось отправить сообщение."));
  }

  async function changeTurn(action: "stop" | "resume", turnId?: string) {
    if (request || !ready) return;
    setRequest(action);
    setError(undefined);
    try {
      if (action === "stop" && turnId) await ide.interrupt(chatId, turnId);
      if (action === "resume") await ide.resume(chatId);
    } finally {
      setRequest(undefined);
    }
  }

  return (
    <>
      {chat && !ready && <p role="status">Обновляется сессия. Отправка пока недоступна.</p>}
      {(draft.pending || turn) && <p role="status">Выполняется диагностика…</p>}
      {turn && (
        <button
          type="button"
          disabled={!ready || !!request}
          onClick={() => {
            changeTurn("stop", turn.id).catch(() => setError("Не удалось остановить ход."));
          }}
        >
          Остановить
        </button>
      )}
      {reconnect && (
        <button
          type="button"
          disabled={!ready || !!request}
          onClick={() => {
            changeTurn("resume").catch(() => setError("Не удалось восстановить диагностику."));
          }}
        >
          Восстановить диагностику
        </button>
      )}
      {chat?.agent?.availability === "reset" && (
        <p role="status">
          Серверы изменились. Следующее сообщение начнёт новый контекст диагностики.
        </p>
      )}
      {chat && unavailable && <p role="status">Диагностика недоступна. Откройте новый чат.</p>}
      {chat && !importing && !servers.length && (
        <p role="status">В реестре нет серверов для диагностики.</p>
      )}
      {chat &&
        ready &&
        !importing &&
        servers.length > 0 &&
        !chat.serverIds.length &&
        !unavailable && (
          <button type="button" onClick={() => document.getElementById("chat-servers")?.click()}>
            Выбрать серверы
          </button>
        )}
      {(error || draft.error) && <p role="alert">{error ?? draft.error}</p>}
      <form
        className="composer"
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        <label htmlFor="draft">Сообщение</label>
        <textarea
          id="draft"
          rows={1}
          placeholder="Напишите сообщение…"
          maxLength={maxMessageLength}
          value={draft.text}
          disabled={!chat}
          readOnly={draft.pending}
          onChange={(event) => store.setDraft(chatId, event.currentTarget.value)}
          onKeyDown={(event) => {
            if (
              event.key !== "Enter" ||
              event.shiftKey ||
              event.nativeEvent.isComposing ||
              event.nativeEvent.keyCode === 229
            )
              return;
            event.preventDefault();
            if (!event.repeat) send();
          }}
        />
        <div className="compose-actions">
          <button
            type="submit"
            className="send"
            aria-label="Отправить"
            title="Отправить (Enter)"
            disabled={blocked || !draft.text.trim()}
          >
            <Icon name="up" />
          </button>
        </div>
      </form>
    </>
  );
}
