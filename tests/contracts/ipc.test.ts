import { EventEmitter } from "node:events";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { expect, onTestFinished, test, vi } from "vitest";
import { sessionChannels } from "../../src/contracts/session";
import { registerIpc } from "../../src/main/ipc";

type Handler = (event: IpcMainInvokeEvent, payload: unknown, ...extra: unknown[]) => unknown;

const handlers = vi.hoisted(() => new Map<string, Handler>());

vi.mock("electron", () => ({
  ipcMain: {
    handle(channel: string, handler: Handler) {
      if (handlers.has(channel)) throw new Error(`Duplicate IPC handler for ${channel}`);
      handlers.set(channel, handler);
    },
    removeHandler(channel: string) {
      handlers.delete(channel);
    },
  },
}));

const url = "app://ide/index.html";
const version = 1;
const view = { sessionId: "test-session", revision: 0, chats: [] };
const denied = { ok: false, code: "DENIED" };
const accepted = { ok: true };
const snapshot = { ok: true, value: view };

function frame(routingId: number, parent: object | null = null) {
  return {
    url,
    routingId,
    parent,
    processId: 10,
    detached: false,
    isDestroyed: () => false,
    send: vi.fn(),
  };
}

function setup(agent?: Parameters<typeof registerIpc>[0]["agent"]) {
  let destroyed = false;
  const contents = Object.assign(new EventEmitter(), {
    id: 1,
    mainFrame: frame(20),
    getURL: () => url,
    isDestroyed: () => destroyed,
  });
  const changes = new EventEmitter();
  const actions = {
    openChat: vi.fn(() => "chat-id"),
    setServers: vi.fn(),
    decideContainer: vi.fn(),
    closeChat: vi.fn(() => Promise.resolve()),
  };
  const services = {
    webContents: contents as unknown as WebContents,
    actions,
    ...(agent && { agent }),
    readSession: vi.fn(async () => view),
    onSessionChange(callback: () => void) {
      changes.on("change", callback);
      return () => {
        changes.off("change", callback);
      };
    },
  };
  const dispose = registerIpc(services);
  onTestFinished(() => {
    dispose();
    expect(handlers.size).toBe(0);
    expect(contents.eventNames()).toEqual([]);
    expect(changes.listenerCount("change")).toBe(0);
  });

  function invoke(
    port: keyof typeof sessionChannels,
    payload: object,
    senderFrame = contents.mainFrame,
    ...extra: unknown[]
  ) {
    const channel = sessionChannels[port];
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`No IPC handler registered for ${channel}`);
    // Capture the sender frame at dispatch, even if the main frame changes before the reply.
    const event = { sender: contents, senderFrame } as unknown as IpcMainInvokeEvent;
    return Promise.resolve(handler(event, { version, ...payload }, ...extra));
  }

  async function offer(attemptId: string) {
    const reply = (await invoke("bind", { attemptId })) as { pageToken: string };
    expect(reply).toMatchObject({ ok: true, pageToken: expect.any(String) });
    return { attemptId, pageToken: reply.pageToken };
  }

  async function bind(attemptId: string) {
    const pending = await offer(attemptId);
    expect(await invoke("confirm", pending)).toEqual(accepted);
    return { pageToken: pending.pageToken };
  }

  function startNavigation() {
    const { processId, routingId } = contents.mainFrame;
    contents.emit(
      "did-start-navigation",
      {
        url,
        isMainFrame: true,
        isSameDocument: false,
        frameProcessId: processId,
        frameRoutingId: routingId,
        frame: contents.mainFrame,
      },
      url,
      false,
      true,
      processId,
      routingId,
    );
  }

  function cancelNavigation() {
    const { processId, routingId } = contents.mainFrame;
    contents.emit(
      "did-fail-provisional-load",
      {},
      -3,
      "ERR_ABORTED",
      url,
      true,
      processId,
      routingId,
    );
  }

  function commitNavigation() {
    const nextFrame = frame(contents.mainFrame.routingId + 1);
    contents.mainFrame = nextFrame;
    contents.emit(
      "did-frame-navigate",
      {},
      url,
      -1,
      "",
      true,
      nextFrame.processId,
      nextFrame.routingId,
    );
    contents.emit("did-navigate", {}, url, -1, "");
    contents.emit("dom-ready");
  }

  function destroy() {
    destroyed = true;
    contents.emit("destroyed");
  }

  return {
    actions,
    invoke,
    offer,
    bind,
    contents,
    changes,
    readSession: services.readSession,
    startNavigation,
    cancelNavigation,
    commitNavigation,
    destroy,
  };
}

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
      valid: { chatId: "chat-id", serverIds: ["stage"] },
      invalid: [
        { chatId: "chat-id", serverIds: "stage" },
        { chatId: "chat-id", serverIds: [42] },
        { chatId: "", serverIds: ["stage"] },
      ],
      arguments: ["chat-id", ["stage"]],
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
