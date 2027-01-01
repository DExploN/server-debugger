import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { maxMessageLength } from "../../../contracts/agent";
import type { ModelView } from "../../../contracts/session";
import { ide } from "../../platform/ide";
import { Icon } from "../../ui/Icon";
import { useChat, useChatStore, type QueueAction, type ChatProps } from "./store";
import { Queue } from "./Queue";
import { ModelCatalog } from "./Models";

export function Composer({ chatId }: ChatProps) {
  const store = useChatStore();
  const { chat, draft, modelChange, ready, servers, targetImport, turn } = useChat(chatId);
  const [request, setRequest] = useState<"stop" | "reconnect">();
  const queue = chat?.queue;
  const stopping = queue?.stopping || draft.action?.kind === "stop" || request === "stop";
  const active = queue ? queue.canStop || stopping : !!turn;
  const waitingForSnapshot = !ready && !queue;
  const disabled = waitingForSnapshot || !!queue?.closing || !!draft.action || !!request;
  const { actionError } = draft;
  const [error, setError] = useState<string>();
  const [pickerOpen, setPickerOpen] = useState(false);
  const model = modelChange?.pending ?? chat?.model;
  const pickerId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const editing = queue?.editing;
  const lastEditor = useRef(editing);
  useLayoutEffect(() => {
    if (
      lastEditor.current &&
      !editing &&
      document.activeElement === document.body &&
      !document.querySelector("dialog[open]")
    )
      document.getElementById("draft")?.focus();
    lastEditor.current = editing;
  }, [editing]);
  const check = chat?.agent?.check;
  const unavailable = chat?.agent?.availability === "unavailable";
  const reconnect =
    !unavailable &&
    chat?.agent?.availability === "disconnected" &&
    Boolean(chat.agent.turns.length);
  const importing = targetImport !== undefined && targetImport.status !== "ready";
  const blocked =
    !chat ||
    waitingForSnapshot ||
    (check !== undefined && check.status !== "ready") ||
    unavailable ||
    !servers.length ||
    importing ||
    Boolean(
      draft.pending ||
      reconnect ||
      request === "reconnect" ||
      modelChange?.pending ||
      (queue ? queue.closing || (chat.serverIds.length && !queue.ready) : turn),
    );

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
    if (!draft.text.trim() || blocked || draft.recovery) return;
    if (!chat?.serverIds.length) {
      document.getElementById("chat-servers")?.click();
      return;
    }
    setError(undefined);
    store.send(chatId).catch(() => setError("Не удалось отправить сообщение."));
  }

  function run(command: QueueAction) {
    if (disabled) return;
    store.actOnQueue(chatId, command).catch(() => setError("Не удалось изменить очередь."));
  }

  function stop() {
    if (disabled || stopping) return;
    if (queue?.canStop) run({ kind: "stop", token: queue.token });
    else if (!queue && turn) {
      setRequest("stop");
      ide
        .interrupt(chatId, turn.id)
        .catch(() => setError("Не удалось остановить ход."))
        .finally(() => setRequest(undefined));
    }
  }

  const escape = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      event.repeat ||
      event.isComposing ||
      event.keyCode === 229 ||
      document.querySelector("dialog[open]")
    )
      return;
    if (pickerOpen) closePicker();
    else if (queue?.editing) run({ kind: "cancel", id: queue.editing, token: queue.token });
    else if (active) stop();
    else return;
    event.preventDefault();
  });
  useEffect(() => {
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, []);

  return (
    <>
      <div className="compose-feedback">
        {chat && waitingForSnapshot && (
          <p role="status">Обновляется сессия. Отправка пока недоступна.</p>
        )}
        {stopping ? (
          <p role="status">Останавливаем агента…</p>
        ) : (
          (draft.pending || active) && <p role="status">Выполняется диагностика…</p>
        )}
        {reconnect && (
          <button
            type="button"
            disabled={!ready || !!request}
            onClick={() => {
              setRequest("reconnect");
              setError(undefined);
              ide
                .resume(chatId)
                .catch(() => setError("Не удалось восстановить диагностику."))
                .finally(() => setRequest(undefined));
            }}
          >
            Восстановить диагностику
          </button>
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
        {draft.recovery && (
          <div>
            <p className="recovered-text">{draft.recovery.text}</p>
            {draft.recovery.command ? (
              <button
                type="button"
                disabled={blocked || !chat?.serverIds.length}
                onClick={() => {
                  store.send(chatId, true).catch(() => setError("Не удалось повторить запрос."));
                }}
              >
                Повторить запрос постановки
              </button>
            ) : (
              <button
                type="button"
                disabled={!!draft.text}
                onClick={() => store.resolveDraft(chatId, true)}
              >
                Вернуть в пустое поле
              </button>
            )}
            <button
              type="button"
              disabled={!!draft.pending}
              onClick={() => store.resolveDraft(chatId, false)}
            >
              Убрать сохранённый текст
            </button>
          </div>
        )}
        {actionError && <p role="alert">{actionError}</p>}
      </div>
      {queue && queue.entries.length > 0 && (
        <Queue
          chatId={chatId}
          queue={queue}
          disabled={disabled}
          error={actionError ?? draft.error}
          run={run}
        />
      )}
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
          placeholder={active ? "Дополните задачу…" : "Напишите сообщение…"}
          maxLength={maxMessageLength}
          value={draft.text}
          disabled={!chat}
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
                if (
                  pickerOpen &&
                  event.key === "Escape" &&
                  !event.nativeEvent.isComposing &&
                  event.nativeEvent.keyCode !== 229
                ) {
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
          {active && (
            <button
              type="button"
              className="send stop-agent"
              disabled={disabled || stopping}
              title="Остановить агента (Esc)"
              aria-label="Остановить агента"
              onClick={stop}
            />
          )}
          <button
            type="submit"
            className="send"
            aria-label="Отправить"
            title="Отправить (Enter)"
            disabled={blocked || !!draft.recovery || !draft.text.trim()}
          >
            <Icon name="up" />
          </button>
        </div>
      </form>
    </>
  );
}
