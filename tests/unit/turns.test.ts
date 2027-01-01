import { expect, it, vi } from "vitest";
import {
  createAgentSessions,
  type AgentConnection,
  type AgentEvent,
} from "../../src/application/agent/session";
import { createSession } from "../../src/application/session";
import type { AgentTurn } from "../../src/contracts/agent";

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
    fitsInput: () => true,
    deliver: async () => {
      throw new Error("Unexpected packet");
    },
    startTurn: vi.fn<AgentConnection["startTurn"]>(() => start.promise),
    interrupt,
    restore: vi.fn((_authorized: () => boolean) => restoring.promise),
    onEvent(listener) {
      emit = listener;
      return () => {};
    },
  } satisfies AgentConnection;
  return { port, start, restoring, emit: (event: AgentEvent) => emit(event) };
}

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

it("validates the chat pair and captures it before opening the connection", async () => {
  const desktop = createSession([], "fixture", { model: "sol", model_reasoning_effort: "high" });
  const models = [
    {
      id: "sol",
      displayName: "Sol",
      isDefault: false,
      levels: ["medium", "high"],
      recommended: "high",
    },
    {
      id: "astra",
      displayName: "Astra",
      isDefault: true,
      levels: ["high", "xhigh"],
      recommended: "xhigh",
    },
  ];
  desktop.updateModels(models);
  const chatId = desktop.openChat("A");

  expect(() => desktop.setModel(chatId, "outside-catalog", "medium")).toThrow("Unknown model");
  expect(() => desktop.setModel(chatId, "astra", "medium")).toThrow("Unsupported effort");
  expect(() => desktop.setModel("foreign:chat:1", "astra", "high")).toThrow("Unknown chat");
  for (const [setting, id, effort] of [
    ["astra", "astra", "xhigh"],
    [{ model: "astra", model_reasoning_effort: "low" }, "astra", "xhigh"],
    [{ model: "unknown", model_reasoning_effort: "high" }, "sol", "high"],
    [{ model: "", model_reasoning_effort: "low" }, "sol", "medium"],
    [{}, "sol", "medium"],
  ] as const) {
    const configured = createSession([], "configured", setting);
    configured.updateModels(models);
    expect(configured.selectedModel(configured.openChat("Configured"))).toMatchObject({
      id,
      effort,
    });
    await configured.close();
  }
  const connection = peer();
  const opening = Promise.withResolvers<AgentConnection>();
  const open = vi.fn(() => opening.promise);
  const sessions = createAgentSessions(desktop, open);
  const sending = sessions.sendMessage(chatId, "first");
  desktop.setModel(chatId, "astra", "xhigh");
  expect(open).toHaveBeenCalledExactlyOnceWith(
    desktop.contextScope(chatId),
    undefined,
    "sol",
    expect.any(Function),
  );
  opening.resolve(connection.port);
  connection.start.resolve(active);
  await sending;
  expect(connection.port.startTurn).toHaveBeenLastCalledWith(
    "first",
    expect.any(Function),
    expect.objectContaining({ id: "sol", effort: "high" }),
  );
  desktop.setModel(chatId, "sol", "high");
  desktop.setModel(chatId, "astra", "xhigh");
  connection.emit({ kind: "turn", threadId: "thread", turn: { ...active, status: "completed" } });
  connection.port.startTurn.mockResolvedValueOnce({ ...active, id: "second", status: "completed" });
  await sessions.sendMessage(chatId, "next");
  expect(connection.port.startTurn).toHaveBeenLastCalledWith(
    "next",
    expect.any(Function),
    expect.objectContaining({ id: "astra", effort: "xhigh" }),
  );
  expect(open).toHaveBeenCalledOnce();
  const other = desktop.openChat("B");
  expect(desktop.snapshot().chats.map(({ id, model }) => [id, model?.id, model?.effort])).toEqual([
    [chatId, "astra", "xhigh"],
    [other, "sol", "high"],
  ]);
  await desktop.close();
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
  expect(open).toHaveBeenLastCalledWith(
    desktop.contextScope(chat),
    "thread",
    undefined,
    expect.any(Function),
  );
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

it("keeps the diagnostic thread and transcript across selection changes", async () => {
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
  first.start.resolve({ ...active, status: "completed", messages: [message] });
  const open = vi.fn().mockResolvedValue(first.port);
  const agent = createAgentSessions(desktop, open, (id) =>
    desktop.snapshot().chats.some((chat) => chat.id === id && chat.serverIds.length > 0),
  );
  const context = desktop.contextScope(chat);
  await agent.sendMessage(chat, "Только prod");

  desktop.setServers(chat, ["prod", "stage"]);
  desktop.setServers(chat, []);
  expect((await agent.resume(chat)).turns).toMatchObject([{ messages: [message] }]);
  await expect(agent.sendMessage(chat, "Без целей")).rejects.toThrow("Message denied");

  desktop.setServers(chat, ["stage"]);
  first.port.startTurn.mockResolvedValueOnce({ ...active, id: "second", status: "completed" });
  await expect(agent.sendMessage(chat, "Проверить stage")).resolves.toBe("second");
  expect(open).toHaveBeenCalledExactlyOnceWith(context, undefined, undefined, expect.any(Function));
  expect(agent.snapshot(chat)).toMatchObject({
    availability: "connected",
    turns: [{ messages: [message] }, { messages: [] }],
  });
  await desktop.close();
});

it("withholds a queued result disclosure when the original target is replaced", async () => {
  const desktop = createSession([
    { id: "a", alias: "A" },
    { id: "b", alias: "B" },
  ]);
  const chat = desktop.openChat("A");
  desktop.setServers(chat, ["a"]);
  const opening = Promise.withResolvers<AgentConnection>();
  const connection = peer();
  const agent = createAgentSessions(desktop, () => opening.promise);
  const result = expect(
    agent.sendSelection(
      desktop.scope(chat),
      { kind: "disclosure", comment: "", columnIds: [0], rows: [["only A"]], truncated: false },
      () => true,
    ),
  ).rejects.toThrow("Agent connection unavailable");
  desktop.setServers(chat, ["b"]);
  opening.resolve(connection.port);
  await result;
  expect(connection.port.startTurn).not.toHaveBeenCalled();
  await desktop.close();
});
