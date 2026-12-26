import { useId, useRef, useState } from "react";
import { maxMessageLength } from "../../../contracts/agent";
import { ide } from "../../platform/ide";
import { Icon } from "../../ui/Icon";
import { useChat, useChatStore, type ChatProps } from "./store";
import { ModelCatalog } from "./Models";

export function Composer({ chatId }: ChatProps) {
  const store = useChatStore();
  const { chat, draft, ready, servers, targetImport, turn } = useChat(chatId);
  const [request, setRequest] = useState<"stop" | "resume">();
  const [error, setError] = useState<string>();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [changingModel, setChangingModel] = useState(false);
  const pickerId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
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
    Boolean(draft.pending || turn || reconnect || request || changingModel);

  function closePicker() {
    setPickerOpen(false);
    trigger.current?.focus();
  }

  async function chooseModel(id: string) {
    closePicker();
    setError(undefined);
    if (id === chat?.model?.id) return;
    setChangingModel(true);
    try {
      await ide.setModel(chatId, id);
    } finally {
      setChangingModel(false);
    }
  }

  function send() {
    if (!draft.text.trim() || blocked) return;
    if (!chat?.serverIds.length) {
      document.getElementById("chat-servers")?.click();
      return;
    }
    setError(undefined);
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
        <textarea
          id="draft"
          aria-label="Сообщение"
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
          {chat?.model && (
            <div
              className="model-picker"
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setPickerOpen(false);
              }}
              onKeyDown={(event) => {
                if (pickerOpen && event.key === "Escape") {
                  event.stopPropagation();
                  closePicker();
                }
              }}
            >
              <button
                type="button"
                className="model-trigger"
                ref={trigger}
                aria-label={`Модель чата: ${chat.model.displayName}`}
                aria-expanded={pickerOpen}
                aria-controls={pickerOpen ? pickerId : undefined}
                aria-disabled={changingModel}
                onClick={() => {
                  if (!changingModel) setPickerOpen(!pickerOpen);
                }}
              >
                {chat.model.displayName}
                <Icon name="chevron" />
              </button>
              {pickerOpen && (
                <div
                  id={pickerId}
                  className="model-menu"
                  role="group"
                  aria-label="Модель со следующего хода"
                >
                  <p>Модель со следующего хода</p>
                  <ModelCatalog onRetry={() => trigger.current?.focus()}>
                    {(models) =>
                      models.map(({ id, displayName }) => (
                        <button
                          type="button"
                          key={id}
                          aria-pressed={chat.model?.id === id}
                          onClick={() => {
                            chooseModel(id).catch(() => setError("Не удалось изменить модель."));
                          }}
                        >
                          {displayName}
                        </button>
                      ))
                    }
                  </ModelCatalog>
                </div>
              )}
            </div>
          )}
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
