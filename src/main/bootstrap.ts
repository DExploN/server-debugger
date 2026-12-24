import { createWorkbenchApproval } from "./approval";
import { createComparisons } from "./comparisons";
import { openTemplateGrants } from "../host/storage/template-grants";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { app } from "electron";
import {
  createCompiledPluginInvoker,
  createFileTools,
  createToolInvoker,
} from "../application/plugins/invoke";
import { createArchiveActions } from "./archive";
import { classifiedSqlText } from "../application/audit-fields";
import { createExecution } from "../application/execute";
import { createAgentSessions } from "../application/agent/session";
import { createDevelopment } from "../application/agent/development";
import { createDiagnosticCatalog } from "../application/agent/diagnostic-catalog";
import { createSqlQueries } from "../application/db/query";
import { createResults } from "../application/results";
import { isSqlTool } from "../application/plugins/catalog";
import { createSqlSubmission } from "./sql";
import { createConnections } from "../application/db/connections";
import { createCatalog } from "../application/plugins/catalog";
import { createSession, type Scope } from "../application/session";
import { parseManifest } from "../contracts/plugin";
import type { TargetRegistryReason } from "../contracts/session";
import { isHostnameTemplate } from "../domain/action";
import { createDbLogin } from "../host/db/credentials";
import { clickhouse } from "../host/db/clickhouse";
import { postgres } from "../host/db/postgres";
import { mysql } from "../host/db/mysql";
import { openAudit } from "../host/audit/jsonl";
import { createCodexHost } from "../host/codex/runtime";
import { createPluginRuntime } from "../host/plugins/runtime";
import { buildPlugin, type SourceSet } from "../host/plugins/build";
import { pluginLimits, watchPlugins } from "../host/plugins/watch";
import { createPluginWorkspace } from "../host/plugins/workspace";
import { createSshCommands } from "../host/ssh/hostname";
import { createSftp } from "../host/ssh/sftp";
import {
  createTargetResolver,
  loadDbTargets,
  loadSshProfile,
  type SshProfile,
} from "../host/ssh/target";
import { createTunnelAdapter } from "../host/ssh/tunnel";
import { createContainerLogs } from "./container-logs";
import { chatActions } from "./chat-actions";
import { attachSession } from "./ipc";
import { createResultActions } from "./results";
import { openWindow, prepareDesktop } from "./window";

async function loadTargetRegistry(directory: string): Promise<{
  profile?: SshProfile;
  reason?: TargetRegistryReason;
}> {
  try {
    const profile = await loadSshProfile(directory);
    return profile.targets.length ? { profile } : { reason: "empty-list" };
  } catch (error) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    return { reason: missing ? "missing-profile-files" : "invalid-profile" };
  }
}

async function startDesktop() {
  prepareDesktop();
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  await app.whenReady();
  const sessionId = randomUUID();
  const { profile, reason } = await loadTargetRegistry(app.getPath("userData"));
  const targets = profile?.targets ?? [];
  const session = createSession(targets, sessionId);
  const catalog = createCatalog(parseManifest);
  const templateGrants = await openTemplateGrants(
    join(app.getPath("userData"), "template-grants.json"),
  );
  const sshPath = "/usr/bin/ssh";
  const targetIds = new Set(targets.map(({ id }) => id));
  function facts(scope: Scope) {
    const chat = session.snapshot().chats.find(({ id }) => id === scope.chatId);
    return {
      targetIds,
      grants: { serverIds: new Set(chat?.serverIds), containerDecisions: new Map() },
      resourceAccess: () => "deny" as const,
      isTemplateAllowed: templateGrants.has,
    };
  }
  const journal = await openAudit(app.getPath("userData"), {
    sessionId,
    now: Date.now,
    maxValueBytes: 4096,
    describe: ({ scope, action }) => {
      const details = {
        chat: session.snapshot().chats.find(({ id }) => id === scope.chatId)?.title ?? "",
        target:
          action.kind === "sftp"
            ? (action.destination ?? action.source).targetId
            : (action.targetIds[0] ?? ""),
      };
      if (action.kind === "sql") {
        const text = classifiedSqlText(action.text);
        return { ...details, ...(text && { text }) };
      }
      if (action.kind !== "ssh") return details;
      const { command } = action;
      if (command.kind === "template") {
        return isHostnameTemplate(command.template)
          ? { ...details, text: { value: command.template.executable, sources: ["public"] } }
          : details;
      }
      if (command.kind === "pipeline") return details;
      const publicCommand = ["hostname", "whoami", "/usr/bin/hostname", "/usr/bin/whoami"].includes(
        command.text,
      );
      return {
        ...details,
        text: { value: command.text, sources: [publicCommand ? "public" : "private"] },
        ...(command.stdin !== undefined && {
          stdin: { value: command.stdin, sources: ["private"] },
        }),
      };
    },
  });
  const audit = {
    ...journal,
    async finish(...args: Parameters<typeof journal.finish>) {
      await journal.finish(...args);
      session.invalidate();
    },
  };
  const pluginNode = app.isPackaged
    ? join(process.resourcesPath, "node")
    : (process.env.SD_PLUGIN_NODE ?? "/usr/bin/node");
  const plugins =
    isAbsolute(pluginNode) &&
    createPluginRuntime({
      node: pluginNode,
      worker: resolve(__dirname, "../workers/index.cjs"),
      sandbox: resolve(__dirname, "../workers/sandbox.node"),
    });
  // Launchers keep the trusted checkout as cwd even when the bundle is in SD_OUT.
  const projectRoot = app.isPackaged ? (process.env.SD_PLUGIN_PROJECT ?? "") : process.cwd();
  const sourceRoot = await lstat(
    app.isPackaged ? projectRoot : join(projectRoot, "scripts", "start-isolated.mjs"),
  ).catch(() => undefined);
  const build = app.isPackaged
    ? (input: SourceSet) => buildPlugin(input, app.getAppPath())
    : buildPlugin;
  const watcher =
    isAbsolute(projectRoot) &&
    (app.isPackaged ? sourceRoot?.isDirectory() : sourceRoot?.isFile()) &&
    watchPlugins({
      projectRoot,
      catalog,
      build,
      ...(plugins && { runPlugin: plugins.runPlugin }),
      report: (id, reason) =>
        console.warn(id ? `Plugin ${id}: ${reason}` : `Plugin catalog: ${reason}`),
    });
  if (watcher) await watcher.ready;
  else console.warn("Plugin catalog unavailable: expected the application project root");
  const drafts =
    watcher &&
    createPluginWorkspace({
      projectRoot,
      stateRoot: app.getPath("userData"),
      catalog,
      build,
      installer: resolve(__dirname, "../workers/plugin-install"),
      beginInstall: watcher.beginInstall,
      states: watcher.states,
      ...(plugins && { runPlugin: plugins.runPlugin }),
    });
  const prompts = createWorkbenchApproval(session, {
    allowTemplate(template) {
      const review = templateGrants.review(template);
      review.allowTemplate(review.key);
    },
    canDevelop: Boolean(drafts),
  });
  const ssh = profile && createSshCommands({ profile, sshPath, session, catalog, facts });
  const { approval } = prompts;
  const authorizeReplay = (scope: Scope, key: { sessionId: string; chatId: string }) =>
    scope.sessionId === key.sessionId && scope.chatId === key.chatId;
  const containerLogs = createContainerLogs(session);
  const execution = {
    session,
    audit,
    approval,
    authorizeReplay,
    maxPending: 4,
  };
  const execute = ssh
    ? createExecution({ ...ssh, ...execution, publishContainerLog: containerLogs.publish })
    : () => Promise.resolve({ status: "denied", code: "UNAVAILABLE" } as const);
  let comparisons: ReturnType<typeof createComparisons> | undefined;
  const controlledRoots = new Map<string, string>();
  const controlledRoot = (serverId: string) => controlledRoots.get(serverId);
  const files =
    profile &&
    createFileTools(
      catalog,
      execute,
      {
        session,
        audit,
        facts,
        id: randomUUID,
        maxPending: 4,
        open: createSftp({ profile, sshPath, session, controlledRoot }),
        approval,
        authorizeReplay,
      },
      () => {},
      (scope, pair, request, tool) =>
        comparisons?.offer(scope, pair, request, tool) ?? { status: "denied", code: "UNAVAILABLE" },
    );
  if (files)
    comparisons = createComparisons(
      session,
      files,
      randomUUID,
      (from, to) => !!controlledRoot(from.serverId) && !!controlledRoot(to.serverId),
    );
  const dbTargets = profile
    ? await loadDbTargets(profile).catch((error: unknown) => {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
          console.warn("Database destinations unavailable");
        return [];
      })
    : [];
  const connections =
    profile &&
    createConnections(
      session,
      createTunnelAdapter({
        session,
        targets: dbTargets,
        resolveTarget: createTargetResolver({ profile, session, sshPath }),
      }),
    );
  const connectDb =
    connections &&
    createDbLogin({
      session,
      targets: dbTargets,
      drivers: { postgres, clickhouse, mysql, mariadb: mysql },
      connections,
    });
  const results = createResults(session);
  const sql =
    connections &&
    createSqlQueries({
      ...execution,
      catalog,
      connections,
      results,
      settled: (scope, key, reply) => prompts.settleSql(scope, key, reply, results.reference),
    });
  const submitSql = connections && sql && createSqlSubmission(session, connections, sql);
  const invokeTool = files ? files.invoke : createToolInvoker(catalog, execute);
  const localCodex = process.env.SD_CODEX_LOCAL;
  const home = app.getPath("home");
  const services = {
    session,
    codex: createCodexHost(
      app.getPath("userData"),
      undefined,
      createDiagnosticCatalog({
        session,
        catalog,
        forms: prompts.forms,
        invokeTool: (scope, call, options) =>
          sql && isSqlTool(call.toolId)
            ? sql.query(scope, call, options)
            : invokeTool(scope, call, options),
        ...(plugins && {
          run: createCompiledPluginInvoker(catalog.acquire, pluginLimits, plugins.runPlugin),
        }),
      }),
      localCodex
        ? { binary: localCodex, home, codexHome: process.env.CODEX_HOME ?? join(home, ".codex") }
        : undefined,
    ),
    catalog,
    plugins,
    ssh,
    files,
    audit,
  };
  const development =
    drafts &&
    createDevelopment(drafts, services.codex.openDevelopmentThread, (notify, ms) => {
      const timer = setTimeout(notify, ms);
      return () => clearTimeout(timer);
    });
  const win = openWindow();
  const canSend = (chatId: string) =>
    session.snapshot().chats.some((chat) => chat.id === chatId && chat.serverIds.length > 0);
  const agent = createAgentSessions(session, services.codex.openDiagnosticThread, canSend);
  const servers = targets.map(({ id }) => ({ id, label: id }));
  let closed: Promise<void> | undefined;
  try {
    closed = attachSession(win, services.session, {
      ...(connectDb && { connectDb }),
      ...(submitSql && { submitSql }),
      agent,
      readContainerLog: containerLogs.read,
      approval: prompts,
      archives: createArchiveActions(win, app.getPath("userData"), (filter) =>
        audit.entries(filter),
      ),
      results: createResultActions(session, results, prompts, agent),
      ...(comparisons && { comparisons }),
      ...(development && { development }),
      ...(drafts && { studio: drafts }),
      readSession: async () => {
        const entries = servers.length ? await audit.entries({}) : [];
        const snapshot = session.snapshot();
        return {
          ...snapshot,
          chats: snapshot.chats.map((chat) => {
            const current = agent.snapshot(chat.id);
            const databases = connections?.views(chat.id);
            return {
              ...chat,
              ...(current && { agent: current }),
              ...(databases?.length && { databases }),
            };
          }),
          ...(reason
            ? { targetRegistryReason: reason }
            : {
                diagnostics: {
                  servers,
                  actions: chatActions(
                    entries,
                    snapshot.chats,
                    (chatId, seq) => containerLogs.read(chatId, seq) !== undefined,
                  ),
                },
              }),
        };
      },
    });
    await win.loadURL("app://ide/index.html");
  } catch (error) {
    if (!win.isDestroyed()) win.destroy();
    await closed?.catch(() => {});
    await Promise.allSettled([
      services.codex.close(),
      Promise.all([watcher && watcher.close(), services.plugins && services.plugins.close()]),
    ]);
    throw error;
  }
  await closed.catch(() => {});
  await Promise.all([
    services.codex.close(),
    watcher && watcher.close(),
    services.plugins && services.plugins.close(),
  ]);
  app.quit();
}

app.once("window-all-closed", () => {
  // startDesktop waits for session cleanup before quitting.
});
startDesktop().catch((error: unknown) => {
  console.error(error);
  app.exit(1);
});
