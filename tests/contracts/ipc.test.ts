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
});

test("chat commands require the current binding and validate their IPC arguments", async () => {
  const { actions, bind, contents, invoke, startNavigation, commitNavigation } = setup();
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
      invalid: [{ title: 42 }, { title: "" }, { title: "x".repeat(16_384) }],
      arguments: ["Diagnostics"],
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

test("development requests use the confirmed document and drop late replies", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const thread = { draftId: "draft", threadId: "dev-thread", base: null, turns: [] };
  const startDevelopment = vi.fn(async () => thread);
  const requestChange = vi.fn(async (_id: string, _text: string, current = () => true) => {
    entered.resolve();
    await release.promise;
    expect(current()).toBe(false);
  });
  const publishDraft = vi.fn(async () => "published" as const);
  const { bind, invoke, startNavigation, commitNavigation, contents } = setup(undefined, {
    startDevelopment,
    requestChange,
    publishDraft,
  });
  const old = await bind("draft-document");
  expect(await invoke("startDevelopment", { ...old, draftId: "../outside" })).toEqual(denied);
  expect(await invoke("startDevelopment", { ...old, draftId: "draft", chatId: "other" })).toEqual(
    denied,
  );
  expect(
    await invoke("startDevelopment", { ...old, draftId: "draft" }, frame(3, contents.mainFrame)),
  ).toEqual(denied);
  expect(startDevelopment).not.toHaveBeenCalled();
  expect(await invoke("startDevelopment", { ...old, draftId: "draft" })).toEqual({
    ok: true,
    value: thread,
  });
  const pending = invoke("requestChange", { ...old, draftId: "draft", text: "change" });
  await entered.promise;
  startNavigation();
  commitNavigation();
  const fresh = await bind("fresh-document");
  release.resolve();
  expect(await pending).toEqual(denied);
  expect(await invoke("publishDraft", { ...old, draftId: "draft", base: null })).toEqual(denied);
  expect(await invoke("publishDraft", { ...fresh, draftId: "draft", base: "invalid" })).toEqual(
    denied,
  );
  expect(publishDraft).not.toHaveBeenCalled();
  expect(await invoke("publishDraft", { ...fresh, draftId: "draft", base: null })).toEqual({
    ok: true,
    value: "published",
  });
});

test("a studio document cannot publish without the working-copy revision", async () => {
  const publishDraft = vi.fn(async () => "published" as const);
  const { bind, invoke } = setup(
    undefined,
    {
      startDevelopment: () => Promise.reject(new Error("Unexpected start")),
      requestChange: () => Promise.reject(new Error("Unexpected change")),
      publishDraft,
    },
    {
      listPlugins: () => Promise.resolve([]),
      editPlugin: () => Promise.reject(new Error("Unexpected edit")),
      readView: () => Promise.reject(new Error("Unexpected read")),
      updateDraft: () => Promise.reject(new Error("Unexpected update")),
    },
  );
  const binding = await bind("studio-document");
  const target = { ...binding, draftId: "draft", base: null };
  expect(await invoke("publishDraft", target)).toEqual(denied);
  expect(await invoke("publishDraftRevision", { ...target, revision: null })).toEqual(denied);
  expect(publishDraft).not.toHaveBeenCalled();
  const revision = "00000000-0000-0000-0000-000000000000";
  expect(await invoke("publishDraftRevision", { ...target, revision })).toEqual({
    ok: true,
    value: "published",
  });
  expect(publishDraft).toHaveBeenCalledExactlyOnceWith(
    "draft",
    null,
    expect.any(Function),
    revision,
  );
});

test("retired database channels and decisions are rejected by the Desktop contract", async () => {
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
  ]) {
    expect(hasHandler(`session:${name}:v1`)).toBe(false);
  }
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
