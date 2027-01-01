import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it, vi, onTestFinished } from "vitest";
import {
  createAgentSessions,
  type AgentConnection,
  type InputDelivery,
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
  const interrupt = vi.fn<AgentConnection["interrupt"]>(async () => {});
  const port = {
    threadId,
    ephemeral,
    closed: stopped.promise,
    close: async () => stopped.resolve(),
    fitsInput: () => true,
    deliver: vi.fn<AgentConnection["deliver"]>(),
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

async function queuedChat() {
  const desktop = createSession([
    { id: "a", alias: "A" },
    { id: "b", alias: "B" },
  ]);
  desktop.updateModels([
    {
      id: "model",
      displayName: "Model",
      levels: ["medium", "high"],
      recommended: "medium",
      isDefault: true,
    },
  ]);
  const id = desktop.openChat("chat");
  desktop.setServers(id, ["a"]);
  const connection = peer("thread", true);
  const replacement = peer("replacement", true);
  const check = vi.fn(async () => {});
  const open = vi
    .fn()
    .mockResolvedValueOnce({ ...connection.port, check })
    .mockResolvedValueOnce({ ...replacement.port, check });
  const sessions = createAgentSessions(desktop, open, () => true, {
    workspace: "/test/workspace",
    version: "0.180.0",
    refusal: () => undefined,
  });
  const queue = sessions.queue(id);
  expect(queue.enqueue("before check").error).toBeTruthy();
  await sessions.checkChat!(id);
  onTestFinished(() => desktop.close());
  const { deliver, interrupt } = connection.port;
  function pending() {
    const result = Promise.withResolvers<InputDelivery>();
    deliver.mockImplementationOnce(() => result.promise);
    return result;
  }
  const complete = () =>
    connection.emit({ threadId: "thread", kind: "turn", turn: { ...active, status: "completed" } });
  const start = async () => {
    const result = pending();
    const message = queue.enqueue("first").message!;
    expect(deliver.mock.calls[0]![1]()).toBe(true);
    result.resolve({ status: "accepted", turn: active });
    await nextTurn();
    return message;
  };
  return {
    desktop,
    id,
    queue,
    deliver,
    interrupt,
    connection,
    replacement,
    check,
    pending,
    complete,
    start,
    sessions,
  };
}

it("keeps original input boundaries between streamed fragments while the next batch is edited", async () => {
  const { queue, deliver, pending, connection, sessions, id } = await queuedChat();
  const first = pending();
  const steer = pending();
  const batch = pending();
  const a = queue.enqueue("same").message!;
  expect(deliver.mock.calls[0]![1]()).toBe(true);
  const b = queue.enqueue("same").message!;
  expect(deliver).toHaveBeenCalledOnce();
  const delta = (text: string) =>
    connection.emit({ kind: "delta", threadId: "thread", turnId: "turn", itemId: "answer", text });
  delta("before");
  first.resolve({ status: "accepted", turn: active });
  await nextTurn();
  expect(deliver.mock.calls[1]![0]).toMatchObject({
    kind: "steer",
    expectedTurnId: "turn",
    messages: ["same"],
  });
  expect(deliver.mock.calls[1]![1]()).toBe(true);
  const c = queue.enqueue("one").message!;
  const d = queue.enqueue("two").message!;
  const e = queue.enqueue("three").message!;
  const edit = queue.beginEdit(d.id, {})!;
  delta(" after");
  steer.resolve({ status: "accepted", turnId: "turn" });
  await nextTurn();
  expect(deliver).toHaveBeenCalledTimes(2);
  queue.save(edit, "one");
  expect(deliver.mock.calls[2]![0].messages).toEqual(["one", "one", "three"]);
  expect(deliver.mock.calls[2]![1]()).toBe(true);
  batch.resolve({ status: "accepted", turnId: "turn" });
  await nextTurn();
  for (let i = 0; i < 2; i++)
    connection.emit({
      kind: "item",
      threadId: "thread",
      turnId: "turn",
      item: { ...message, id: "answer", text: "before after!" },
    });
  const items = sessions.snapshot(id)!.turns[0]!.messages;
  expect(items.map((m) => m.text)).toEqual([
    "same",
    "before",
    "same",
    " after",
    "one",
    "one",
    "three",
    "!",
  ]);
  expect(items.filter((m) => m.role === "user").map((m) => m.id)).toEqual(
    [a, b, c, d, e].map((m) => m.id),
  );
  expect(queue.snapshot().entries).toEqual([]);
});

it.each(["before", "ended", "accepted", "unknown"])(
  "handles turn completion and %s steer outcome",
  async (mode) => {
    const { queue, deliver, pending, start, complete, desktop, id, sessions } = await queuedChat();
    await start();
    const result = pending();
    pending();
    queue.enqueue("follow");
    desktop.setModel(id, "model", "high");
    const [input, write] = deliver.mock.calls[1]!;
    expect(input).not.toHaveProperty("selection");
    if (mode === "before") complete();
    expect(write()).toBe(mode !== "before");
    if (mode !== "before") complete();
    expect(deliver).toHaveBeenCalledTimes(2);
    result.resolve(
      mode === "accepted"
        ? { status: "accepted", turnId: "turn" }
        : mode === "unknown"
          ? { status: "unknown" }
          : { status: "unsent", reason: mode === "before" ? "stale" : "ended" },
    );
    await nextTurn();
    if (mode === "accepted" || mode === "unknown") {
      expect(deliver).toHaveBeenCalledTimes(2);
      expect(sessions.snapshot(id)!.turns[0]!.messages.length).toBe(mode === "accepted" ? 2 : 1);
      if (mode === "unknown") expect(queue.snapshot().entries[0]?.status).toBe("unknown");
    } else {
      expect(deliver).toHaveBeenCalledTimes(3);
      expect(deliver.mock.calls[2]![0]).toMatchObject({
        kind: "start",
        messages: ["follow"],
        selection: { effort: "high" },
      });
    }
  },
);

it.each([true, false])("stops before the turn ID is known (written %s)", async (written) => {
  const { queue, deliver, interrupt, pending, connection, desktop, id } = await queuedChat();
  const result = pending();
  pending();
  queue.enqueue("A");
  const write = deliver.mock.calls[0]![1];
  if (written) expect(write()).toBe(true);
  const request = desktop.requestContainer(desktop.scope(id), "a", "nginx");
  expect(queue.stop()).toBe(true);
  expect(queue.stop()).toBe(false);
  expect(await request).toBe(false);
  queue.enqueue("B");
  if (!written) expect(write()).toBe(false);
  result.resolve(
    written ? { status: "accepted", turn: active } : { status: "unsent", reason: "revoked" },
  );
  await nextTurn();
  if (written) {
    expect(interrupt).toHaveBeenCalledExactlyOnceWith("thread", "turn", expect.any(Function));
    expect(queue.resume()).toBe(false);
    connection.emit({
      kind: "turn",
      threadId: "thread",
      turn: { ...active, status: "interrupted" },
    });
  } else expect(interrupt).not.toHaveBeenCalled();
  expect(queue.snapshot()).toMatchObject({ manual: true, stopping: false });
  expect(deliver).toHaveBeenCalledOnce();
  queue.enqueue("C");
  expect(deliver.mock.calls[1]![0].messages).toEqual(written ? ["B", "C"] : ["A", "B", "C"]);
});

it("retains unknown input across a checked new process and requires individual decisions", async () => {
  const { queue, deliver, connection, replacement, check, pending, id, sessions } =
    await queuedChat();
  queue.setClosing(true);
  const a = queue.enqueue("A").message!;
  const b = queue.enqueue("B").message!;
  const start = pending();
  queue.setClosing(false);
  expect(deliver.mock.calls[0]![1]()).toBe(true);
  await connection.port.close();
  expect(check).toHaveBeenCalledOnce();
  start.resolve({ status: "unknown" });
  await nextTurn();
  expect(check).toHaveBeenCalledTimes(2);
  expect(sessions.snapshot(id)?.check?.status).toBe("ready");
  queue.enqueue("C");
  queue.retry(b.id);
  expect(queue.resume()).toBe(false);
  queue.remove(a.id);
  expect(replacement.port.deliver).not.toHaveBeenCalled();
  replacement.port.deliver.mockImplementationOnce(async (_input, write) => {
    expect(write()).toBe(true);
    return { status: "accepted", turn: active };
  });
  expect(queue.resume()).toBe(true);
  await nextTurn();
  expect(replacement.port.deliver.mock.calls[0]![0].messages).toEqual(["B", "C"]);
  connection.emit({ kind: "turn", threadId: "thread", turn: { ...active, status: "completed" } });
  expect(queue.snapshot().turn?.threadId).toBe("replacement");
});

it("retains the target pause across edits and denies late writes after close", async () => {
  const { queue, desktop, id, deliver, pending, sessions } = await queuedChat();
  const first = pending();
  pending();
  const a = queue.enqueue("A").message!;
  desktop.setServers(id, ["b"]);
  expect(deliver.mock.calls[0]![1]()).toBe(false);
  first.resolve({ status: "unsent", reason: "revoked" });
  await nextTurn();
  const edit = queue.beginEdit(a.id, {})!;
  expect(queue.save(edit, "x".repeat(32769))).toBeTruthy();
  expect(queue.save(edit, "edited")).toBeUndefined();
  queue.enqueue("B");
  expect(deliver).toHaveBeenCalledOnce();
  expect(queue.resume()).toBe(true);
  expect(deliver.mock.calls[1]![0].messages).toEqual(["edited", "B"]);
  await desktop.closeChat(id);
  expect(deliver.mock.calls[1]![1]()).toBe(false);
  expect(sessions.snapshot(id)).toBeUndefined();
});

it("reserves history for an in-flight packet and marks eviction of older turns", async () => {
  const { queue, deliver, connection, sessions, id, start } = await queuedChat();
  await start();
  for (let i = 0; i < 30; i++)
    connection.emit({
      kind: "item",
      threadId: "thread",
      turnId: "turn",
      item: { ...message, id: String(i) },
    });
  const result = Promise.withResolvers<InputDelivery>();
  deliver.mockImplementationOnce(() => result.promise);
  expect(queue.enqueue("last").message).toBeDefined();
  expect(queue.enqueue("overflow").error).toContain("историю");
  expect(deliver.mock.calls[1]![1]()).toBe(true);
  result.resolve({ status: "accepted", turnId: "turn" });
  await nextTurn();
  connection.emit({ kind: "turn", threadId: "thread", turn: { ...active, status: "completed" } });
  for (let i = 0; i < 32; i++) {
    deliver.mockImplementationOnce(async (_input, write) => {
      if (!write()) throw new Error("unexpected refusal");
      return { status: "accepted", turn: { id: String(i), status: "completed", messages: [] } };
    });
    queue.enqueue("new");
    await nextTurn();
  }
  const history = sessions.snapshot(id)!;
  expect(history.partial).toBe(true);
  expect(history.turns).toHaveLength(32);
  expect(history.turns[0]?.id).toBe("0");
});

it("does not retry an interrupt whose reply was lost after document revocation", async () => {
  const { sessions, id, queue, start, interrupt } = await queuedChat();
  await start();
  let bound = true;
  const reply = Promise.withResolvers<void>();
  interrupt.mockImplementationOnce((_thread, _turn, current) => {
    expect(current()).toBe(true);
    return reply.promise;
  });
  const pending = sessions.interrupt(id, "turn", () => bound);
  bound = false;
  reply.reject(new Error("Lost reply"));
  await pending;
  expect(queue.view()).toMatchObject({ stopping: true, canStop: false });
  await sessions.interrupt(id, "turn");
  expect(queue.stop()).toBe(false);
  expect(interrupt).toHaveBeenCalledOnce();
});
