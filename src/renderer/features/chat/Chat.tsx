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

export function Chat({ chatId }: ChatProps) {
  const { chat, actions, ready, servers } = useChat(chatId);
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
          disabled={!ready}
          prompt={{ ...request, id: requestId, kind: "container" }}
        />
      ))}
      {chat?.prompts?.map((prompt) => (
        <Prompt key={prompt.id} disabled={!ready} prompt={prompt} servers={selected} />
      ))}
      {chat?.comparisons?.map((proposal) => (
        <Compare
          key={`${proposal.id}:${proposal.revision}`}
          proposal={proposal}
          servers={selected}
          disabled={!ready}
        />
      ))}
      {actions.map(({ seq, serverId, kind, status, at, stdout, stderr, error, truncated }) => (
        <details key={seq} className="chat-action">
          <summary>
            {kind} · {serverId} · {statuses[status]}
          </summary>
          <time dateTime={at}>{new Date(at).toLocaleString()}</time>
          {stdout && <pre aria-label="Стандартный вывод">{stdout}</pre>}
          {stderr && <pre aria-label="Поток ошибок">{stderr}</pre>}
          {error && <p>{error}</p>}
          {!stdout && !stderr && !error && <p>Нет вывода.</p>}
          {truncated && <p>Вывод усечён.</p>}
        </details>
      ))}
    </>
  );
}
