import { useEffect, useRef, useState } from "react";
import type { ChatAction, ContainerLogView } from "../../../contracts/session";
import { isSql, sqlMaxLength } from "../../../contracts/database";
import { ide } from "../../platform/ide";
import { Login, QueryCard, engineName } from "../sql/public";
import { Prompt } from "../approval/public";
import { Compare } from "../files/public";
import { useChat, useChatStore, type ChatProps } from "./store";

const statuses = {
  ok: "Выполнено",
  error: "Ошибка",
  partial: "Частичный результат",
  unknown: "Исход неизвестен",
  withheld: "Результат скрыт",
};

export function Chat({
  chatId,
  onDevelop,
}: ChatProps & { onDevelop?(this: void, id: string): Promise<void> }) {
  const {
    chat,
    actions,
    draft,
    ready,
    servers,
    shareStatus,
    turn,
    sqlDraft: { open: manual, connectionId, sql },
  } = useChat(chatId);
  const store = useChatStore();
  const [login, setLogin] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const busy = useRef(false);
  const serverIds = chat?.serverIds ?? [];
  const available = chat?.databases ?? [];
  const shareDisabled =
    !ready ||
    !serverIds.length ||
    Boolean(turn || draft.pending) ||
    shareStatus === "pending" ||
    chat?.agent?.availability === "unavailable" ||
    (chat?.agent?.availability === "disconnected" && chat.agent.turns.length > 0);
  const canSubmit = ready && isSql(sql) && available.some(({ id }) => id === connectionId);
  async function propose() {
    if (!canSubmit || busy.current) return;
    setPending(true);
    setError(false);
    busy.current = true;
    try {
      await ide.submitSql(chatId, { connectionId, sql });
      store.setSqlDraft(chatId, { open: false });
    } catch {
      setError(true);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }
  function focusAfterPrompt() {
    const region = document.getElementById("messages");
    if (region?.dataset.chatId !== chatId) return;
    const next = region.querySelector<HTMLElement>("[data-prompt-heading]");
    (next ?? document.getElementById("draft"))?.focus();
  }
  const selected = servers.filter(({ id }) => chat?.serverIds.includes(id));
  return (
    <>
      {chat?.agent?.partial && <p role="status">История чата неполная.</p>}
      {chat?.agent?.turns.map((turn) => (
        <section key={turn.id}>
          {turn.messages.map(({ id, role, text }) => (
            <p key={id} className={`chat-message ${role}`}>
              {text}
            </p>
          ))}
          {turn.status === "failed" && <p>Ход завершился с ошибкой.</p>}
          {turn.status === "interrupted" && <p>Ход остановлен.</p>}
        </section>
      ))}
      {chat?.containerRequests.map(({ requestId, ...request }) => (
        <Prompt
          key={requestId}
          fallbackFocus={focusAfterPrompt}
          disabled={!ready}
          prompt={{ ...request, id: requestId, kind: "container" }}
        />
      ))}
      {chat?.prompts?.map((prompt) =>
        prompt.kind === "sql" || prompt.kind === "sql-result" ? (
          <QueryCard
            key={prompt.kind === "sql" ? prompt.key : prompt.id}
            item={prompt}
            disabled={!ready}
            shareDisabled={shareDisabled}
            shareCells={(previewId, note) => store.shareCells(chatId, previewId, note)}
            chatId={chatId}
            connections={available}
            {...(onDevelop && { onDevelop })}
          />
        ) : (
          <Prompt
            key={prompt.id}
            fallbackFocus={focusAfterPrompt}
            disabled={!ready}
            prompt={prompt}
            servers={selected}
            {...(onDevelop && { onDevelop })}
          />
        ),
      )}
      {chat?.comparisons?.map((proposal) => (
        <Compare
          key={`${proposal.id}:${proposal.revision}`}
          proposal={proposal}
          servers={selected}
          disabled={!ready}
        />
      ))}
      {chat && (
        <>
          <div className="approval-actions">
            <button
              type="button"
              disabled={!ready || !serverIds.length}
              onClick={() => setLogin(true)}
            >
              Подключить БД
            </button>
            <button
              type="button"
              disabled={!ready}
              aria-expanded={manual}
              onClick={() => store.setSqlDraft(chatId, { open: !manual })}
            >
              SQL-запрос
            </button>
          </div>
          {manual && (
            <form
              className="approval-card sql-form"
              onSubmit={(event) => {
                event.preventDefault();
                void propose().catch(() => setError(true));
              }}
            >
              <label>
                Подключение
                <select
                  value={available.some(({ id }) => id === connectionId) ? connectionId : ""}
                  onChange={(event) =>
                    store.setSqlDraft(chatId, { connectionId: event.target.value })
                  }
                >
                  <option value="">Выберите подключение</option>
                  {available.map(({ id, serverId, engine, database }) => (
                    <option key={id} value={id}>
                      {serverId} · {engineName(engine)} · {database} · {id}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                SQL-запрос
                <textarea
                  aria-label="SQL-запрос"
                  rows={4}
                  spellCheck={false}
                  maxLength={sqlMaxLength}
                  value={sql}
                  onChange={(event) => store.setSqlDraft(chatId, { sql: event.target.value })}
                />
              </label>
              {error && (
                <p role="alert">
                  Предложение отклонено. Проверьте подключение и ожидающие запросы.
                </p>
              )}
              <button type="submit" disabled={!canSubmit || pending}>
                Предложить запрос
              </button>
            </form>
          )}
          {login && (
            <Login
              request={{
                chatId,
                serverIds,
                onClose: () => setLogin(false),
                onConnect(id) {
                  store.setSqlDraft(chatId, { connectionId: id });
                  setLogin(false);
                },
              }}
            />
          )}
        </>
      )}
      {actions.map((action) => (
        <ActionDetails key={action.seq} action={action} ready={ready} />
      ))}
    </>
  );
}

function ActionDetails({ action, ready }: { action: ChatAction; ready: boolean }) {
  const {
    seq,
    chatId,
    serverId,
    kind,
    status,
    at,
    stdout,
    stderr,
    error,
    truncated,
    containerLog,
  } = action;
  const [open, setOpen] = useState(false);
  return (
    <details className="chat-action" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        {kind} · {serverId} · {statuses[status]}
      </summary>
      <time dateTime={at}>{new Date(at).toLocaleString()}</time>
      {containerLog ? (
        open && ready && <PrivateLog chatId={chatId} seq={seq} />
      ) : (
        <>
          {stdout && <pre aria-label="Стандартный вывод">{stdout}</pre>}
          {stderr && <pre aria-label="Поток ошибок">{stderr}</pre>}
          {error && <p>{error}</p>}
          {!stdout && !stderr && !error && <p>Нет вывода.</p>}
          {truncated && <p>Вывод усечён.</p>}
        </>
      )}
    </details>
  );
}

function PrivateLog({ chatId, seq }: { chatId: string; seq: number }) {
  const [output, setOutput] = useState<ContainerLogView | null>();
  useEffect(() => {
    let current = true;
    void ide.readContainerLog(chatId, seq).then(
      (value) => {
        if (current) setOutput(value);
      },
      () => {
        if (current) setOutput(null);
      },
    );
    return () => {
      current = false;
    };
  }, [chatId, seq]);

  if (output === undefined) return <p role="status">Загрузка журнала контейнера…</p>;
  if (output === null) return <p role="status">Журнал контейнера недоступен.</p>;
  return (
    <>
      <p>Журнал контейнера · только вам</p>
      {output.stdout && <pre aria-label="Стандартный вывод">{output.stdout}</pre>}
      {output.stderr && <pre aria-label="Поток ошибок">{output.stderr}</pre>}
      {output.truncated && <p>Вывод усечён.</p>}
    </>
  );
}
