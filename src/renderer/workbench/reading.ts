import { useLayoutEffect, useRef, useState } from "react";
import type { AgentMessage, AgentTurn } from "../../contracts/agent";
import type { SessionView } from "../../contracts/session";

type Chat = SessionView["chats"][number];

interface Answer {
  turnId: string;
  message: AgentMessage;
}

function answerOf(turn?: AgentTurn) {
  if (turn?.status !== "completed") return;
  const message = turn.messages.findLast((item) => item.role === "assistant" && item.text);
  if (message) return { turnId: turn.id, message };
}

function isRead(answer: Answer, seen?: Answer) {
  return (
    seen?.turnId === answer.turnId &&
    seen.message.id === answer.message.id &&
    seen.message.text === answer.message.text
  );
}

export function chatStatus({ agent, queue, containerRequests, prompts }: Chat, seen?: Answer) {
  const turn = agent?.turns.at(-1);
  if (containerRequests.length || prompts?.length) return "approval";
  if (
    queue?.attempt ||
    queue?.stopping ||
    queue?.canStop ||
    (agent?.availability === "connected" && turn?.status === "inProgress")
  )
    return "running";
  if (turn?.status === "failed" || queue?.failed) return "failed";
  const answer = answerOf(turn);
  if (answer && !isRead(answer, seen)) return "unread";
  return undefined;
}

export const labels = {
  approval: "Требуется согласование",
  running: "Агент работает",
  failed: "Ошибка выполнения",
  unread: "Непрочитанный ответ",
};

interface Position {
  top: number | null;
  last: AgentMessage | undefined;
  sent: object | undefined;
}

export function useReading(
  session: SessionView | undefined,
  chatId: string | undefined,
  turn: AgentTurn | undefined,
  sent: object | undefined,
  covered: boolean,
) {
  const thread = useRef<HTMLDivElement>(null);
  const positions = useRef(new Map<string, Position>());
  const [seen, setSeen] = useState(new Map<string, Answer>());
  const [newText, setNewText] = useState(false);
  const sessionId = session?.sessionId;
  const previous = useRef(sessionId);

  useLayoutEffect(() => {
    if (!session) return;
    const open = new Set(session.chats.map((chat) => chat.id));
    const changed = previous.current !== session.sessionId;
    previous.current = session.sessionId;
    for (const id of positions.current.keys()) {
      if (changed || !open.has(id)) positions.current.delete(id);
    }
    if (changed || [...seen.keys()].some((id) => !open.has(id)))
      setSeen(new Map([...seen].filter(([id]) => !changed && open.has(id))));
  }, [session, seen]);

  useLayoutEffect(() => {
    const el = thread.current;
    if (!el || !chatId) return;
    const last = turn?.messages.at(-1);
    const answer = answerOf(turn);
    const position = positions.current.get(chatId) ?? { top: null, last, sent };
    positions.current.set(chatId, position);
    if (position.sent !== sent) {
      position.sent = sent;
      position.top = null;
    }
    const measure = () => {
      if (!el.clientHeight) return;
      const bottom = el.scrollHeight - el.clientHeight - el.scrollTop <= 1;
      position.top = bottom ? null : el.scrollTop;
      if (bottom) position.last = last;
      setNewText(!!last && (last.id !== position.last?.id || last.text !== position.last.text));
      if (
        bottom &&
        !covered &&
        document.visibilityState === "visible" &&
        document.hasFocus() &&
        answer &&
        !document.querySelector("dialog[open]")
      ) {
        setSeen((current) =>
          isRead(answer, current.get(chatId)) ? current : new Map(current).set(chatId, answer),
        );
      }
    };
    const restore = () => {
      el.scrollTop = position.top ?? el.scrollHeight;
      measure();
    };
    restore();
    const observer =
      typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(restore);
    observer?.observe(el);
    observer?.observe(el.firstElementChild!);
    el.addEventListener("scroll", measure);
    window.addEventListener("focus", measure);
    document.addEventListener("visibilitychange", measure);
    document.addEventListener("focusin", measure);
    return () => {
      observer?.disconnect();
      el.removeEventListener("scroll", measure);
      window.removeEventListener("focus", measure);
      document.removeEventListener("visibilitychange", measure);
      document.removeEventListener("focusin", measure);
    };
  }, [sessionId, chatId, turn, sent, covered]);

  function jump() {
    const el = thread.current;
    if (el) el.scrollTop = el.scrollHeight;
  }
  return { thread, seen, newText, jump };
}
