import { createWorkbenchApproval } from "./approval";
import { createComparisons } from "./comparisons";
import { openTemplateGrants } from "../host/storage/template-grants";
import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { app } from "electron";
import {
  createCompiledPluginInvoker,
  createFileTools,
  readTemplate,
} from "../application/plugins/invoke";
import { createArchiveActions } from "./archive";
import { createExecution } from "../application/execute";
import { createAgentSessions } from "../application/agent/session";
import { createDevelopment } from "../application/agent/development";
import { createDiagnosticCatalog } from "../application/agent/diagnostic-catalog";
import { createCatalog } from "../application/plugins/catalog";
import { createSession, type Scope } from "../application/session";
import { parseManifest } from "../contracts/plugin";
import { isHostnameTemplate } from "../domain/action";
import { openAudit } from "../host/audit/jsonl";
import { createCodexHost } from "../host/codex/runtime";
import { createPluginRuntime } from "../host/plugins/runtime";
import { buildPlugin, type SourceSet } from "../host/plugins/build";
import { pluginLimits, watchPlugins } from "../host/plugins/watch";
import { createPluginWorkspace } from "../host/plugins/workspace";
import { createSshCommands } from "../host/ssh/hostname";
import { createSftp } from "../host/ssh/sftp";
import { observeSshAliases } from "../host/ssh/import";
import { createContainerLogs } from "./container-logs";
import { chatActions } from "./chat-actions";
import { attachSession } from "./ipc";
import { openWindow, prepareDesktop } from "./window";
import shippedHostname from "../../plugins/hostname/plugin.json";
import shippedCat from "../../plugins/cat/plugin.json";
import shippedLs from "../../plugins/ls/plugin.json";

async function startDesktop() {
  prepareDesktop();
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  await app.whenReady();
  const sessionId = randomUUID();
  const home = app.getPath("home");
  const session = createSession({ status: "loading", revision: 0, targets: [] }, sessionId);
  const catalog = createCatalog(parseManifest);
  const templateGrants = await openTemplateGrants(
    join(app.getPath("userData"), "template-grants.json"),
  );
  const pluginGrants = await openTemplateGrants(
    join(app.getPath("userData"), "plugin-grants.json"),
  );
  for (const manifest of [shippedHostname, shippedCat, shippedLs]) {
    const tool = catalog.registerStock(
      manifest,
      createHash("sha256").update(JSON.stringify(manifest)).digest("hex"),
    );
    const [template] = tool.templates;
    if (template) pluginGrants.seed(readTemplate(tool, template));
  }
  const sshPath = "/usr/bin/ssh";
  function facts(scope: Scope) {
    const { targetImport } = session.snapshot();
    return {
      targetIds: new Set(
        targetImport?.status === "ready" ? targetImport.servers.map(({ id }) => id) : [],
      ),
      grants: { serverIds: session.authorizedTargets(scope), containerDecisions: new Map() },
      resourceAccess: () => "deny" as const,
      isTemplateAllowed: (key: string) => pluginGrants.has(key) || templateGrants.has(key),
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
      const review = (template.edition ? pluginGrants : templateGrants).review(template);
      review.allowTemplate(review.key);
    },
    canDevelop: Boolean(drafts),
  });
  const aliases = observeSshAliases(home, session.updateTargets);
  const transport = { system: { aliases }, sshPath, session };
  const ssh = createSshCommands({ ...transport, catalog, facts });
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
  const execute = createExecution({
    ...ssh,
    ...execution,
    publishContainerLog: containerLogs.publish,
  });
  const files = createFileTools(
    catalog,
    execute,
    {
      ...execution,
      facts,
      id: randomUUID,
      open: createSftp({ ...transport, controlledRoot: () => undefined }),
    },
    () => {},
    (scope, pair, request, tool) => comparisons.offer(scope, pair, request, tool),
  );
  const comparisons = createComparisons(session, files, randomUUID, () => false);
  const localCodex = process.env.SD_CODEX_LOCAL;
  const codex = createCodexHost(
    app.getPath("userData"),
    undefined,
    createDiagnosticCatalog({
      session,
      catalog,
      forms: prompts.forms,
      invokeTool: files.invoke,
      ...(plugins && {
        run: createCompiledPluginInvoker(catalog.acquire, pluginLimits, plugins.runPlugin),
      }),
    }),
    localCodex
      ? { binary: localCodex, home, codexHome: process.env.CODEX_HOME ?? join(home, ".codex") }
      : undefined,
  );
  const development =
    drafts &&
    createDevelopment(drafts, codex.openDevelopmentThread, (notify, ms) => {
      const timer = setTimeout(notify, ms);
      return () => clearTimeout(timer);
    });
  const win = openWindow();
  win.once("closed", () => aliases.close());
  const canSend = (chatId: string) => {
    const { chats, targetImport } = session.snapshot();
    return (
      targetImport?.status === "ready" &&
      chats.some((chat) => chat.id === chatId && chat.serverIds.length > 0)
    );
  };
  const agent = createAgentSessions(session, codex.openDiagnosticThread, canSend);
  let closed: Promise<void> | undefined;
  try {
    closed = attachSession(win, session, {
      agent,
      readContainerLog: containerLogs.read,
      approval: prompts,
      archives: createArchiveActions(win, app.getPath("userData"), (filter) =>
        audit.entries(filter),
      ),
      comparisons,
      ...(development && { development }),
      ...(drafts && { studio: drafts }),
      readSession: async () => {
        const entries = await audit.entries({});
        const snapshot = session.snapshot();
        return {
          ...snapshot,
          chats: snapshot.chats.map((chat) => {
            const current = agent.snapshot(chat.id);
            return {
              ...chat,
              ...(current && { agent: current }),
            };
          }),
          diagnostics: {
            servers: snapshot.targetImport?.servers ?? [],
            actions: chatActions(entries, snapshot.chats, (chatId, seq) => {
              const log = containerLogs.read(chatId, seq);
              return log !== undefined && log.command === undefined;
            }),
          },
        };
      },
    });
    await win.loadURL("app://ide/index.html");
  } catch (error) {
    if (!win.isDestroyed()) win.destroy();
    await closed?.catch(() => {});
    await Promise.allSettled([
      codex.close(),
      Promise.all([watcher && watcher.close(), plugins && plugins.close()]),
    ]);
    throw error;
  }
  await closed.catch(() => {});
  await Promise.all([codex.close(), watcher && watcher.close(), plugins && plugins.close()]);
  app.quit();
}

app.once("window-all-closed", () => {
  // startDesktop waits for session cleanup before quitting.
});
startDesktop().catch((error: unknown) => {
  console.error(error);
  app.exit(1);
});
