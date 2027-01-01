import { useLayoutEffect, useRef, useState } from "react";
import { maxMessageLength } from "../../../contracts/agent";
import type { QueueView } from "../../../contracts/queue";
import { Icon } from "../../ui/Icon";
import { useChat, useChatStore, type QueueAction } from "./store";

export function queuePaused(queue: QueueView) {
  return (
    queue.manual ||
    queue.stopping ||
    queue.changedTargets ||
    queue.failed ||
    queue.entries.some((entry) => entry.status === "unknown")
  );
}

interface Props {
  chatId: string;
  queue: QueueView;
  disabled: boolean;
  error: string | undefined;
  run: (command: QueueAction) => void;
}

export function Queue({ chatId, queue, disabled, error, run }: Props) {
  const { draft, modelChange } = useChat(chatId);
  const store = useChatStore();
  const { entries, token, editing, manual, stopping, changedTargets, failed } = queue;
  const [expanded, setExpanded] = useState<string>();
  const [folded, setFolded] = useState(false);
  const unknown = entries.some((entry) => entry.status === "unknown");
  const paused = queuePaused(queue);
  const list = useRef<HTMLDivElement>(null);
  const warning = JSON.stringify([
    error,
    queue.error,
    changedTargets,
    failed,
    unknown,
    stopping,
    queue.ready,
    editing,
    queue.awaitingEnd,
  ]);
  const [previous, setPrevious] = useState(warning);
  if (previous !== warning) {
    setPrevious(warning);
    if (error || queue.error || paused || !queue.ready || editing || queue.awaitingEnd)
      setFolded(false);
  }
  useLayoutEffect(() => {
    if (list.current && !editing) list.current.scrollTop = 0;
  }, [warning, editing]);
  return (
    <section className="message-queue" aria-label="Очередь">
      <header>
        <button type="button" aria-expanded={!folded} onClick={() => setFolded(!folded)}>
          {folded ? "›" : "⌄"} {paused ? "Очередь приостановлена" : "В очереди"} · {entries.length}
        </button>
        {paused && (
          <button
            type="button"
            className="primary-action"
            disabled={disabled || !queue.canResume || !!modelChange?.pending}
            onClick={() => run({ kind: "resume", token })}
          >
            Продолжить
          </button>
        )}
      </header>
      {!folded && (
        <div ref={list} className="queue-list">
          {changedTargets && (
            <p role="alert">Выбор серверов изменился. Проверьте сообщения перед отправкой</p>
          )}
          {queue.error && <p role="alert">{queue.error}</p>}
          {failed && !queue.error && (
            <p role="status">Передача приостановлена. Проверьте сообщения перед продолжением.</p>
          )}
          {!queue.ready && (
            <p role="status">Для продолжения проверьте готовность чата и выбор серверов.</p>
          )}
          {queue.awaitingEnd && <p role="status">Ожидается завершение хода.</p>}
          {manual && !stopping && <p>Ход остановлен.</p>}
          {entries.map(({ id, text, status }) => {
            if (editing === id) {
              const value = draft.edit?.id === id ? draft.edit.text : text;
              const save = () => {
                if (!disabled && value.trim()) run({ kind: "save", id, token, text: value });
              };
              return (
                <div className="queue-item" key={id}>
                  <textarea
                    aria-label="Правка сообщения"
                    readOnly={draft.action?.kind === "save" || draft.action?.kind === "cancel"}
                    autoFocus
                    rows={2}
                    maxLength={maxMessageLength}
                    value={value}
                    onChange={(event) => store.setEdit(chatId, id, event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (
                        event.key !== "Enter" ||
                        event.shiftKey ||
                        event.nativeEvent.isComposing ||
                        event.nativeEvent.keyCode === 229
                      )
                        return;
                      event.preventDefault();
                      if (!event.repeat) save();
                    }}
                  />
                  <button
                    type="button"
                    aria-label="Сохранить правку"
                    disabled={disabled || !value.trim()}
                    onClick={save}
                  >
                    ✓
                  </button>
                  <button
                    type="button"
                    aria-label="Отменить правку"
                    disabled={disabled}
                    onClick={() => run({ kind: "cancel", id, token })}
                  >
                    <Icon name="close" />
                  </button>
                </div>
              );
            }
            return (
              <div key={id} className="queue-item">
                {status === "sending" && <span>Отправляется</span>}
                {status === "unknown" && <strong>Доставка не подтверждена</strong>}
                <button
                  type="button"
                  className="queue-text"
                  aria-expanded={expanded === id}
                  onClick={() => setExpanded(expanded === id ? undefined : id)}
                >
                  {text}
                </button>
                {status === "waiting" && (
                  <>
                    <button
                      type="button"
                      aria-label="Изменить сообщение"
                      disabled={disabled || !!editing}
                      onClick={() => run({ kind: "edit", id, token })}
                    >
                      ✎
                    </button>
                    <button
                      type="button"
                      aria-label="Удалить сообщение"
                      disabled={disabled}
                      onClick={() => run({ kind: "remove", id, token })}
                    >
                      <Icon name="close" />
                    </button>
                  </>
                )}
                {status === "unknown" && (
                  <>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => run({ kind: "retry", id, token })}
                    >
                      Отправить повторно
                    </button>
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => run({ kind: "remove", id, token })}
                    >
                      Удалить
                    </button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
