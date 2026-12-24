import { expect, it, vi } from "vitest";
import {
  createAgentSessions,
  type AgentConnection,
  type AgentEvent,
} from "../../src/application/agent/session";
import { createSession } from "../../src/application/session";
import type { AgentTurn } from "../../src/contracts/agent";
import { restoreCodexHistory } from "../../src/host/codex/history";

const active: AgentTurn = { id: "turn", status: "inProgress", messages: [] };
const message = { id: "item", role: "assistant", text: "ответ", complete: true } as const;

function peer(threadId = "thread", ephemeral = false) {
  const stopped = Promise.withResolvers<void>();
  const start = Promise.withResolvers<AgentTurn>();
  const restoring = Promise.withResolvers<{ turns: readonly AgentTurn[]; partial: boolean }>();
  let emit = (_event: AgentEvent) => {};
  const interrupt = vi.fn(async (_thread: string, _turn: string) => {});
  const port = {
    threadId,
    ephemeral,
    closed: stopped.promise,
    close: async () => stopped.resolve(),
    startTurn: vi.fn(() => start.promise),
    interrupt,
    restore: vi.fn((_authorized: () => boolean) => restoring.promise),
    onEvent(listener) {
      emit = listener;
      return () => {};
    },
  } satisfies AgentConnection;
  return { port, start, restoring, emit: (event: AgentEvent) => emit(event) };
}

it("reconciles events preceding turn start and reconnect", async () => {
  const desktop = createSession([], "fixture");
  const chat = desktop.openChat("A");
  const other = desktop.openChat("B");
  const initial = peer();
  const recovered = peer();
  const temporary = peer("temporary", true);
  const open = vi
    .fn()
    .mockResolvedValueOnce(initial.port)
    .mockResolvedValueOnce(temporary.port)
    .mockResolvedValueOnce(recovered.port);
  const sessions = createAgentSessions(desktop, open);
  const send = sessions.sendMessage(chat, "test");
  await vi.waitFor(() => expect(initial.port.startTurn).toHaveBeenCalledOnce());
  const delta = {
    kind: "delta",
    threadId: "thread",
    turnId: "turn",
    itemId: "item",
    text: "от",
  } as const;
  const completion = { kind: "item", threadId: "thread", turnId: "turn", item: message } as const;
  initial.emit({ kind: "turn", threadId: "thread", turn: active });
  initial.emit(delta);
  initial.emit({ ...delta, text: "вет" });
  initial.emit(completion);
  initial.emit(completion);
  initial.emit({ kind: "turn", threadId: "thread", turn: { ...active, status: "failed" } });
  initial.start.resolve(active);
  expect(await send).toBe("turn");
  expect(sessions.snapshot(chat)?.turns).toEqual([
    { ...active, status: "failed", messages: [message] },
  ]);

  initial.port.startTurn.mockResolvedValueOnce({ ...active, id: "second" });
  await sessions.sendMessage(chat, "next");
  await sessions.interrupt(chat, "second");
  expect(initial.port.interrupt).toHaveBeenCalledWith("thread", "second", expect.any(Function));
  expect(sessions.snapshot(chat)?.turns.at(-1)?.status).toBe("inProgress");
  temporary.start.resolve(active);
  await sessions.sendMessage(other, "test");
  await temporary.port.close();
  expect((await sessions.resume(other)).availability).toBe("unavailable");
  await initial.port.close();
  const saved = Promise.withResolvers<unknown>();
  const known = { threadId: "thread", profileId: "fixture-profile", chatId: chat };
  const source = {
    metadata: () => ({ ...known, mode: "diagnostic" as const, ephemeral: false }),
    verify: async () => true,
    resume: vi.fn(() => saved.promise),
  };
  recovered.port.restore.mockImplementation((authorized) =>
    restoreCodexHistory(source, known, authorized),
  );
  const resume = sessions.resume(chat);
  await vi.waitFor(() => expect(source.resume).toHaveBeenCalledExactlyOnceWith("thread"));
  expect(sessions.snapshot(chat)?.partial).toBe(true);
  recovered.emit(delta);
  recovered.emit({
    kind: "turn",
    threadId: "thread",
    turn: { ...active, id: "second", messages: [{ ...message, text: "A", complete: false }] },
  });
  recovered.emit({ ...delta, turnId: "second", text: "B" });
  saved.resolve({
    thread: {
      id: "thread",
      ephemeral: false,
      turns: [
        {
          ...active,
          status: "completed",
          itemsView: "full",
          items: [{ type: "agentMessage", id: "item", text: "ответ" }],
        },
        {
          ...active,
          id: "second",
          itemsView: "full",
          items: [{ type: "agentMessage", id: "item", text: "AB" }],
        },
      ],
    },
  });
  expect((await resume).partial).toBe(true);
  recovered.emit({ ...completion, item: { ...message, text: "", complete: false } });
  initial.emit({ ...completion, turnId: "second", item: { ...message, text: "old" } });
  expect(sessions.snapshot(chat)?.turns.map(({ messages }) => messages[0]?.text)).toEqual([
    "ответ",
    "AB",
  ]);
  recovered.emit({
    kind: "turn",
    threadId: "thread",
    turn: { ...active, id: "second", status: "completed" },
  });
  expect(sessions.snapshot(chat)?.partial).toBe(true);
  recovered.emit({ ...completion, turnId: "second", item: { ...message, text: "ABC" } });
  expect(sessions.snapshot(chat)?.partial).toBe(false);
  expect(sessions.snapshot(chat)?.turns.at(-1)?.messages).toEqual([{ ...message, text: "ABC" }]);
  expect(source.resume).toHaveBeenCalledOnce();
  expect(recovered.port.startTurn).not.toHaveBeenCalled();
  expect(temporary.port.restore).not.toHaveBeenCalled();
});

it("detaches failed recovery before awaiting cleanup", async () => {
  const desktop = createSession([], "fixture");
  const chat = desktop.openChat("A");
  const original = peer();
  const unsupported = peer();
  const closing = Promise.withResolvers<void>();
  unsupported.port.close = vi.fn(() => closing.promise);
  const open = vi.fn().mockResolvedValueOnce(original.port).mockResolvedValueOnce(unsupported.port);
  const sessions = createAgentSessions(desktop, open);
  original.start.resolve({ ...active, status: "completed" });
  await sessions.sendMessage(chat, "fixture");
  await original.port.close();
  const recovery = expect(sessions.resume(chat)).rejects.toThrow("fixture cleanup");
  unsupported.restoring.reject(new Error("unsupported"));
  await vi.waitFor(() => expect(unsupported.port.close).toHaveBeenCalledOnce());
  unsupported.emit({ kind: "item", threadId: "thread", turnId: active.id, item: message });
  expect(sessions.snapshot(chat)).toMatchObject({
    availability: "unavailable",
    turns: [{ messages: [] }],
  });
  closing.reject(new Error("fixture cleanup"));
  await recovery;
  await expect(sessions.sendMessage(chat, "fixture")).rejects.toThrow("Chat unavailable");
  expect(unsupported.port.startTurn).not.toHaveBeenCalled();
});

it.each([
  [129, 1],
  [33, 32_768],
])("disconnects after %i early events of length %i exceed the buffer", async (count, length) => {
  const desktop = createSession([], "fixture");
  const chat = desktop.openChat("A");
  const connection = peer("thread", true);
  const sessions = createAgentSessions(desktop, async () => connection.port);
  const sending = expect(sessions.sendMessage(chat, "fixture")).rejects.toThrow("Turn unavailable");
  await vi.waitFor(() => expect(connection.port.startTurn).toHaveBeenCalledOnce());
  const text = "a".repeat(length);
  for (let index = 0; index < count; index++) {
    connection.emit({ kind: "delta", threadId: "thread", turnId: "turn", itemId: "item", text });
  }
  connection.emit({ kind: "turn", threadId: "thread", turn: { ...active, status: "completed" } });
  connection.start.resolve(active);
  await sending;
  await connection.port.closed;
  expect(sessions.snapshot(chat)).toMatchObject({
    availability: "unavailable",
    partial: true,
    turns: [],
  });
});

it("keeps the old projection when saved resume is unsupported", async () => {
  const desktop = createSession([], "fixture");
  const chat = desktop.openChat("A");
  const original = peer();
  const unsupported = peer();
  const open = vi.fn().mockResolvedValueOnce(original.port).mockResolvedValueOnce(unsupported.port);
  const sessions = createAgentSessions(desktop, open);
  original.start.resolve({ ...active, status: "completed", messages: [message] });
  await sessions.sendMessage(chat, "fixture");
  await original.port.close();
  unsupported.restoring.reject(new Error("unsupported"));
  await expect(sessions.resume(chat)).resolves.toMatchObject({
    availability: "unavailable",
    turns: [{ ...active, status: "completed", messages: [message] }],
  });
  await expect(sessions.sendMessage(chat, "fixture")).rejects.toThrow("Chat unavailable");
  expect(unsupported.port.startTurn).not.toHaveBeenCalled();
  expect(open).toHaveBeenLastCalledWith(desktop.scope(chat), "thread");
});

it("waits for a pending connection to be released when its chat closes", async () => {
  const desktop = createSession([], "fixture");
  const chat = desktop.openChat("A");
  const opening = Promise.withResolvers<AgentConnection>();
  const sessions = createAgentSessions(desktop, () => opening.promise);
  const pending = expect(sessions.sendMessage(chat, "fixture")).rejects.toThrow(
    "Agent connection unavailable",
  );
  const closing = desktop.closeChat(chat);
  const initial = peer();
  opening.resolve(initial.port);
  await Promise.all([pending, closing, initial.port.closed]);
  expect(initial.port.startTurn).not.toHaveBeenCalled();
  expect(sessions.snapshot(chat)).toBeUndefined();
});

it("does not start a diagnostic turn without selected servers or after revocation during open", async () => {
  const desktop = createSession([{ id: "prod", alias: "test-prod" }], "fixture");
  const chatId = desktop.openChat("A");
  const initial = peer();
  const opening = Promise.withResolvers<AgentConnection>();
  const open = vi.fn(() => opening.promise);
  const sessions = createAgentSessions(desktop, open, (id) =>
    desktop.snapshot().chats.some((chat) => chat.id === id && chat.serverIds.length > 0),
  );
  await expect(sessions.sendMessage(chatId, "Проверить")).rejects.toThrow("Message denied");
  expect(open).not.toHaveBeenCalled();

  desktop.setServers(chatId, ["prod"]);
  const sending = sessions.sendMessage(chatId, "Проверить");
  expect(open).toHaveBeenCalledOnce();
  desktop.setServers(chatId, []);
  opening.resolve(initial.port);
  await expect(sending).rejects.toThrow("Agent connection unavailable");
  expect(initial.port.startTurn).not.toHaveBeenCalled();
});

it("opens a fresh diagnostic context on the next explicit send after a server change", async () => {
  const desktop = createSession(
    [
      { id: "prod", alias: "test-prod" },
      { id: "stage", alias: "test-stage" },
    ],
    "fixture",
  );
  const chat = desktop.openChat("A");
  desktop.setServers(chat, ["prod"]);
  const first = peer("first", true);
  const next = peer("next", true);
  first.start.resolve({ ...active, status: "completed", messages: [message] });
  next.start.resolve({ ...active, status: "completed" });
  const open = vi.fn().mockResolvedValueOnce(first.port).mockResolvedValueOnce(next.port);
  const agent = createAgentSessions(desktop, open);
  const oldScope = desktop.scope(chat);
  await agent.sendMessage(chat, "Только prod");

  desktop.setServers(chat, ["prod", "stage"]);
  expect(oldScope.signal.revoked).toBe(true);
  expect(agent.snapshot(chat)).toMatchObject({ availability: "reset", turns: [] });
  await first.port.closed;
  expect(open).toHaveBeenCalledExactlyOnceWith(oldScope, undefined);
  expect((await agent.resume(chat)).availability).toBe("reset");
  expect(open).toHaveBeenCalledOnce();

  const newScope = desktop.scope(chat);
  await expect(agent.sendMessage(chat, "Проверить оба")).resolves.toBe(active.id);
  expect(open).toHaveBeenLastCalledWith(newScope, undefined);
  expect(next.port.startTurn).toHaveBeenCalledExactlyOnceWith(
    "Проверить оба",
    expect.any(Function),
  );
  expect(agent.snapshot(chat)).toMatchObject({
    availability: "connected",
    turns: [{ messages: [] }],
  });
});
