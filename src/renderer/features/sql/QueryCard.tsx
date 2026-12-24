import type { DbConnectionView } from "../../../contracts/database";
import { useId, useRef, useState } from "react";
import type { SqlPrompt, SqlResultCard } from "../../../contracts/approval";
import { isDbError } from "../../../contracts/database";
import { ide } from "../../platform/ide";
import { Picker } from "../results/public";
import { dbErrorText, engineName } from "./Login";
import { Review } from "./Review";

const issues = {
  AUDIT_IO: "Не удалось записать исход запроса в журнал.",
  RESULT_LIMIT: "Таблица не сохранена. Достигнут лимит хранилища результатов.",
  DELIVERY: "Результат запроса недоступен.",
};

const completed = {
  private: "Видно только вам",
  save: "Сохранено как @result",
  agent: "Передано агенту",
};

function ResultTable({
  item,
  id,
  chatId,
  disabled,
  shareCells,
}: {
  item: SqlResultCard;
  id: string;
  chatId: string;
  disabled: boolean;
  shareCells?: typeof ide.shareCells | undefined;
}) {
  const [visible, setVisible] = useState(item.delivery !== "save");
  return (
    <>
      <button type="button" aria-expanded={visible} onClick={() => setVisible(!visible)}>
        {visible ? "Скрыть таблицу" : "Открыть таблицу"}
      </button>
      {visible && (
        <Picker
          chatId={chatId}
          id={id}
          agent={item.delivery === "agent"}
          disabled={disabled}
          shareCells={shareCells}
        />
      )}
    </>
  );
}

export function QueryCard({
  item,
  disabled,
  shareDisabled,
  shareCells,
  chatId,
  connections = [],
  onDevelop,
}: {
  item: SqlPrompt | SqlResultCard;
  disabled?: boolean | undefined;
  onDevelop?(this: void, id: string): Promise<void>;
  shareDisabled?: boolean;
  shareCells?: typeof ide.shareCells;
  chatId?: string;
  connections?: readonly DbConnectionView[];
}) {
  const titleId = useId();
  const [opened, setOpened] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const busy = useRef(false);

  function reply(run: () => Promise<void>) {
    if (disabled || busy.current) return;
    busy.current = true;
    setPending(true);
    setError(false);
    void run().catch(() => {
      busy.current = false;
      setPending(false);
      setError(true);
    });
  }

  return (
    <section
      className="approval-card"
      aria-labelledby={titleId}
      data-result-id={item.kind === "sql-result" ? (item.resultId ?? undefined) : undefined}
    >
      <h3 id={titleId}>{item.locks ? "Проверка блокировок" : "Запрос к базе данных"}</h3>
      <p>
        {item.serverId} · {engineName(item.destination.engine)} · {item.destination.database} ·{" "}
        {item.connectionId}
      </p>
      <p>Выполнить SQL через SSH</p>
      <pre>{item.sql}</pre>
      <p role="status">
        {item.kind === "sql"
          ? "Ждёт подтверждения"
          : item.status === "ok"
            ? item.issue
              ? "Запрос выполнен"
              : completed[item.delivery]
            : item.status === "denied"
              ? "Отклонено"
              : item.status === "unknown"
                ? "Исход запроса неизвестен"
                : item.status === "notSent"
                  ? "Запрос не отправлен"
                  : "Ошибка запроса"}
      </p>
      {item.kind === "sql-result" && item.issue && <p role="alert">{issues[item.issue]}</p>}
      {item.kind === "sql-result" && isDbError(item.reason) && <p>{dbErrorText[item.reason]}</p>}
      {item.kind === "sql-result" && item.resultId && chatId && (
        <ResultTable
          key={item.resultId}
          item={item}
          id={item.resultId}
          chatId={chatId}
          disabled={Boolean(disabled || shareDisabled)}
          shareCells={shareCells}
        />
      )}
      {item.kind === "sql" ? (
        <div className="approval-actions">
          <button
            type="button"
            disabled={disabled || pending}
            onClick={() => reply(() => ide.replyPrompt(item.id, { kind: "deny" }))}
          >
            Отклонить
          </button>
          <button type="button" disabled={disabled || pending} onClick={() => setOpened(true)}>
            Проверить запрос
          </button>
          {opened && (
            <Review
              key={item.id}
              prompt={item}
              fallbackFocus={() => document.getElementById("draft")}
              connections={connections}
              disabled={Boolean(disabled || pending)}
              onReply={(decision) => ide.replyPrompt(item.id, decision)}
              onDevelop={() =>
                onDevelop ? onDevelop(item.id) : ide.replyPrompt(item.id, { kind: "develop" })
              }
            />
          )}
        </div>
      ) : (
        chatId &&
        item.status === "denied" && (
          <button
            type="button"
            disabled={disabled || pending}
            onClick={() =>
              reply(() => ide.submitSql(chatId, { connectionId: item.connectionId, sql: item.sql }))
            }
          >
            Вернуть запрос
          </button>
        )
      )}
      {error && <p role="alert">Действие отклонено. Проверьте подключение и повторите попытку.</p>}
    </section>
  );
}
