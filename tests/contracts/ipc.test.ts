import {
  createAgentSessions,
  type AgentConnection,
  type InputDelivery,
} from "../../src/application/agent/session";
import { createSession } from "../../src/application/session";
import { targets } from "../fixtures/session";
import { isQueueView } from "../../src/contracts/queue";
import { expect, test, vi } from "vitest";
import { isPromptDecision, isPublishedPrompt } from "../../src/contracts/approval";
import type { registerIpc } from "../../src/main/ipc";
import { accepted, denied, frame, setup, snapshot, view } from "../fixtures/desktop-ipc";

test("agent commands validate the bound document and keep late replies private", async () => {
  const reply = Promise.withResolvers<string>();
  const sendMessage = vi.fn(
    (_chatId: string, _text: string, _current?: () => boolean) => reply.promise,
  );
  const listChats = vi.fn(async () => [{ id: "A", title: "Fixture" }]);
  const { bind, invoke } = setup({
    sendMessage,
    listChats,
    interrupt: async () => {},
    resume: async (chatId) => ({ chatId, availability: "unavailable", partial: true, turns: [] }),
  });
  const first = await bind("first");
  expect(await invoke("sendMessage", { ...first, chatId: "A", text: " " })).toEqual(denied);
  expect(sendMessage).not.toHaveBeenCalled();
  expect(await invoke("listChats", first)).toEqual({
    ok: true,
    value: [{ id: "A", title: "Fixture" }],
  });
  const pending = invoke("sendMessage", { ...first, chatId: "A", text: "fixture" });
  const current = sendMessage.mock.calls[0]?.[2];
  expect(current?.()).toBe(true);
  const second = await bind("second");
  expect(current?.()).toBe(false);
  reply.resolve("turn");
  expect(await pending).toEqual(denied);
  expect(await invoke("resume", { ...second, chatId: "B" })).toEqual({
    ok: true,
    value: { chatId: "B", availability: "unavailable", partial: true, turns: [] },
  });
});

test("rejects sparse, extended and oversized arrays in agent replies", async () => {
  const listChats = vi.fn(async () => [{ id: "A", title: "Fixture" }]);
  const view = { chatId: "A", availability: "connected", partial: false, turns: [] } as const;
  const resume = vi
    .fn<NonNullable<Parameters<typeof registerIpc>[0]["agent"]>["resume"]>()
    .mockResolvedValue(view);
  const { bind, invoke } = setup({
    listChats,
    resume,
    sendMessage: async () => "turn",
    interrupt: async () => {},
  });
  const token = await bind("fixture");
  for (const chats of [
    new Array<{ id: string; title: string }>(3),
    Object.assign([{ id: "A", title: "A" }], { extra: true }),
  ]) {
    listChats.mockResolvedValueOnce(chats);
    expect(await invoke("listChats", token)).toEqual(denied);
  }
  const turn = { id: "turn", status: "completed", messages: [] } as const;
  const message = { id: "item", role: "assistant", text: "fixture", complete: true } as const;
  for (const turns of [
    new Array<typeof turn>(3),
    Object.assign([turn], { extra: true }),
    Array.from({ length: 33 }, () => turn),
    [{ ...turn, messages: new Array<typeof message>(3) }],
    [{ ...turn, messages: Array.from({ length: 33 }, () => message) }],
  ]) {
    resume.mockResolvedValueOnce({ ...view, turns });
    expect(await invoke("resume", { ...token, chatId: "A" })).toEqual(denied);
  }
});

test("reject stale document", async () => {
  const { bind, invoke, contents, startNavigation, cancelNavigation, readSession } = setup();
  const original = await bind("original-preload");
  expect(await invoke("snapshot", original)).toEqual(snapshot);

  const child = frame(30, contents.mainFrame);
  expect(await invoke("snapshot", original, child)).toEqual(denied);

  startNavigation();
  expect(await invoke("snapshot", original)).toEqual(denied);
  expect(await invoke("bind", { attemptId: "while-navigating" })).toEqual(denied);
  cancelNavigation();

  expect(await invoke("snapshot", original)).toEqual(denied);
  expect(readSession).toHaveBeenCalledTimes(1);
  const fresh = await bind("rebind-after-cancel");
  expect(fresh.pageToken).not.toBe(original.pageToken);
  expect(await invoke("snapshot", original)).toEqual(denied);
  expect(await invoke("snapshot", fresh)).toEqual(snapshot);
  expect(readSession).toHaveBeenCalledTimes(2);
  contents.emit("render-process-gone");
  expect(await invoke("decideClose", { ...fresh, id: "old", confirm: true })).toEqual(denied);
  expect(await invoke("snapshot", fresh)).toEqual(denied);
});

test("cancels the bound model request and rejects catalog replies from a replaced document", async () => {
  const models = [
    { id: "sol", displayName: "Sol", isDefault: true, levels: ["medium"], recommended: "medium" },
  ];
  const pending = Promise.withResolvers<readonly (typeof models)[number][]>();
  const list = vi.fn(async (_signal: AbortSignal) => models as readonly (typeof models)[number][]);
  list.mockReturnValueOnce(pending.promise);
  const { actions, bind, invoke, contents } = setup(undefined, list);
  const first = await bind("first");
  const requestId = "models";
  expect(await invoke("listModels", { ...first, requestId: null })).toEqual(denied);
  expect(
    await invoke("listModels", { ...first, requestId }, frame(30, contents.mainFrame)),
  ).toEqual(denied);
  const request = invoke("listModels", { ...first, requestId });
  const signal = list.mock.calls[0]?.[0];
  expect(signal?.aborted).toBe(false);
  expect(await invoke("cancelModels", { ...first, requestId: "other" })).toEqual(accepted);
  expect(signal?.aborted).toBe(false);
  const next = await bind("second");
  expect(signal?.aborted).toBe(true);
  expect(await invoke("cancelModels", { ...first, requestId })).toEqual(denied);
  expect(await invoke("listModels", { ...next, requestId })).toEqual({ ok: true, value: models });
  pending.resolve([]);
  expect(await request).toEqual(denied);
  expect(actions.updateModels).toHaveBeenCalledExactlyOnceWith(models);
});

test("chat commands require the current binding and validate their IPC arguments", async () => {
  const { actions, bind, contents, invoke, startNavigation, commitNavigation } = setup(
    undefined,
    async () => [
      {
        id: "fixture",
        displayName: "Fixture",
        isDefault: true,
        levels: ["medium"],
        recommended: "medium",
      },
    ],
  );
  const oldFrame = contents.mainFrame;
  const stale = await bind("stale");
  startNavigation();
  commitNavigation();
  const current = await bind("current");
  const child = frame(30, contents.mainFrame);
  const cases = [
    {
      port: "openChat",
      valid: { title: "Diagnostics" },
      invalid: [{ title: "Diagnostics", modelId: "fixture" }, { title: 42 }],
      arguments: ["Diagnostics"],
    },
    {
      port: "setModel",
      valid: { chatId: "chat-id", modelId: "fixture", effort: "medium" },
      invalid: [
        { chatId: "chat-id", modelId: "fixture" },
        { chatId: "chat-id", modelId: "fixture", effort: null },
        { chatId: "chat-id", modelId: null, effort: "medium" },
        { chatId: "", modelId: "fixture", effort: "medium" },
      ],
      arguments: ["chat-id", "fixture", "medium"],
    },
    {
      port: "setServers",
      valid: { chatId: "chat-id", serverIds: ["stage"], revision: 5 },
      invalid: [
        { chatId: "chat-id", serverIds: "stage", revision: 5 },
        { chatId: "chat-id", serverIds: [42], revision: 5 },
        { chatId: "", serverIds: ["stage"], revision: 5 },
        { chatId: "chat-id", serverIds: ["stage"], revision: -1 },
        { chatId: "chat-id", serverIds: ["stage"] },
      ],
      arguments: ["chat-id", ["stage"], 5],
    },
    {
      port: "decideContainer",
      valid: { requestId: "request-id", allow: false },
      invalid: [
        { requestId: "request-id", allow: "false" },
        { requestId: 42, allow: false },
      ],
      arguments: ["request-id", false],
    },
    {
      port: "renameChat",
      valid: { chatId: "chat-id", title: "Название" },
      invalid: [
        { chatId: "", title: "x" },
        { chatId: "chat-id", title: " " },
        { chatId: "chat-id", title: "x".repeat(121) },
        { chatId: "chat-id", title: "a\nb" },
      ],
      arguments: ["chat-id", "Название"],
    },
    {
      port: "closeChat",
      valid: { chatId: "chat-id" },
      invalid: [{ chatId: null }, { chatId: "x".repeat(16_384) }],
      arguments: ["chat-id"],
    },
  ] as const;

  for (const { port, valid, invalid, arguments: args } of cases) {
    const request = { ...current, ...valid };
    expect(await invoke(port, { ...stale, ...valid }, oldFrame)).toEqual(denied);
    expect(await invoke(port, { ...stale, ...valid })).toEqual(denied);
    expect(await invoke(port, request, child)).toEqual(denied);
    expect(await invoke(port, { ...request, version: 2 })).toEqual(denied);
    expect(await invoke(port, { ...request, extra: true })).toEqual(denied);
    expect(await invoke(port, request, contents.mainFrame, true)).toEqual(denied);
    for (const bad of invalid) {
      expect(await invoke(port, { ...current, ...bad })).toEqual(denied);
    }
    expect(actions[port]).not.toHaveBeenCalled();

    expect(await invoke(port, request)).toMatchObject(accepted);
    expect(actions[port]).toHaveBeenCalledExactlyOnceWith(...args);
  }
});

test("reject a late confirmation after a same-URL reload", async () => {
  const { offer, invoke, contents, startNavigation, commitNavigation, readSession } = setup();
  const oldFrame = contents.mainFrame;
  const old = await offer("old-preload");
  expect(await invoke("snapshot", { pageToken: old.pageToken })).toEqual(denied);

  startNavigation();
  commitNavigation();
  expect(await invoke("confirm", old, oldFrame)).toEqual(denied);
  expect(await invoke("confirm", old)).toEqual(denied);

  const fresh = await offer("fresh-preload");
  expect(await invoke("confirm", old)).toEqual(denied);
  expect(await invoke("confirm", { ...fresh, attemptId: old.attemptId })).toEqual(denied);
  expect(await invoke("snapshot", { pageToken: fresh.pageToken })).toEqual(denied);
  expect(readSession).not.toHaveBeenCalled();

  expect(await invoke("confirm", fresh)).toEqual(accepted);
  expect(await invoke("snapshot", { pageToken: fresh.pageToken })).toEqual(snapshot);
});

test("withhold a pending snapshot reply after the same URL gets a fresh binding", async () => {
  const { bind, invoke, readSession, startNavigation, commitNavigation } = setup();
  const old = await bind("old-preload");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<typeof view>();
  readSession.mockImplementationOnce(() => {
    entered.resolve();
    return release.promise;
  });

  const pending = invoke("snapshot", old);
  try {
    await entered.promise;
    startNavigation();
    commitNavigation();
    const fresh = await bind("fresh-preload");
    expect(await invoke("snapshot", fresh)).toEqual(snapshot);
  } finally {
    release.resolve(view);
  }
  expect(await pending).toEqual(denied);
});

test("unsubscribe explicitly and revoke subscriptions on navigation and destruction", async () => {
  const { bind, invoke, changes, contents, startNavigation, cancelNavigation, destroy } = setup();
  const old = await bind("old-preload");
  const target = contents.mainFrame;
  expect(await invoke("subscribe", old)).toEqual(accepted);
  expect(changes.listenerCount("change")).toBe(1);
  changes.emit("change");
  expect(target.send).toHaveBeenCalledOnce();

  expect(await invoke("unsubscribe", old)).toEqual(accepted);
  expect(changes.listenerCount("change")).toBe(0);
  expect(await invoke("subscribe", old)).toEqual(accepted);
  expect(changes.listenerCount("change")).toBe(1);

  startNavigation();
  expect(changes.listenerCount("change")).toBe(0);
  changes.emit("change");
  expect(target.send).toHaveBeenCalledOnce();

  cancelNavigation();
  const fresh = await bind("fresh-preload");
  expect(await invoke("subscribe", old)).toEqual(denied);
  expect(await invoke("subscribe", fresh)).toEqual(accepted);
  expect(changes.listenerCount("change")).toBe(1);
  destroy();
  expect(changes.listenerCount("change")).toBe(0);
  expect(contents.eventNames()).toEqual([]);
});

test("retired database and studio channels and decisions are rejected by the Desktop contract", async () => {
  const { bind, invoke, hasHandler } = setup();
  expect(await invoke("snapshot", await bind("legacy-operations"))).toEqual(snapshot);
  for (const name of [
    "connectDb",
    "submitSql",
    "listResults",
    "readResultPage",
    "previewCells",
    "discardPreview",
    "shareCells",
    "listPlugins",
    "editPlugin",
    "readDraft",
    "updateDraft",
    "developPrompt",
    "startDevelopment",
    "requestChange",
    "publishDraftRevision",
    "publishDraft",
  ]) {
    expect(hasHandler(`session:${name}:v1`)).toBe(false);
  }
  expect(isPromptDecision({ kind: "develop" })).toBe(false);
  expect(isPromptDecision({ kind: "beginSqlEdit" })).toBe(false);
  expect(
    isPromptDecision({
      kind: "editSql",
      connectionId: "db:1",
      sql: "SELECT 42",
      delivery: "private",
      note: "",
    }),
  ).toBe(false);
  expect(
    isPublishedPrompt({
      kind: "sql",
      id: "old",
      key: "db:old",
      serverId: "prod",
      connectionId: "db:1",
      destination: { engine: "postgres", service: "postgres", port: 5432, database: "shop" },
      sql: "SELECT 42",
      delivery: "private",
      locks: false,
      note: "",
      develop: true,
      retarget: false,
      editing: false,
    }),
  ).toBe(false);
});

test("server settings validate their document and reject a stale async edit", async () => {
  const { actions, bind, contents, invoke } = setup();
  const first = await bind("settings");
  const settings = {
    chatId: "chat-id",
    serverIds: ["stage"],
    revision: 2,
    importRevision: 1,
    sudo: [{ id: "stage", system: true, docker: false }],
  };
  expect(
    await invoke("applyServers", { ...first, settings }, frame(30, contents.mainFrame)),
  ).toEqual(denied);
  for (const invalid of [
    { ...settings, sudo: [settings.sudo[0], settings.sudo[0]] },
    { ...settings, serverIds: ["stage", "stage"] },
    { ...settings, sudo: [{ ...settings.sudo[0], system: "true" }] },
    { ...settings, importRevision: -1 },
  ]) {
    expect(await invoke("applyServers", { ...first, settings: invalid })).toEqual(denied);
  }
  expect(actions.applyServers).not.toHaveBeenCalled();
  const resumed = Promise.withResolvers<void>();
  const committed = vi.fn();
  actions.applyServers.mockImplementationOnce(async (_settings, current) => {
    await resumed.promise;
    if (current()) committed();
  });
  const pending = invoke("applyServers", { ...first, settings });
  expect(actions.applyServers).toHaveBeenCalledOnce();
  const second = await bind("new-settings");
  resumed.resolve();
  expect(await pending).toEqual(denied);
  expect(committed).not.toHaveBeenCalled();
  expect(await invoke("applyServers", { ...second, settings })).toEqual(accepted);
});

async function queueSession(interrupt: AgentConnection["interrupt"] = async () => {}) {
  const session = createSession(targets, "local");
  const chatId = session.openChat("Новый чат");
  const other = session.openChat("Новый чат");
  session.setServers(chatId, ["prod"]);
  session.setServers(other, ["stage"]);
  const first = Promise.withResolvers<InputDelivery>();
  const second = Promise.withResolvers<InputDelivery>();
  const closed = Promise.withResolvers<void>();
  const deliver = vi
    .fn<AgentConnection["deliver"]>()
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  const agent = createAgentSessions(
    session,
    async () => ({
      threadId: "private-thread",
      ephemeral: true,
      closed: closed.promise,
      close: async () => closed.resolve(),
      fitsInput: () => true,
      deliver,
      check: async () => {},
      onEvent: () => () => {},
      startTurn: async () => {
        throw new Error("Unexpected legacy send");
      },
      interrupt,
    }),
    () => true,
    { workspace: "/test/workspace", version: "0.180.0", refusal: () => undefined },
  );
  await agent.checkChat!(chatId);
  agent.queue(other);
  const { bind, invoke, startNavigation, commitNavigation, readSession, contents } = setup(agent);
  const queue = agent.queue(chatId);
  readSession.mockImplementation(async () => {
    const snapshot = session.snapshot();
    return {
      ...snapshot,
      chats: snapshot.chats.map((chat) => ({
        ...chat,
        agent: agent.snapshot(chat.id)!,
        queue: agent.queue(chat.id).view(),
      })),
    };
  });
  return {
    session,
    chatId,
    other,
    first,
    second,
    deliver,
    bind,
    invoke,
    startNavigation,
    commitNavigation,
    contents,
    agent,
    queue,
  };
}

test("a replacement document can stop the same turn after revocation before write", async () => {
  const drain = Promise.withResolvers<void>();
  const writes = vi.fn();
  const interrupt = vi.fn<AgentConnection["interrupt"]>(async (thread, turn, current) => {
    await drain.promise;
    if (!current()) throw new Error("Revoked before write");
    writes(thread, turn);
  });
  const { session, chatId, first, bind, invoke, startNavigation, commitNavigation, queue } =
    await queueSession(interrupt);
  queue.enqueue("run");
  first.resolve({ status: "accepted", turn: { id: "T", status: "inProgress", messages: [] } });
  await first.promise;
  const old = await bind("old");
  const address = { chatId, turnId: "T" };
  const pending = invoke("interrupt", { ...old, ...address });
  expect(interrupt).toHaveBeenCalledOnce();
  expect(queue.view().stopping).toBe(true);
  startNavigation();
  commitNavigation();
  const fresh = await bind("fresh");
  drain.resolve();
  expect(await pending).toEqual(denied);
  expect(writes).not.toHaveBeenCalled();
  expect(queue.view()).toMatchObject({ stopping: false, canStop: true });
  expect(await invoke("interrupt", { ...old, ...address })).toEqual(denied);
  expect(await invoke("interrupt", { ...fresh, ...address })).toEqual(accepted);
  expect(writes).toHaveBeenCalledExactlyOnceWith("private-thread", "T");
  expect(queue.view()).toMatchObject({ stopping: true, canStop: false });
  await session.close();
});

test("queue receipts survive reload and stale operations cannot affect another attempt", async () => {
  const {
    session,
    chatId,
    other,
    first,
    second,
    deliver,
    bind,
    invoke,
    startNavigation,
    commitNavigation,
    contents,
    agent,
    queue,
  } = await queueSession();
  const old = await bind("old");
  const send = (command: object, grant = old) =>
    invoke("queueCommand", { ...grant, chatId, command });
  const request = { kind: "enqueue", requestId: queue.view().requestId, text: "one" };
  const payload = { ...old, chatId, command: request };
  expect(await invoke("queueCommand", payload, frame(42, contents.mainFrame))).toEqual(denied);
  for (const extra of [
    { threadId: "private-thread" },
    { allow: true },
    { text: " " },
    { text: "x".repeat(32769) },
  ])
    expect(await send({ ...request, ...extra })).toEqual(denied);
  expect(await invoke("queueCommand", { ...payload, chatId: other })).toEqual(denied);
  expect(deliver).not.toHaveBeenCalled();
  const [lost, receipt] = await Promise.all([send(request), send(request)]);
  const sending = queue.view();
  expect(receipt).toEqual({ ok: true, value: { messageId: sending.entries[0]!.id } });
  expect(receipt).toEqual(lost);
  expect(sending).toMatchObject({ attempt: { kind: "start" }, canStop: true });
  expect(isQueueView({ ...sending, attempt: queue.snapshot().attempt })).toBe(false);
  expect(await send({ ...request, text: "two" })).toEqual(denied);
  const next = { ...request, requestId: sending.requestId, text: "two" };
  await send(next);
  const id = queue.view().entries[1]!.id;
  const edit = { kind: "edit", id, token: queue.view().token };
  const applied = { ok: true, value: { applied: true } };
  expect(await send(edit)).toEqual(applied);
  const save = { kind: "save", id, text: "wrong", token: queue.view().token };
  startNavigation();
  commitNavigation();
  const fresh = await bind("fresh");
  expect(await send(save)).toEqual(denied);
  expect(await send(save, fresh)).toEqual(denied);
  expect(await send(next, fresh)).toEqual({ ok: true, value: { messageId: id } });
  expect(await send(request, fresh)).toEqual(denied);
  expect(await invoke("snapshot", fresh)).toMatchObject({
    ok: true,
    value: {
      chats: [
        {
          queue: {
            editing: null,
            entries: [
              { text: "one", status: "sending" },
              { text: "two", status: "waiting" },
            ],
          },
        },
        { id: other },
      ],
    },
  });
  expect(deliver).toHaveBeenCalledTimes(1);
  const waiting = queue.view();
  session.renameChat(chatId, "Вручную");
  first.resolve({ status: "accepted", turn: { id: "T", status: "completed", messages: [] } });
  await first.promise;
  expect(session.snapshot().chats[0]?.title).toBe("Вручную");
  expect(deliver).toHaveBeenCalledTimes(2);
  expect(await send({ ...edit, token: waiting.token }, fresh)).toEqual(denied);
  expect(await send({ ...edit, token: queue.view().token }, fresh)).toEqual(denied);
  expect(await send({ kind: "stop", token: waiting.token }, fresh)).toEqual(denied);
  expect(await send({ kind: "stop", token: queue.view().token }, fresh)).toEqual(applied);
  expect(queue.view()).toMatchObject({ stopping: true, canStop: false });
  second.resolve({ status: "unknown" });
  await second.promise;
  const retry = { kind: "retry", id, token: queue.view().token };
  expect(await send(retry, fresh)).toEqual(applied);
  expect(await send(retry, fresh)).toEqual(denied);
  const resume = { kind: "resume", token: queue.view().token };
  expect(queue.view().canResume).toBe(true);
  const stale = { ...request, requestId: queue.view().requestId };
  session.setServers(chatId, ["stage"]);
  session.setServers(chatId, ["prod"]);
  expect(await send(resume, fresh)).toEqual(denied);
  expect(await send(stale, fresh)).toEqual(denied);
  expect(await send({ kind: "remove", id, token: retry.token }, fresh)).toEqual(denied);
  expect(await send({ kind: "remove", id, token: queue.view().token }, fresh)).toEqual(applied);
  expect(deliver).toHaveBeenCalledTimes(2);
  expect(agent.snapshot(chatId)?.turns[0]?.messages).toEqual([
    { id: sending.entries[0]!.id, text: "one", role: "user", complete: true },
  ]);
  await agent.checkChat!(other);
  const batch = agent.queue(other);
  batch.setClosing(true);
  batch.enqueue("first in batch");
  batch.enqueue("last in batch");
  expect(session.snapshot().chats[1]?.title).toBe("Новый чат");
  deliver.mockResolvedValueOnce({
    status: "accepted",
    turn: { id: "batch", status: "completed", messages: [] },
  });
  batch.setClosing(false);
  await vi.waitFor(() => expect(session.snapshot().chats[1]?.title).toBe("first in batch"));
  await session.close();
});
