import { useId, useRef, useState } from "react";
import { maxMessageLength } from "../../../contracts/agent";
import type { ModelView } from "../../../contracts/session";
import { diagnosticMessage, ide } from "../../platform/ide";
import { Icon } from "../../ui/Icon";
import { useChat, useChatStore, type ChatProps } from "./store";
import { ModelCatalog } from "./Models";

export function Composer({ chatId }: ChatProps) {
  const store = useChatStore();
  const { chat, draft, modelChange, ready, servers, targetImport, turn } = useChat(chatId);
  const [request, setRequest] = useState<"stop" | "resume">();
  const [error, setError] = useState<string>();
  const [pickerOpen, setPickerOpen] = useState(false);
  const model = modelChange?.pending ?? chat?.model;
  const pickerId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const check = chat?.agent?.check;
  const unavailable = chat?.agent?.availability === "unavailable";
  const reconnect =
    !unavailable &&
    chat?.agent?.availability === "disconnected" &&
    Boolean(chat.agent.turns.length);
  const importing = targetImport !== undefined && targetImport.status !== "ready";
  const blocked =
    !chat ||
    !ready ||
    (check !== undefined && check.status !== "ready") ||
    unavailable ||
    !servers.length ||
    importing ||
    Boolean(draft.pending || turn || reconnect || request || modelChange?.pending);

  function closePicker() {
    setPickerOpen(false);
    trigger.current?.focus();
  }

  function chooseModel(choice: ModelView, effort: string) {
    if (choice.id === model?.id && effort === model.effort) return;
    store
      .setModel(chatId, { ...choice, effort })
      .catch(() => setError("Не удалось изменить модель и effort."));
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
      {check && (
        <div>
          <p role={check.status === "failed" ? "alert" : "status"}>
            {check.status === "ready"
              ? "Проверка пройдена"
              : check.status === "pending"
                ? "Проверка ограничений…"
                : (diagnosticMessage(check.refusal) ??
                  "Не удалось подтвердить ограничения команд. Отправка заблокирована.")}
          </p>
          <details>
            <summary>Самодиагностика</summary>
            Codex {check.version} · {check.workspace} · diagnostic
            <p>
              Вход ChatGPT —{" "}
              {check.status === "ready" || check.refusal?.code === "CHECK_INCOMPLETE"
                ? "подтверждён"
                : "не подтверждён"}
              .
            </p>
            <p>
              Команды и потомки, клиенты SSH, сеть, сокеты агента и ControlMaster, запись —{" "}
              {check.status === "ready"
                ? "ограничения подтверждены"
                : "ограничения не подтверждены"}
              .
            </p>
          </details>
          <button
            type="button"
            disabled={!ready || !!turn || !!draft.pending || check.status === "pending"}
            onClick={() => {
              if (ide.checkChat)
                ide.checkChat(chatId).catch(() => setError("Не удалось запустить проверку."));
            }}
          >
            Повторить проверку
          </button>
        </div>
      )}
      {chat && !check && unavailable && (
        <p role="status">Диагностика недоступна. Откройте новый чат.</p>
      )}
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
      {modelChange?.failed && <p role="alert">Не удалось изменить модель и effort.</p>}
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
          {model && (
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
                aria-label={`Модель чата: ${model.displayName}, ${model.effort}`}
                aria-expanded={pickerOpen}
                aria-controls={pickerOpen ? pickerId : undefined}
                onClick={() => setPickerOpen(!pickerOpen)}
              >
                {model.displayName} <span>{model.effort}</span>
              </button>
              {pickerOpen && (
                <div
                  id={pickerId}
                  className="model-menu"
                  role="group"
                  aria-label="Модель и effort для следующих ходов"
                >
                  <div className="effort-controls">
                    <output aria-live="off">{model.effort}</output>
                    <ModelCatalog onRetry={() => trigger.current?.focus()}>
                      {(models) => {
                        if (!models.length) return null;
                        const listed = models.find(({ id }) => id === model.id);
                        const index = listed?.levels.indexOf(model.effort) ?? -1;
                        return (
                          <>
                            <select
                              aria-label="Модель"
                              value={model.id}
                              onChange={(event) => {
                                const choice = models.find(
                                  ({ id }) => id === event.currentTarget.value,
                                );
                                if (choice)
                                  chooseModel(
                                    choice,
                                    choice.levels.includes(model.effort)
                                      ? model.effort
                                      : choice.recommended,
                                  );
                              }}
                            >
                              {!listed && (
                                <option value={model.id} disabled>
                                  {model.displayName}
                                </option>
                              )}
                              {models.map(({ id, displayName }) => (
                                <option key={id} value={id}>
                                  {displayName}
                                </option>
                              ))}
                            </select>
                            {!listed && <p>Этой модели больше нет в каталоге.</p>}
                            {listed && index < 0 && (
                              <>
                                <p>Текущий effort больше недоступен для этой модели.</p>
                                <button
                                  type="button"
                                  onClick={() => chooseModel(listed, listed.recommended)}
                                >
                                  Выбрать {listed.recommended}
                                </button>
                              </>
                            )}
                            {listed && index >= 0 && (
                              <input
                                type="range"
                                aria-label="Усилие"
                                aria-valuetext={model.effort}
                                min={0}
                                max={listed.levels.length - 1}
                                step={1}
                                value={index}
                                onChange={(event) => {
                                  const effort = listed.levels[event.currentTarget.valueAsNumber];
                                  if (effort !== undefined) chooseModel(listed, effort);
                                }}
                              />
                            )}
                            {listed && (
                              <div aria-hidden="true">
                                {listed.levels.map((level) => (
                                  <span key={level}>{level}</span>
                                ))}
                              </div>
                            )}
                          </>
                        );
                      }}
                    </ModelCatalog>
                  </div>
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
