import type {
  DiagnosticCheck,
  DiagnosticRefusal,
  AgentMessage,
  AgentSessionView,
  AgentTurn,
  TurnId,
} from "../../contracts/agent.js";
import type { QueueCommand, QueueReply, QueueView } from "../../contracts/queue.js";
import type { SelectedModel } from "../../contracts/session.js";
import type { ResultDisclosure } from "../../contracts/results.js";
import { createMessageQueue } from "./message-queue.js";
import type { ChatId, Scope, Session } from "../session.js";

export type AgentEvent = { threadId: string } & (
  | { kind: "turn"; turn: AgentTurn; partial?: boolean }
  | { kind: "item"; turnId: TurnId; item: AgentMessage; partial?: boolean }
  | { kind: "delta"; turnId: TurnId; itemId: string; text: string }
);

export type AgentInput = Readonly<
  {
    attemptId: string;
    messages: readonly string[];
  } & (
    | { kind: "start"; selection?: Pick<SelectedModel, "id" | "effort"> }
    | { kind: "steer"; expectedTurnId: TurnId }
  )
>;

export type InputDelivery =
  | { status: "accepted"; turn: AgentTurn & { partial?: boolean } }
  | { status: "accepted"; turnId: TurnId }
  | {
      status: "unsent";
      reason: "invalid" | "busy" | "stale" | "revoked" | "unavailable" | "refused" | "ended";
    }
  | { status: "unknown" };

export interface AgentConnection {
  fitsInput(this: void, input: AgentInput): boolean;
  deliver(input: AgentInput, beforeWrite: () => boolean): Promise<InputDelivery>;
  check?(): Promise<void>;
  readonly threadId: string;
  readonly ephemeral: boolean;
  readonly closed: Promise<void>;
  close(): Promise<void>;
  onEvent(listener: (event: AgentEvent) => void): () => void;
  startTurn(
    text: string,
    authorized: () => boolean,
    selection?: Pick<SelectedModel, "id" | "effort">,
  ): Promise<AgentTurn & { partial?: boolean }>;
  interrupt(threadId: string, turnId: TurnId, authorized: () => boolean): Promise<void>;
  // The host must verify profile, isolation and catalog compatibility before restoring.
  restore?(authorized: () => boolean): Promise<{ turns: readonly AgentTurn[]; partial: boolean }>;
}

type Open = (
  scope: Scope,
  savedThread?: string,
  model?: string,
  authorized?: () => boolean,
) => Promise<AgentConnection>;
type Turn = {
  status: AgentTurn["status"];
  items: Map<string, AgentMessage>;
  gaps: Set<string>;
  continuations: Map<string, { id: string; prefix: string }>;
  localInput: boolean;
  recovered: boolean;
};

const maxMessageLength: typeof import("../../contracts/agent.js").maxMessageLength = 32_768;
const maxTurns: typeof import("../../contracts/agent.js").maxAgentTurns = 32;
const maxItems: typeof import("../../contracts/agent.js").maxTurnMessages = 32;
const maxEvents = 128;
const maxBufferedText = 1_048_576;

type Link = { port: AgentConnection; lose(notify?: boolean): void };

type Queue = ReturnType<typeof createMessageQueue>;
type Attempt = NonNullable<ReturnType<Queue["snapshot"]>["attempt"]>;
type Chat = {
  context: Scope;
  queue: Queue;
  requestId: string;
  receipt?: { requestId: string; text: string; reply: QueueReply };
  targets: readonly string[];
  fitsInput?: AgentConnection["fitsInput"];
  stop?: object | undefined;
  error?: string | undefined;
  check?: DiagnosticCheck;
  thread?: { id: string; ephemeral: boolean } | undefined;
  link?: Link | undefined;
  busy: boolean;
  partial: boolean;
  availability: AgentSessionView["availability"];
  turns: Map<TurnId, Turn>;
  buffered?: { events: AgentEvent[]; textLength: number } | undefined;
};

function replace(chat: Chat, turn: Turn, message: AgentMessage) {
  if (turn.localInput && message.role === "user") return;
  const part = turn.continuations.get(message.id);
  if (part) {
    if (!message.text.startsWith(part.prefix)) chat.partial = true;
    const text = message.text.startsWith(part.prefix)
      ? message.text.slice(part.prefix.length)
      : message.text;
    if (!text && !turn.items.has(part.id)) return;
    message = { ...message, id: part.id, text };
  }
  const previous = turn.items.get(message.id);
  if (previous?.complete) return;
  if (!previous && turn.items.size >= maxItems) {
    chat.partial = true;
    return;
  }
  turn.items.set(message.id, message);
  if (message.complete) turn.gaps.delete(message.id);
}

function mergeTurn(chat: Chat, value: AgentTurn, recovered = false) {
  let turn = chat.turns.get(value.id);
  if (!turn) {
    if (chat.turns.size >= maxTurns) {
      const oldest = chat.turns.keys().next().value;
      if (oldest !== undefined) chat.turns.delete(oldest);
      chat.partial = true;
    }
    turn = {
      status: value.status,
      items: new Map(),
      gaps: new Set(),
      continuations: new Map(),
      localInput: false,
      recovered,
    };
    chat.turns.set(value.id, turn);
  } else if (turn.status !== "inProgress") {
    if (value.status !== "inProgress" && turn.status !== value.status) chat.partial = true;
    return;
  }
  turn.status = value.status;
  for (const item of value.messages) replace(chat, turn, item);
}

function apply(chat: Chat, event: AgentEvent, turnId?: TurnId) {
  const id = event.kind === "turn" ? event.turn.id : event.turnId;
  if (turnId !== undefined && turnId !== id) return;
  const turn = chat.turns.get(id);
  if (!turn) return;
  if ("partial" in event && event.partial) chat.partial = true;
  if (event.kind === "turn") {
    if (event.turn.status === "inProgress") {
      if (turn.status === "inProgress") {
        for (const item of event.turn.messages)
          if (!turn.items.has(item.id)) replace(chat, turn, item);
      }
      return;
    }
    mergeTurn(chat, event.turn);
    return;
  }
  if (event.kind === "item") {
    const previous = turn.items.get(event.item.id);
    if (
      turn.status === "inProgress" ||
      (event.item.complete && (!turn.recovered || previous || turn.gaps.has(event.item.id)))
    ) {
      if (event.item.complete || !previous) replace(chat, turn, event.item);
    }
    return;
  }
  const part = turn.continuations.get(event.itemId);
  const item = turn.items.get(part?.id ?? event.itemId);
  if (turn.status !== "inProgress" || item?.complete) return;
  if (turn.recovered) {
    if (!turn.gaps.has(event.itemId) && turn.gaps.size >= maxItems) chat.partial = true;
    else turn.gaps.add(event.itemId);
    return;
  }
  const text = (part?.prefix ?? "") + (item?.text ?? "") + event.text;
  if (text.length > maxMessageLength) chat.partial = true;
  replace(chat, turn, {
    id: event.itemId,
    role: "assistant",
    text: text.slice(0, maxMessageLength),
    complete: false,
  });
}

export function createAgentSessions(
  desktop: Session,
  open: Open,
  canSend: (chatId: ChatId) => boolean = () => true,
  project?: {
    version: string;
    workspace: string;
    refusal(error: unknown): DiagnosticRefusal | undefined;
  },
) {
  const chats = new Map<ChatId, Chat>();
  let serial = 0;
  const nextId = () => "mq:" + String(++serial).padStart(16, "0");
  desktop.onChange(() => {
    const live = new Map(desktop.snapshot().chats.map(({ id, serverIds }) => [id, serverIds]));
    for (const [id, chat] of chats) {
      const targets = live.get(id);
      if (!targets) chats.delete(id);
      else if (
        targets.length !== chat.targets.length ||
        targets.some((id) => !chat.targets.includes(id))
      ) {
        chat.targets = targets;
        chat.requestId = nextId();
        chat.queue.targetsChanged();
      }
    }
  });

  function snapshot(chatId: ChatId): AgentSessionView | undefined {
    const chat = chats.get(chatId);
    if (!chat) return;
    return {
      chatId,
      availability: chat.availability,
      ...(chat.check && { check: chat.check }),
      partial:
        chat.partial ||
        [...chat.turns.values()].some(
          (turn) =>
            turn.gaps.size > 0 ||
            (turn.status !== "inProgress" &&
              [...turn.items.values()].some(({ complete }) => !complete)),
        ),
      turns: [...chat.turns].map(([id, { status, items }]) => ({
        id,
        status,
        messages: [...items.values()],
      })),
    };
  }

  function get(scope: Scope) {
    let chat = chats.get(scope.chatId);
    if (!chat) {
      const queue = createMessageQueue(
        {
          maxLength: maxMessageLength,
          maxMessages: maxItems,
          fitsHistory(messages) {
            const turn = chat?.queue.snapshot().turn;
            const count = turn ? (chat?.turns.get(turn.turnId)?.items.size ?? 0) : 0;
            return count + messages.length <= maxItems;
          },
          fitsInput(messages) {
            if (!chat?.fitsInput) return false;
            const selection = desktop.selectedModel(scope.chatId);
            const turn = chat.queue.snapshot().turn;
            const batch = { attemptId: "mq:0000000000000000", messages };
            return (
              chat.fitsInput({ ...batch, kind: "start", ...(selection && { selection }) }) &&
              (!turn || chat.fitsInput({ ...batch, kind: "steer", expectedTurnId: turn.turnId }))
            );
          },
        },
        nextId,
      );
      chat = {
        context: scope,
        queue,
        requestId: nextId(),
        targets: [...desktop.authorizedTargets(desktop.scope(scope.chatId))],
        busy: false,
        partial: false,
        availability: "disconnected",
        turns: new Map(),
      };
      chats.set(scope.chatId, chat);
    }
    return chat;
  }

  async function connect(
    chat: Chat,
    scope: Scope,
    authorized: () => boolean,
    saved?: string,
    model?: string,
  ) {
    const opening = open(scope, saved, model, authorized);
    const release = desktop.own(scope, async () => {
      const connection = await opening.catch(() => undefined);
      await connection?.close();
    });
    const connection = await opening.catch((error: unknown) => {
      release();
      throw error;
    });
    if (
      !authorized() ||
      scope.signal.revoked ||
      (saved !== undefined &&
        (connection.threadId !== saved || connection.ephemeral || !connection.restore))
    ) {
      await connection.close().finally(release);
      throw new Error("Agent connection unavailable");
    }
    let detach = () => {};
    const link = { port: connection, lose };
    chat.link = link;
    chat.fitsInput = connection.fitsInput;
    if (saved === undefined) chat.availability = "connected";
    chat.thread = { id: connection.threadId, ephemeral: connection.ephemeral };
    detach = connection.onEvent((event) => {
      if (chat.link !== link || scope.signal.revoked || event.threadId !== connection.threadId)
        return;
      if (chat.buffered) {
        const length =
          event.kind === "turn"
            ? event.turn.messages.reduce((size, item) => size + item.text.length, 0)
            : event.kind === "item"
              ? event.item.text.length
              : event.text.length;
        if (
          chat.buffered.events.length >= maxEvents ||
          chat.buffered.textLength + length > maxBufferedText
        ) {
          lose();
          void connection.close().catch(() => {});
          return;
        }
        chat.buffered.events.push(event);
        chat.buffered.textLength += length;
        // Completion can precede the steer reply. Keep its history behind the input boundary.
        const active = chat.queue.snapshot().turn;
        if (
          active &&
          event.kind === "turn" &&
          event.turn.id === active.turnId &&
          event.turn.status !== "inProgress"
        ) {
          chat.queue.finish(active, event.turn.status);
          desktop.invalidate();
        }
      } else {
        apply(chat, event);
        advance(chat);
        desktop.invalidate();
      }
    });
    if (chat.link !== link) detach();
    function lose(notify = true) {
      if (chat.link !== link) return;
      chat.link = undefined;
      chat.queue.fail();
      const active = chat.queue.snapshot().turn;
      if (active) chat.queue.finish(active, "failed");
      finishStop(chat);
      detach();
      if (chat.buffered || [...chat.turns.values()].some(({ status }) => status === "inProgress")) {
        chat.partial = true;
      }
      if (!chat.queue.snapshot().attempt) chat.buffered = undefined;
      chat.availability = connection.ephemeral ? "unavailable" : "disconnected";
      if (project && chat.check?.status === "ready" && !scope.signal.revoked) {
        chat.check = { ...chat.check, status: "failed" };
        for (const turn of chat.turns.values())
          if (turn.status === "inProgress") turn.status = "interrupted";
        if (!chat.busy && !chat.queue.snapshot().attempt) checkChat(scope.chatId).catch(() => {});
      }
      if (!scope.signal.revoked) desktop.cancelApprovals(scope.chatId);
      if (notify) desktop.invalidate();
    }
    const unsubscribe = scope.signal.subscribe(lose);
    const settled = () => {
      lose();
      unsubscribe();
      release();
    };
    void connection.closed.then(settled, settled);
    return link;
  }

  async function checkChat(chatId: string) {
    if (!project) throw new Error("Project diagnostics unavailable");
    const scope = desktop.contextScope(chatId);
    const chat = get(scope);
    if (
      scope.signal.revoked ||
      chat.busy ||
      chat.queue.snapshot().attempt ||
      [...chat.turns.values()].some((turn) => turn.status === "inProgress")
    )
      throw new Error("Chat busy");
    const context = { version: project.version, workspace: project.workspace };
    chat.busy = true;
    chat.check = { ...context, status: "pending" };
    desktop.invalidate();
    const current = () => !scope.signal.revoked && chats.get(chatId) === chat;
    try {
      const link =
        chat.link ??
        (await connect(chat, scope, current, undefined, desktop.selectedModel(chatId)?.id));
      if (!link.port.check) throw new Error("Missing self-check");
      const checking = link.port.check();
      const release = desktop.own(scope, () => checking.catch(() => {}));
      await checking.finally(release);
      if (!current() || chat.link !== link) throw new Error("Stale self-check");
      chat.check = { ...context, status: "ready" };
    } catch (error) {
      const refusal = project.refusal(error);
      chat.check = { ...context, status: "failed", ...(refusal && { refusal }) };
      const link = chat.link;
      link?.lose(false);
      await link?.port.close();
    } finally {
      chat.busy = false;
      if (current()) {
        advance(chat);
        desktop.invalidate();
      }
    }
  }

  async function send(scope: Scope, text: string, authorized: () => boolean) {
    const { chatId } = scope;
    if (
      !authorized() ||
      !desktop.current(scope) ||
      !canSend(chatId) ||
      typeof text !== "string" ||
      text.length > maxMessageLength ||
      !text.trim()
    )
      throw new Error("Message denied");
    const context = desktop.contextScope(chatId);
    const chat = get(context);
    if (
      chat.busy ||
      chat.queue.snapshot().closing ||
      chat.queue.snapshot().entries.length ||
      chat.stop ||
      (project && (chat.check?.status !== "ready" || !chat.link)) ||
      (chat.thread && chat.availability !== "connected") ||
      [...chat.turns.values()].some(({ status }) => status === "inProgress")
    )
      throw new Error("Chat unavailable");
    const selection = desktop.selectedModel(chatId);
    chat.busy = true;
    try {
      chat.buffered = { events: [], textLength: 0 };
      const permitted = () =>
        authorized() &&
        !context.signal.revoked &&
        !chat.queue.snapshot().closing &&
        canSend(chatId);
      const link = chat.link ?? (await connect(chat, context, permitted, undefined, selection?.id));
      const connected = () => !context.signal.revoked && chat.link === link;
      if (!permitted() || !connected()) throw new Error("Chat unavailable");
      const turn = await link.port.startTurn(text, () => permitted() && connected(), selection);
      if (!connected() || !chat.buffered || chat.turns.has(turn.id))
        throw new Error("Turn unavailable");
      chat.partial ||= turn.partial === true;
      // Early messages must reconcile before applying a terminal RPC result.
      mergeTurn(chat, { ...turn, status: "inProgress" });
      for (const event of chat.buffered.events) apply(chat, event, turn.id);
      mergeTurn(chat, turn);
      if (chat.turns.get(turn.id)?.status === "inProgress")
        chat.queue.attachTurn({ connection: link, threadId: link.port.threadId }, turn.id);
      desktop.renameChat(chatId, text, true);
      return turn.id;
    } finally {
      chat.buffered = undefined;
      chat.busy = false;
      desktop.invalidate();
    }
  }

  function ready(chat: Chat) {
    const { chatId, signal } = chat.context;
    return (
      !signal.revoked &&
      chats.get(chatId) === chat &&
      !chat.busy &&
      chat.link !== undefined &&
      chat.availability === "connected" &&
      (!project || chat.check?.status === "ready") &&
      canSend(chatId) &&
      desktop.current(desktop.scope(chatId)) &&
      chat.targets.length > 0
    );
  }

  function finishStop(chat: Chat) {
    if (chat.stop && chat.queue.stopped(chat.stop)) chat.stop = undefined;
  }

  function interrupt(chat: Chat, link: Link, turnId: string, authorized = () => true) {
    const current = () =>
      authorized() &&
      !chat.context.signal.revoked &&
      chat.link === link &&
      chat.queue.snapshot().turn?.turnId === turnId;
    return link.port.interrupt(link.port.threadId, turnId, current).catch(() => {
      if (current()) {
        link.lose();
        link.port.close().catch(() => {});
      }
    });
  }

  function advance(chat: Chat) {
    const { queue, link } = chat;
    const { turn } = queue.snapshot();
    if (turn) {
      const status = chat.turns.get(turn.turnId)?.status;
      if (status && status !== "inProgress") queue.finish(turn, status);
    }
    finishStop(chat);
    if (!link || !queue.snapshot().entries.length || !ready(chat)) return;
    const next = queue.begin({ connection: link, threadId: link.port.threadId });
    if (!next) return;
    if (next.attempt) {
      chat.error = undefined;
      deliver(chat, link, next.attempt).catch(() => {
        if (chat.context.signal.revoked) return;
        queue.settle(next.attempt, { status: "unknown" });
        link.lose();
        link.port.close().catch(() => {});
      });
    } else {
      chat.error = next.error;
      queue.fail();
    }
  }

  function recordInput(chat: Chat, turn: Turn, attempt: Attempt) {
    desktop.renameChat(chat.context.chatId, attempt.messages[0]!.text, true);
    turn.localInput = true;
    for (const [id, item] of turn.items) {
      if (item.role !== "assistant" || item.complete) continue;
      const prior = [...turn.continuations].find(([, part]) => part.id === id);
      turn.continuations.set(prior?.[0] ?? id, {
        id: nextId(),
        prefix: (prior?.[1].prefix ?? "") + item.text,
      });
      turn.items.set(id, { ...item, complete: true });
    }
    for (const { id, text } of attempt.messages) {
      if (turn.items.size >= maxItems) {
        const oldest = turn.items.keys().next().value;
        if (oldest !== undefined) turn.items.delete(oldest);
        chat.partial = true;
      }
      turn.items.set(id, { id, text, role: "user", complete: true });
    }
  }

  async function deliver(chat: Chat, link: Link, attempt: Attempt) {
    const { context, queue } = chat;
    const scope = desktop.scope(context.chatId);
    const selection = desktop.selectedModel(context.chatId);
    const { attemptId, turn } = attempt;
    const messages = attempt.messages.map((m) => m.text);
    const input: AgentInput = turn
      ? { kind: "steer", attemptId, messages, expectedTurnId: turn.turnId }
      : { kind: "start", attemptId, messages, ...(selection && { selection }) };
    const current = () =>
      ready(chat) &&
      chat.link === link &&
      desktop.current(scope) &&
      queue.canWrite(attempt, { connection: link, threadId: link.port.threadId });
    let paused = false;
    let result: InputDelivery;
    try {
      result = await link.port.deliver(input, () => {
        if (!current()) {
          paused = true;
          return false;
        }
        if (turn) desktop.cancelApprovals(context.chatId);
        if (!current()) {
          paused = true;
          return false;
        }
        chat.buffered = { events: [], textLength: 0 };
        return true;
      });
    } catch {
      result = chat.buffered ? { status: "unknown" } : { status: "unsent", reason: "unavailable" };
    }
    if (context.signal.revoked || queue.snapshot().attempt !== attempt) return;
    const events = chat.buffered?.events ?? [];
    chat.buffered = undefined;
    let id = turn?.turnId;
    if (result.status === "accepted") {
      if (!turn && "turn" in result && !chat.turns.has(result.turn.id)) {
        id = result.turn.id;
        mergeTurn(chat, { id, status: "inProgress", messages: [] });
      } else if (!turn || !("turnId" in result) || result.turnId !== id) {
        result = { status: "unknown" };
      }
    }
    if (result.status === "accepted" && id) {
      queue.settle(attempt, { status: "accepted", turnId: id });
      recordInput(chat, chat.turns.get(id)!, attempt);
    } else if (result.status === "unsent") {
      const ended =
        turn &&
        (result.reason === "ended" ||
          (result.reason === "stale" && queue.snapshot().turn !== turn));
      queue.settle(attempt, {
        status: "unsent",
        reason: ended ? "ended" : paused ? "paused" : "error",
      });
    } else queue.settle(attempt, { status: "unknown" });
    if (id) {
      for (const event of events) apply(chat, event, id);
      if (result.status === "accepted" && "turn" in result) {
        chat.partial ||= result.turn.partial === true;
        mergeTurn(chat, result.turn);
      }
      const active = queue.snapshot().turn;
      if (chat.link !== link) {
        if (active) queue.finish(active, "failed");
        const history = chat.turns.get(id)!;
        if (history.status === "inProgress") history.status = "interrupted";
      } else if (!turn && chat.stop && chat.turns.get(id)?.status === "inProgress") {
        interrupt(chat, link, id).catch(() => {});
      }
    }
    advance(chat);
    if (project && !chat.link && !chat.busy) void checkChat(context.chatId).catch(() => {});
    desktop.invalidate();
  }

  function queue(chatId: ChatId) {
    const chat = get(desktop.contextScope(chatId));
    const model = chat.queue;
    function change<T>(action: () => T) {
      if (chat.context.signal.revoked) throw new Error("Chat unavailable");
      const result = action();
      if (!model.snapshot().entries.length) chat.error = undefined;
      advance(chat);
      desktop.invalidate();
      return result;
    }
    return {
      view(): QueueView {
        const {
          entries,
          token,
          attempt,
          turn,
          editing,
          awaitingEnd,
          stopping,
          manual,
          changedTargets,
          failed,
          closing,
        } = model.snapshot();
        const available = ready(chat);
        return {
          entries,
          token,
          requestId: chat.requestId,
          attempt: attempt
            ? { id: attempt.attemptId, kind: attempt.turn ? "steer" : "start" }
            : null,
          editing: editing ?? null,
          error: chat.error ?? null,
          ready: available,
          awaitingEnd,
          stopping,
          manual,
          changedTargets,
          failed,
          closing,
          canStop: !stopping && !!(turn || attempt),
          canResume:
            available &&
            (manual || changedTargets || failed) &&
            !stopping &&
            !closing &&
            !editing &&
            entries.length > 0 &&
            !entries.some((entry) => entry.status === "unknown"),
        };
      },
      snapshot: () => ({ ...model.snapshot(), error: chat.error, ready: ready(chat) }),
      enqueue(text: string): ReturnType<Queue["enqueue"]> {
        if (!ready(chat) || typeof text !== "string") return { error: "Чат не готов к отправке." };
        return change(() => model.enqueue(text));
      },
      beginEdit: (id: string, document: object) => change(() => model.beginEdit(id, document)),
      save: (token: Parameters<Queue["save"]>[0], text: string) =>
        change(() => model.save(token, text)),
      cancel: (token: Parameters<Queue["cancel"]>[0]) => change(() => model.cancel(token)),
      revoke: (document: object) => change(() => model.revoke(document)),
      remove: (id: string) => change(() => model.remove(id)),
      retry: (id: string) => change(() => model.retry(id)),
      resume: () => change(() => model.resume(ready(chat))),
      setClosing(closing: boolean) {
        change(() => model.setClosing(closing));
        const state = model.snapshot();
        return {
          active: !!(chat.buffered || state.attempt || state.stopping || state.turn),
          messages: state.entries.length,
        };
      },
      stop() {
        return change(() => {
          const token = model.stop();
          if (!token) return false;
          chat.stop = token;
          desktop.cancelApprovals(chatId);
          const { turn } = model.snapshot();
          if (chat.link && turn) interrupt(chat, chat.link, turn.turnId).catch(() => {});
          return true;
        });
      },
    };
  }

  function queueCommand(
    chatId: ChatId,
    command: QueueCommand,
    document: object,
  ): QueueReply | undefined {
    const chat = chats.get(chatId);
    if (!chat || chat.context.signal.revoked) return;
    const actions = queue(chatId);
    if (command.kind === "enqueue") {
      const { requestId, text } = command;
      const previous = chat.receipt;
      if (previous?.requestId === requestId)
        return previous.text === text ? previous.reply : undefined;
      if (requestId !== chat.requestId || chat.queue.snapshot().closing) return;
      // Consume the slot before enqueue can synchronously invalidate the session.
      chat.requestId = nextId();
      const result = actions.enqueue(text);
      const reply = result.message ? { messageId: result.message.id } : { error: result.error };
      chat.receipt = { requestId, text, reply };
      if (result.error && !ready(chat)) desktop.invalidate();
      return reply;
    }
    const { token, edit } = chat.queue.snapshot();
    if (command.token !== token) return;
    const applied = { applied: true } as const;
    switch (command.kind) {
      case "edit":
        return actions.beginEdit(command.id, document) && applied;
      case "save":
      case "cancel": {
        if (!edit || edit.document !== document || edit.id !== command.id) return;
        if (command.kind === "cancel") actions.cancel(edit);
        else {
          const error = actions.save(edit, command.text);
          if (error) return { error };
        }
        return applied;
      }
      case "remove":
        return actions.remove(command.id) ? applied : undefined;
      case "retry":
        return actions.retry(command.id) ? applied : undefined;
      case "stop":
        return actions.stop() ? applied : undefined;
      case "resume":
        return actions.view().canResume && actions.resume() ? applied : undefined;
    }
  }

  return {
    queue,
    queueCommand,
    revokeDocument(document: object) {
      for (const [id, chat] of chats)
        if (!chat.context.signal.revoked && chat.queue.snapshot().edit?.document === document)
          queue(id).revoke(document);
    },
    snapshot,
    ...(project && { checkChat }),
    async listChats() {
      return desktop.snapshot().chats.map(({ id, title }) => ({ id, title }));
    },
    async sendMessage(chatId: ChatId, text: string, authorized = () => true) {
      return send(desktop.scope(chatId), text, authorized);
    },
    sendSelection(scope: Scope, selection: ResultDisclosure, authorized: () => boolean) {
      return send(scope, JSON.stringify(selection), () => authorized() && desktop.current(scope));
    },
    async interrupt(chatId: ChatId, turnId: TurnId, authorized = () => true) {
      const scope = desktop.contextScope(chatId);
      const chat = chats.get(chatId);
      const link = chat?.link;
      if (
        !authorized() ||
        scope.signal.revoked ||
        !link ||
        chat.availability !== "connected" ||
        chat.turns.get(turnId)?.status !== "inProgress"
      )
        throw new Error("Turn unavailable");
      if (chat.queue.snapshot().turn?.turnId !== turnId || chat.stop) return;
      chat.stop = chat.queue.stop();
      desktop.cancelApprovals(chatId);
      await interrupt(chat, link, turnId, authorized);
    },
    async resume(chatId: ChatId, authorized = () => true) {
      const context = desktop.contextScope(chatId);
      if (!authorized() || context.signal.revoked) {
        throw new Error("Chat unavailable");
      }
      const chat = get(context);
      if (chat.busy || chat.queue.snapshot().attempt) throw new Error("Chat busy");
      if (!chat.link && chat.thread && !chat.thread.ephemeral) {
        chat.busy = true;
        chat.buffered = { events: [], textLength: 0 };
        let link: Link | undefined;
        try {
          link = await connect(
            chat,
            context,
            () => authorized() && !context.signal.revoked,
            chat.thread.id,
          );
          const current = () => authorized() && !context.signal.revoked && chat.link === link;
          const saved = await link.port.restore?.(current);
          if (!saved || !current() || !chat.buffered) throw new Error("History unavailable");
          chat.turns.clear();
          chat.partial = saved.partial;
          for (const turn of saved.turns) mergeTurn(chat, turn, true);
          for (const event of chat.buffered.events) apply(chat, event);
          chat.availability = "connected";
          for (const [id, turn] of chat.turns)
            if (turn.status === "inProgress")
              chat.queue.attachTurn({ connection: link, threadId: link.port.threadId }, id);
        } catch {
          link?.lose();
          chat.availability = "unavailable";
          await link?.port.close();
        } finally {
          chat.buffered = undefined;
          chat.busy = false;
          desktop.invalidate();
        }
      }
      return snapshot(chatId)!;
    },
  };
}
