import { useEffect, useState } from "react";
import { maxMessageLength } from "../../../contracts/agent";
import type { ResultSummary } from "../../../contracts/results";
import { ide } from "../../platform/ide";
import { Icon } from "../../ui/Icon";
import { Picker } from "../results/public";
import { useChat, useChatStore, type ChatProps } from "./store";

export function Composer({ chatId }: ChatProps) {
  const store = useChatStore();
  const { chat, draft, ready, servers, shareStatus, turn } = useChat(chatId);
  const [request, setRequest] = useState<"stop" | "resume">();
  const [error, setError] = useState<string>();
  const [showResults, setShowResults] = useState(false);
  const [results, setResults] = useState<ResultSummary[] | null>();
  const [resultId, setResultId] = useState<string>();

  useEffect(() => {
    if (!showResults || !ready) return;
    let current = true;
    void ide.listResults(chatId).then(
      (items) => {
        if (current) setResults(items);
      },
      () => {
        if (current) setResults(null);
      },
    );
    return () => {
      current = false;
    };
  }, [chatId, chat?.prompts, ready, showResults]);

  const unavailable = chat?.agent?.availability === "unavailable";
  const reconnect =
    !unavailable &&
    chat?.agent?.availability === "disconnected" &&
    Boolean(chat.agent.turns.length);
  const blocked =
    !chat ||
    !ready ||
    unavailable ||
    !servers.length ||
    Boolean(draft.pending || turn || reconnect || request || shareStatus === "pending");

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
      {chat && !servers.length && <p role="status">В реестре нет серверов для диагностики.</p>}
      {chat && ready && servers.length > 0 && !chat.serverIds.length && !unavailable && (
        <button type="button" onClick={() => document.getElementById("chat-servers")?.click()}>
          Выбрать серверы
        </button>
      )}
      {(error || draft.error) && <p role="alert">{error ?? draft.error}</p>}
      {shareStatus === "pending" && <p role="status">Отправляется выборка…</p>}
      {shareStatus === "sent" && <p role="status">Выборка отправлена.</p>}
      {shareStatus === "unknown" && (
        <p role="alert">Отправка не подтверждена. Проверьте историю исходного чата.</p>
      )}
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
            type="button"
            className="results"
            title="Результаты чата"
            disabled={!chat || !ready}
            aria-expanded={showResults}
            onClick={() => {
              setShowResults(!showResults);
              setResults(undefined);
              setResultId(undefined);
            }}
          >
            @result
          </button>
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
      {showResults && (
        <section aria-label="Результаты чата" className="result-list">
          {results === null ? (
            <p role="alert">Список результатов недоступен.</p>
          ) : !results ? (
            <p role="status">Загрузка результатов…</p>
          ) : !results.length ? (
            <p>Выполните SQL-запрос, чтобы сохранить результат в этом чате.</p>
          ) : (
            results.map(({ id, serverId, mode, sql }) => (
              <button
                type="button"
                key={id}
                aria-pressed={resultId === id}
                onClick={() => setResultId(id)}
              >
                {serverId} ·{" "}
                {mode === "agent"
                  ? "Передано агенту"
                  : mode === "private"
                    ? "Только вам"
                    : "Сохранено"}
                <br />
                {sql || "Текст SQL скрыт"}
              </button>
            ))
          )}
          {results?.some(({ id }) => id === resultId) && resultId && (
            <Picker
              key={resultId}
              chatId={chatId}
              id={resultId}
              disabled={blocked || !chat?.serverIds.length}
              shareCells={(previewId, note) => store.shareCells(chatId, previewId, note)}
            />
          )}
        </section>
      )}
    </>
  );
}
