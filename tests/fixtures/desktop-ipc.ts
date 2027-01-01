import { EventEmitter } from "node:events";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { expect, onTestFinished, vi } from "vitest";
import { sessionChannels, type SessionView } from "../../src/contracts/session";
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
export const view = { sessionId: "test-session", revision: 0, chats: [] };
export const denied = { ok: false, code: "DENIED" };
export const accepted = { ok: true };
export const snapshot = { ok: true, value: view };

export function frame(routingId: number, parent: object | null = null) {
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

export function setup(
  agent?: Parameters<typeof registerIpc>[0]["agent"],
  listModels?: Parameters<typeof registerIpc>[0]["listModels"],
) {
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
    updateModels: vi.fn(),
    setModel: vi.fn(),
    setServers: vi.fn(),
    applyServers: vi.fn<NonNullable<Parameters<typeof registerIpc>[0]["actions"]["applyServers"]>>(
      async () => {},
    ),
    decideContainer: vi.fn(),
    renameChat: vi.fn(),
    closeChat: vi.fn(() => Promise.resolve()),
  };
  const services = {
    webContents: contents as unknown as WebContents,
    actions,
    ...(agent && { agent }),
    ...(listModels && { listModels }),
    readSession: vi.fn(async (): Promise<SessionView> => view),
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
    hasHandler: (channel: string) => handlers.has(channel),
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
