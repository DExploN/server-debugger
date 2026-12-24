import type { DbConnectionView } from "../../../contracts/database";
import { useId, useRef, useState } from "react";
import type { PromptDecision, SqlPrompt } from "../../../contracts/approval";
import { isSql, sqlMaxLength, sqlNoteMaxLength } from "../../../contracts/database";
import type { Mode } from "../../../contracts/results";
import { Dialog } from "../../ui/Dialog";
import { engineName } from "./Login";

const modes = {
  agent: ["Передать агенту", "Агент получит только открытые столбцы в пределах лимита."],
  private: ["Показать только мне", "Агент получит статус без строк."],
  save: ["Сохранить как @result", "Таблица останется в чате. Агент получит ссылку и метаданные."],
} satisfies Record<Mode, readonly [string, string]>;

export function Review({
  prompt,
  connections,
  disabled,
  fallbackFocus,
  onReply,
  onDevelop,
}: {
  prompt: SqlPrompt;
  connections: readonly DbConnectionView[];
  disabled: boolean;
  fallbackFocus(this: void): HTMLElement | null;
  onDevelop(this: void): Promise<void>;
  onReply(this: void, decision: PromptDecision): Promise<void>;
}) {
  const [sql, setSql] = useState(prompt.sql);
  const [delivery, setDelivery] = useState(prompt.delivery);
  const [note, setNote] = useState(prompt.note);
  const [connectionId, setConnectionId] = useState(prompt.connectionId);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const busy = useRef(false);
  const [editing, setEditing] = useState(false);
  const group = useId();
  const changed =
    prompt.editing ||
    editing ||
    sql !== prompt.sql ||
    delivery !== prompt.delivery ||
    note !== prompt.note ||
    connectionId !== prompt.connectionId;
  const choices = [
    {
      id: prompt.connectionId,
      serverId: prompt.serverId,
      database: prompt.destination.database,
      engine: prompt.destination.engine,
    },
    ...connections.filter(({ id }) => id !== prompt.connectionId),
  ];

  function beginEdit() {
    if (editing || prompt.editing) return;
    setEditing(true);
    void onReply({ kind: "beginSqlEdit" }).catch(() => {
      setEditing(false);
      setError(true);
    });
  }

  function answer(send: () => Promise<void>) {
    if (disabled || busy.current) return;
    busy.current = true;
    setPending(true);
    setError(false);
    void send().catch(() => {
      busy.current = false;
      setPending(false);
      setError(true);
    });
  }
  const cancel = () => answer(() => onReply({ kind: "deny" }));
  return (
    <Dialog title="Подтверждение запроса" onClose={cancel} fallbackFocus={fallbackFocus}>
      <form
        className="sql-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (isSql(sql))
            answer(() =>
              onReply(
                changed
                  ? { kind: "editSql", connectionId, sql, delivery, note }
                  : { kind: "allow" },
              ),
            );
        }}
      >
        <p>
          {prompt.serverId} · {engineName(prompt.destination.engine)} ·{" "}
          {prompt.destination.database} · {prompt.connectionId}
          {" · "}
          {prompt.destination.service}:{prompt.destination.port} через SSH
        </p>
        {prompt.retarget && choices.length > 1 && (
          <label>
            Назначение
            <select
              aria-label="Назначение"
              disabled={pending}
              value={connectionId}
              onChange={(event) => {
                beginEdit();
                setConnectionId(event.target.value);
              }}
            >
              {choices.map(({ id, serverId, engine, database }) => (
                <option key={id} value={id}>
                  {serverId} · {engineName(engine)} · {database} · {id}
                </option>
              ))}
            </select>
          </label>
        )}
        <p>
          {prompt.locks && "Исходный запрос ищет процессы, ожидающие блокировку. "}
          SQL будет отправлен целиком. Доступные действия зависят от прав роли базы.
        </p>
        <label>
          SQL-запрос
          <textarea
            aria-label="SQL-запрос"
            disabled={pending}
            data-dialog-autofocus
            rows={4}
            spellCheck={false}
            maxLength={sqlMaxLength}
            value={sql}
            onChange={(event) => {
              beginEdit();
              setSql(event.target.value);
            }}
          />
        </label>
        {!prompt.retarget && (
          <label>
            Пояснение для агента (необязательно)
            <textarea
              aria-label="Пояснение для агента (необязательно)"
              disabled={pending}
              rows={1}
              maxLength={sqlNoteMaxLength}
              value={note}
              onChange={(event) => {
                beginEdit();
                setNote(event.target.value);
              }}
            />
          </label>
        )}
        <fieldset disabled={pending}>
          <legend>Кому показать результат?</legend>
          {(Object.keys(modes) as Mode[]).map((mode) => (
            <div key={mode}>
              <label>
                <input
                  type="radio"
                  name={group}
                  value={mode}
                  checked={mode === delivery}
                  disabled={prompt.retarget && mode === "agent"}
                  onChange={() => {
                    beginEdit();
                    setDelivery(mode);
                  }}
                />{" "}
                {modes[mode][0]}
              </label>
              <small>
                {prompt.retarget && mode === "agent"
                  ? "Ручной запрос не связан с вызовом агента."
                  : modes[mode][1]}
              </small>
            </div>
          ))}
        </fieldset>
        <p>До 1000 строк и 1 МиБ на запрос. Прямая выдача агенту ограничена 32 КиБ.</p>
        {changed && <p>Обновите предложение, затем подтвердите итоговую редакцию.</p>}
        {error && <p role="alert">Решение отклонено.</p>}
        <div className="approval-actions">
          {prompt.develop && (
            <button
              type="button"
              disabled={disabled || pending || changed}
              onClick={() => answer(onDevelop)}
            >
              Создать плагин
            </button>
          )}
          <button type="button" disabled={disabled || pending} onClick={cancel}>
            Отмена
          </button>
          <button
            className="primary-action"
            type="submit"
            disabled={disabled || pending || !isSql(sql)}
          >
            {changed ? "Обновить предложение" : "Выполнить"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
