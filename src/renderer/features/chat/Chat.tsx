import { Prompt } from "../approval/public";
import { Compare } from "../files/public";
import { useChat, type ChatProps } from "./store";

export function Chat({ chatId }: ChatProps) {
  const { chat, ready, servers } = useChat(chatId);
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
    </>
  );
}
