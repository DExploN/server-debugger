import { useEffect, useState } from "react";
import type { ChatAction, ContainerLogView } from "../../../contracts/session";
import { ide } from "../../platform/ide";
import { Prompt } from "../approval/public";
import { Compare } from "../files/public";
import { useChat, type ChatProps } from "./store";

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
  const { chat, actions, ready, servers } = useChat(chatId);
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
      {chat?.prompts?.map((prompt) => (
        <Prompt
          key={prompt.id}
          fallbackFocus={focusAfterPrompt}
          disabled={!ready}
          prompt={prompt}
          servers={selected}
          {...(onDevelop && { onDevelop })}
        />
      ))}
      {chat?.comparisons?.map((proposal) => (
        <Compare
          key={`${proposal.id}:${proposal.revision}`}
          proposal={proposal}
          servers={selected}
          disabled={!ready}
        />
      ))}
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

  if (output === undefined) return <p role="status">Загрузка вывода…</p>;
  if (output === null) return <p role="status">Вывод недоступен.</p>;
  return (
    <>
      <p>{output.command === undefined ? "Журнал контейнера · только вам" : "Вывод SSH"}</p>
      {output.stdout && (
        <pre
          aria-label={
            output.format === "base64" ? "Стандартный вывод (base64)" : "Стандартный вывод"
          }
        >
          {output.stdout}
        </pre>
      )}
      {output.stderr && <pre aria-label="Поток ошибок">{output.stderr}</pre>}
      {output.error && <pre>{output.error}</pre>}
      {!output.stdout && !output.stderr && !output.error && <p>Нет вывода.</p>}
      {output.truncated && <p>Вывод усечён.</p>}
    </>
  );
}
