import { desktopApproval } from "./desktop-approval";
import { createAgentSessions, type AgentEvent } from "../../src/application/agent/session";
import { observeSshAliases } from "../../src/host/ssh/import";
import { EventEmitter } from "node:events";
import { app } from "electron";
import { createSession } from "../../src/application/session";
import type { SessionView } from "../../src/contracts/session";
import { attachSession } from "../../src/main/ipc";
import { guardQuit, openWindow, prepareDesktop } from "../../src/main/window";
import { targets } from "./session";

const changes = new EventEmitter();
const importing = process.env.SD_DESKTOP_TEST_IMPORT === "1";
const session = createSession(
  importing ? { status: "loading", revision: 0, targets: [] } : targets,
  "local",
  undefined,
  importing
    ? {
        grants: [],
        resolve: async () => {
          throw new Error("The import fixture does not resolve sudo endpoints");
        },
        save: () => {},
        report: () => {},
      }
    : undefined,
);
const models = [
  {
    id: "fixture",
    displayName: "Fixture",
    isDefault: false,
    levels: ["low", "medium", "high"],
    recommended: "low",
  },
  {
    id: "astra",
    displayName: "Astra",
    isDefault: true,
    levels: ["high", "xhigh"],
    recommended: "xhigh",
  },
];
let emptyCatalog = false;
let modelRetry:
  | { promise: Promise<typeof models>; resolve(value: typeof models): void }
  | undefined;
const aliases = importing
  ? observeSshAliases(app.getPath("home"), session.updateTargets)
  : undefined;
const nextReplies = new Map<string, readonly string[]>();
const diagnosticAliases = new Map<string, readonly string[]>();
const firstRead = Promise.withResolvers<void>();
const entered = Promise.withResolvers<void>();
let holdNext = false;
const release = Promise.withResolvers<SessionView>();
const liveResources = new Set<string>();
const releasedResources: string[] = [];
let closing: Promise<void>;
let approvals: Awaited<ReturnType<typeof desktopApproval>>;
let agent: ReturnType<typeof createAgentSessions>;
let clock = Date.now;
const now = () => clock();

function snapshot(): SessionView {
  const current = session.snapshot();
  return {
    ...current,
    targetImport: current.targetImport ?? {
      revision: 0,
      status: "ready",
      servers: targets.map(({ id, alias }) => ({ id, label: alias, system: false, docker: false })),
    },
    chats: current.chats.map((chat) => {
      const view = agent.snapshot(chat.id);
      return {
        ...chat,
        ...(view && { agent: view, queue: agent.queue(chat.id).view() }),
      };
    }),
  };
}

const holdTurns = new Set<string>();
const listeners = new Map<string, (event: AgentEvent) => void>();
const controls = {
  holdTurn(id: string) {
    holdTurns.add(id);
  },
  appendReply(chatId: string, text: string) {
    const turn = agent.snapshot(chatId)!.turns.at(-1)!;
    listeners.get(chatId)!({
      threadId: "thread-" + chatId,
      kind: "item",
      turnId: turn.id,
      item: { id: crypto.randomUUID(), role: "assistant", text, complete: true },
    });
  },
  finishTurn(chatId: string, status: "completed" | "failed" = "completed") {
    const turn = agent.snapshot(chatId)!.turns.at(-1)!;
    listeners.get(chatId)!({
      threadId: "thread-" + chatId,
      kind: "turn",
      turn: { ...turn, status },
    });
  },
  terminal(chatId: string, serverId: string) {
    session.terminal
      .begin(session.scope(chatId), serverId, "ssh")
      ?.sent({ kind: "ssh", command: "exec hostname" });
  },
  async refreshTargets() {
    await aliases?.refresh();
  },
  replyOnce(chatId: string, replies: readonly string[]) {
    nextReplies.set(chatId, replies);
  },
  diagnosticAliases(chatId: string) {
    return diagnosticAliases.get(chatId);
  },
  setClock(ms: number) {
    clock = () => ms;
  },
  approval() {
    return approvals.controls;
  },
  waitForFirstRead() {
    return firstRead.promise;
  },
  holdNextRead() {
    holdNext = true;
  },
  waitForHeldRead() {
    return entered.promise;
  },
  releaseRead(inflateRevision = true) {
    const current = snapshot();
    release.resolve({ ...current, revision: current.revision + Number(inflateRevision) });
  },
  holdModelRetry() {
    emptyCatalog = true;
    modelRetry = Promise.withResolvers<typeof models>();
  },
  releaseModelRetry() {
    modelRetry?.resolve(models);
    modelRetry = undefined;
  },
  emitChange() {
    changes.emit("change");
  },
  listenerCount() {
    return changes.listenerCount("change");
  },
  ownResource(chatId: string, resource: string) {
    const scope = session.scope(chatId);
    liveResources.add(resource);
    session.own(scope, () => {
      releasedResources.push(resource);
      liveResources.delete(resource);
      return Promise.resolve();
    });
  },
  resources() {
    return { released: [...releasedResources].sort(), live: [...liveResources].sort() };
  },
  requestContainer(chatId: string, serverId: string, containerId: string) {
    return session.requestContainer(session.scope(chatId), serverId, containerId);
  },
  waitForClosedSession() {
    return closing;
  },
};

declare global {
  var desktopTest: typeof controls;
}

prepareDesktop();
app.on("window-all-closed", () => {
  // Keep the process available to Playwright for assertions after window closure.
});
globalThis.desktopTest = controls;

app
  .whenReady()
  .then(async () => {
    approvals = await desktopApproval(session, app.getPath("userData"), now);
    agent = createAgentSessions(
      session,
      (scope) => {
        const closed = Promise.withResolvers<void>();
        return Promise.resolve({
          threadId: `thread-${scope.chatId}`,
          ephemeral: true,
          closed: closed.promise,
          async close() {
            closed.resolve();
          },
          onEvent(listener) {
            listeners.set(scope.chatId, listener);
            return () => {
              listeners.delete(scope.chatId);
            };
          },
          async interrupt() {},
          fitsInput: () => true,
          async deliver(input, beforeWrite) {
            if (input.kind !== "start") return { status: "unsent", reason: "ended" };
            if (!beforeWrite()) return { status: "unsent", reason: "revoked" };
            const turn = await this.startTurn(input.messages.join(" "), () => true);
            return { status: "accepted", turn };
          },
          async startTurn(text, authorized) {
            if (!authorized()) throw new Error("Fixture turn denied");
            if (importing) diagnosticAliases.set(scope.chatId, session.selectedAliases(scope));
            const id = crypto.randomUUID();
            const replies = nextReplies.get(scope.chatId) ?? [];
            nextReplies.delete(scope.chatId);
            return {
              id,
              status: holdTurns.delete(scope.chatId) ? "inProgress" : "completed",
              messages: [
                { id: `${id}-user`, role: "user", text, complete: true },
                ...replies.map((reply, index) => ({
                  id: `${id}-reply-${index}`,
                  role: "assistant" as const,
                  text: reply,
                  complete: true,
                })),
              ],
            };
          },
        });
      },
      (chatId) =>
        session.snapshot().chats.some((chat) => chat.id === chatId && chat.serverIds.length > 0),
    );
    const win = openWindow();
    closing = attachSession(win, session, {
      async listModels() {
        if (emptyCatalog) {
          emptyCatalog = false;
          return [];
        }
        return modelRetry?.promise ?? models;
      },
      approval: approvals.prompts,
      agent,
      readSession: async () => {
        firstRead.resolve();
        if (!holdNext) return snapshot();
        holdNext = false;
        entered.resolve();
        return release.promise;
      },
      onSessionChange(callback) {
        const unsubscribe = session.onChange(callback);
        changes.on("change", callback);
        return () => {
          changes.off("change", callback);
          unsubscribe();
        };
      },
    });
    const allowQuit = guardQuit(win);
    const stopImport = () => {
      aliases?.close();
      allowQuit();
    };
    void closing.then(stopImport, stopImport);
    await win.loadURL("app://ide/index.html");
  })
  .catch((error: unknown) => {
    console.error(error);
    app.exit(1);
  });
