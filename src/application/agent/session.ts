import type {
  DiagnosticCheck,
  DiagnosticRefusal,
  AgentMessage,
  AgentSessionView,
  AgentTurn,
  TurnId,
} from "../../contracts/agent.js";
import type { SelectedModel } from "../../contracts/session.js";
import type { ResultDisclosure } from "../../contracts/results.js";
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
  fitsInput(input: AgentInput): boolean;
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
  recovered: boolean;
};

const maxMessageLength: typeof import("../../contracts/agent.js").maxMessageLength = 32_768;
const maxTurns: typeof import("../../contracts/agent.js").maxAgentTurns = 32;
const maxItems: typeof import("../../contracts/agent.js").maxTurnMessages = 32;
const maxEvents = 128;
const maxBufferedText = 1_048_576;

type Link = { port: AgentConnection; lose(notify?: boolean): void };

type Chat = {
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
    turn = { status: value.status, items: new Map(), gaps: new Set(), recovered };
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
  const item = turn.items.get(event.itemId);
  if (turn.status !== "inProgress" || item?.complete) return;
  if (turn.recovered) {
    if (!turn.gaps.has(event.itemId) && turn.gaps.size >= maxItems) chat.partial = true;
    else turn.gaps.add(event.itemId);
    return;
  }
  const text = (item?.text ?? "") + event.text;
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
  desktop.onChange(() => {
    const ids = new Set(desktop.snapshot().chats.map(({ id }) => id));
    for (const id of chats.keys()) {
      if (!ids.has(id)) chats.delete(id);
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
      chat = {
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
      } else {
        apply(chat, event);
        desktop.invalidate();
      }
    });
    if (chat.link !== link) detach();
    function lose(notify = true) {
      if (chat.link !== link) return;
      chat.link = undefined;
      detach();
      if (chat.buffered || [...chat.turns.values()].some(({ status }) => status === "inProgress")) {
        chat.partial = true;
      }
      chat.buffered = undefined;
      chat.availability = connection.ephemeral ? "unavailable" : "disconnected";
      if (project && chat.check?.status === "ready" && !scope.signal.revoked) {
        chat.check = { ...chat.check, status: "failed" };
        for (const turn of chat.turns.values())
          if (turn.status === "inProgress") turn.status = "interrupted";
        if (!chat.busy) checkChat(scope.chatId).catch(() => {});
      }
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
      if (current()) desktop.invalidate();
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
      (project && (chat.check?.status !== "ready" || !chat.link)) ||
      (chat.thread && chat.availability !== "connected") ||
      [...chat.turns.values()].some(({ status }) => status === "inProgress")
    )
      throw new Error("Chat unavailable");
    const selection = desktop.selectedModel(chatId);
    chat.busy = true;
    try {
      chat.buffered = { events: [], textLength: 0 };
      const permitted = () => authorized() && !context.signal.revoked && canSend(chatId);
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
      return turn.id;
    } finally {
      chat.buffered = undefined;
      chat.busy = false;
      desktop.invalidate();
    }
  }

  return {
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
      const current = () =>
        authorized() &&
        !scope.signal.revoked &&
        chat.link === link &&
        chat.turns.get(turnId)?.status === "inProgress";
      await link.port.interrupt(link.port.threadId, turnId, current);
    },
    async resume(chatId: ChatId, authorized = () => true) {
      const context = desktop.contextScope(chatId);
      if (!authorized() || context.signal.revoked) {
        throw new Error("Chat unavailable");
      }
      const chat = get(context);
      if (chat.busy) throw new Error("Chat busy");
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
