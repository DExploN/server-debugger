import { operatorTurn } from "./operator-session";
import { desktopStudio } from "./desktop-studio";
import { desktopApproval } from "./desktop-approval";
import { desktopSql } from "./desktop-sql";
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
const session = createSession(targets, "local");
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
let sql: Awaited<ReturnType<typeof desktopSql>>;
let liveAudit = false;
let useOperator = false;
let clock = Date.now;
const now = () => clock();
let archivePath: string | undefined;
let studio: Awaited<ReturnType<typeof desktopStudio>>;

function snapshot(): SessionView {
  const current = session.snapshot();
  return {
    ...current,
    ...(entries && {
      diagnostics: {
        servers: targets.map(({ id, alias }) => ({ id, label: alias })),
        actions: chatActions(
          entries,
          current.chats,
          (chatId, seq) => approvals.containerLogs.read(chatId, seq) !== undefined,
        ),
      },
    }),
    chats: current.chats.map((chat) => {
      const databases = sql.connections.views(chat.id);
      const agent = history?.chatId === chat.id ? history : sql.agent.snapshot(chat.id);
      return {
        ...chat,
        ...(agent && { agent }),
        ...(databases.length && { databases }),
      };
    }),
  };
}

const controls = {
  setClock(ms: number) {
    clock = () => ms;
  },
  pickArchive(path: string) {
    archivePath = path;
  },
  archiveActivity: () => Promise.all([approvals.controls.report(), sql.controls.report()]),
  studio: () => studio.controls,
  operator() {
    useOperator = true;
    sql.controls.enableOperatorSql();
    liveAudit = true;
    session.invalidate();
  },
  comparison() {
    liveAudit = true;
    return approvals.comparison.controls;
  },
  sql() {
    return sql.controls;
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
    studio = await desktopStudio(app.getPath("userData"), session);
    approvals = await desktopApproval(session, app.getPath("userData"), studio.sshSources, now);
    sql = await desktopSql(
      session,
      app.getPath("userData"),
      approvals.prompts,
      studio.sqlDrafts,
      now,
      (scope, id, text) => {
        if (!useOperator) return;
        if (text === "SELECT 42") {
          const connection = sql.connections.views(scope.chatId)[0];
          if (!connection) throw new Error("Missing fixture database");
          sql.controls.start(scope.chatId, connection.id, id, "sql-exec", text);
        }
        return operatorTurn(approvals, studio, scope, id, text);
      },
    );
    const win = openWindow();
    closing = attachSession(win, session, {
      approval: approvals.prompts,
      readContainerLog: approvals.containerLogs.read,
      studio: studio.studio,
      development: studio.development,
      comparisons: approvals.comparison.comparisons,
      connectDb: sql.connectDb,
      submitSql: sql.submitSql,
      agent: sql.agent,
      results: sql.results,
      archives: createArchiveActions(
        win,
        app.getPath("userData"),
        async () => [...(entries ?? []), ...(await sql.entries())],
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
    await win.loadURL("app://ide/index.html");
  })
  .catch((error: unknown) => {
    console.error(error);
    app.exit(1);
  });
