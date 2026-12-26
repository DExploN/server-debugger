import { operatorTurn } from "./operator-session";
import { desktopApproval } from "./desktop-approval";
import { createAgentSessions } from "../../src/application/agent/session";
import { observeSshAliases } from "../../src/host/ssh/import";
import { EventEmitter } from "node:events";
import { app } from "electron";
import { createSession } from "../../src/application/session";
import type { AuditEntry } from "../../src/contracts/audit";
import type { AgentSessionView } from "../../src/contracts/agent";
import type { SessionView } from "../../src/contracts/session";
import { chatActions } from "../../src/main/chat-actions";
import { createArchiveActions } from "../../src/main/archive";
import { attachSession } from "../../src/main/ipc";
import { openWindow, prepareDesktop } from "../../src/main/window";
import { targets } from "./session";

const changes = new EventEmitter();
const importing = process.env.SD_DESKTOP_TEST_IMPORT === "1";
const session = createSession(
  importing ? { status: "loading", revision: 0, targets: [] } : targets,
  "local",
);
const models = [
  { id: "fixture", displayName: "Fixture", isDefault: true },
  { id: "astra", displayName: "Astra", isDefault: false },
];
session.updateModels(models);
let emptyCatalog = false;
let modelRetry:
  | { promise: Promise<typeof models>; resolve(value: typeof models): void }
  | undefined;
const aliases = importing
  ? observeSshAliases(app.getPath("home"), session.updateTargets)
  : undefined;
const diagnosticAliases = new Map<string, readonly string[]>();
const firstRead = Promise.withResolvers<void>();
const entered = Promise.withResolvers<void>();
let holdNext = false;
const release = Promise.withResolvers<SessionView>();
const liveResources = new Set<string>();
const releasedResources: string[] = [];
let closing: Promise<void>;
let entries: readonly AuditEntry[] | undefined;
let history: AgentSessionView | undefined;
let approvals: Awaited<ReturnType<typeof desktopApproval>>;
let agent: ReturnType<typeof createAgentSessions>;
let liveAudit = false;
let useOperator = false;
let clock = Date.now;
const now = () => clock();
let archivePath: string | undefined;

function snapshot(): SessionView {
  const current = session.snapshot();
  return {
    ...current,
    ...(entries && {
      diagnostics: {
        servers: targets.map(({ id, alias }) => ({ id, label: alias })),
        actions: chatActions(entries, current.chats, approvals.containerLogs.read),
      },
    }),
    chats: current.chats.map((chat) => {
      const view = history?.chatId === chat.id ? history : agent.snapshot(chat.id);
      return {
        ...chat,
        ...(view && { agent: view }),
      };
    }),
  };
}

const controls = {
  async refreshTargets() {
    await aliases?.refresh();
  },
  diagnosticAliases(chatId: string) {
    return diagnosticAliases.get(chatId);
  },
  setClock(ms: number) {
    clock = () => ms;
  },
  pickArchive(path: string) {
    archivePath = path;
  },
  archiveActivity: () => approvals.controls.report(),
  operator() {
    useOperator = true;
    liveAudit = true;
    session.invalidate();
  },
  comparison() {
    liveAudit = true;
    return approvals.comparison.controls;
  },
  approval() {
    liveAudit = true;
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
  showDiagnostics(actions: readonly AuditEntry[], agent?: AgentSessionView) {
    liveAudit = false;
    history = agent;
    entries = actions;
    session.invalidate();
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
          onEvent: () => () => {},
          async interrupt() {},
          async startTurn(text, authorized) {
            if (!authorized()) throw new Error("Fixture turn denied");
            if (importing) diagnosticAliases.set(scope.chatId, session.selectedAliases(scope));
            const id = crypto.randomUUID();
            const messages = useOperator
              ? await operatorTurn(approvals, scope, id, text)
              : undefined;
            return {
              id,
              status: "completed",
              messages: messages ?? [{ id: `${id}-user`, role: "user", text, complete: true }],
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
      readContainerLog: approvals.containerLogs.read,
      comparisons: approvals.comparison.comparisons,
      agent,
      archives: createArchiveActions(
        win,
        app.getPath("userData"),
        async () => entries ?? [],
        async () => {
          const path = archivePath;
          archivePath = undefined;
          return path;
        },
      ),
      readSession: async () => {
        firstRead.resolve();
        if (liveAudit) entries = await approvals.entries();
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
    const stopImport = () => aliases?.close();
    void closing.then(stopImport, stopImport);
    await win.loadURL("app://ide/index.html");
  })
  .catch((error: unknown) => {
    console.error(error);
    app.exit(1);
  });
