import { createWorkbenchApproval } from "./approval";
import { openServerSudo } from "../host/storage/server-sudo";
import { createSystemTargetResolver } from "../host/ssh/target";
import { openTemplateGrants } from "../host/storage/template-grants";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import { app } from "electron";
import { createToolInvoker } from "../application/plugins/invoke";
import { createExecution } from "../application/execute";
import { createAgentSessions } from "../application/agent/session";
import { createCatalog } from "../application/plugins/catalog";
import { createSession, type Scope } from "../application/session";
import { parseManifest } from "../contracts/plugin";
import { isHostnameTemplate } from "../domain/action";
import { openAudit } from "../host/audit/jsonl";
import { CodexError } from "../host/codex/isolation";
import { diagnosticHost, prepareProject } from "../host/codex/runtime";
import { createPluginRuntime } from "../host/plugins/runtime";
import { buildPlugin, type SourceSet } from "../host/plugins/build";
import { createSshCommands } from "../host/ssh/hostname";
import { observeSshAliases } from "../host/ssh/import";
import { openDiagnosticPlugins } from "./plugins";
import { attachSession } from "./ipc";
import { openWindow, prepareDesktop } from "./window";
import shippedHostname from "../../workspace/plugins/hostname/plugin.json";
import shippedCat from "../../workspace/plugins/cat/plugin.json";
import shippedDf from "../../workspace/plugins/df/plugin.json";
import shippedDockerExec from "../../workspace/plugins/docker-exec/plugin.json";
import shippedDockerInspect from "../../workspace/plugins/docker-inspect/plugin.json";
import shippedDockerLogs from "../../workspace/plugins/docker-logs/plugin.json";
import shippedDockerNetworkInspect from "../../workspace/plugins/docker-network-inspect/plugin.json";
import shippedDockerPs from "../../workspace/plugins/docker-ps/plugin.json";
import shippedDockerStats from "../../workspace/plugins/docker-stats/plugin.json";
import shippedDu from "../../workspace/plugins/du/plugin.json";
import shippedHead from "../../workspace/plugins/head/plugin.json";
import shippedGrep from "../../workspace/plugins/grep/plugin.json";
import shippedSort from "../../workspace/plugins/sort/plugin.json";
import shippedSshExec from "../../workspace/plugins/ssh-exec/plugin.json";
import shippedTail from "../../workspace/plugins/tail/plugin.json";
import shippedLs from "../../workspace/plugins/ls/plugin.json";
import shippedPrintenv from "../../workspace/plugins/printenv/plugin.json";
import shippedPs from "../../workspace/plugins/ps/plugin.json";
import shippedJournalctl from "../../workspace/plugins/journalctl/plugin.json";
import shippedDmesg from "../../workspace/plugins/dmesg/plugin.json";
import shippedSystemctlStatus from "../../workspace/plugins/systemctl-status/plugin.json";
import shippedSystemctlShow from "../../workspace/plugins/systemctl-show/plugin.json";
import shippedSs from "../../workspace/plugins/ss/plugin.json";
import shippedLsof from "../../workspace/plugins/lsof/plugin.json";
import shippedLsblk from "../../workspace/plugins/lsblk/plugin.json";
import shippedFindmnt from "../../workspace/plugins/findmnt/plugin.json";
import shippedStat from "../../workspace/plugins/stat/plugin.json";
import shippedGetfacl from "../../workspace/plugins/getfacl/plugin.json";

export async function startDesktop(
  prepare = prepareProject,
  observe?: (
    catalog: ReturnType<typeof createCatalog>,
    session: ReturnType<typeof createSession>,
  ) => void,
) {
  prepareDesktop();
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  await app.whenReady();
  const pluginNode = app.isPackaged
    ? join(process.resourcesPath, "node")
    : (process.env.SD_PLUGIN_NODE ?? "/usr/bin/node");
  const diagnostics = await prepare(app.isPackaged, process.env, pluginNode);
  const sessionId = randomUUID();
  const home = app.getPath("home");
  const reportSudoError = (error: unknown) =>
    console.warn("Server sudo registry unavailable", error);
  const sudo = (() => {
    try {
      return openServerSudo(join(app.getPath("userData"), "server-sudo.json"));
    } catch (error) {
      reportSudoError(error);
    }
  })();
  const session = createSession(
    { status: "loading", revision: 0, targets: [] },
    sessionId,
    diagnostics.settings,
    sudo && {
      ...sudo,
      resolve: (target, snapshot) => sshTargets.resolveEndpoint(target, snapshot),
      report: reportSudoError,
    },
  );
  const catalog = createCatalog(parseManifest);
  const templateGrants = await openTemplateGrants(
    join(app.getPath("userData"), "template-grants.json"),
  );
  const pluginGrants = await openTemplateGrants(
    join(app.getPath("userData"), "plugin-grants.json"),
  );
  for (const manifest of [
    shippedHostname,
    shippedCat,
    shippedDf,
    shippedDockerExec,
    shippedDockerInspect,
    shippedDockerLogs,
    shippedDockerNetworkInspect,
    shippedDockerPs,
    shippedDockerStats,
    shippedDu,
    shippedLs,
    shippedHead,
    shippedGrep,
    shippedSort,
    shippedSshExec,
    shippedTail,
    shippedPrintenv,
    shippedPs,
    shippedJournalctl,
    shippedDmesg,
    shippedSystemctlStatus,
    shippedSystemctlShow,
    shippedSs,
    shippedLsof,
    shippedLsblk,
    shippedFindmnt,
    shippedStat,
    shippedGetfacl,
  ]) {
    catalog.registerStock(
      manifest,
      createHash("sha256").update(JSON.stringify(manifest)).digest("hex"),
    );
  }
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
      if (command.kind !== "text") return details;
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
  const plugins =
    isAbsolute(pluginNode) &&
    createPluginRuntime({
      node: pluginNode,
      worker: resolve(__dirname, "../workers/index.cjs"),
      sandbox: resolve(__dirname, "../workers/sandbox.node"),
    });
  const build = app.isPackaged
    ? (input: SourceSet) => buildPlugin(input, app.getAppPath())
    : buildPlugin;
  const prompts = createWorkbenchApproval(session, {
    allowTemplate(template) {
      const review = (template.edition ? pluginGrants : templateGrants).review(template);
      review.allowTemplate(review.key);
    },
  });
  const aliases = observeSshAliases(home, session.updateTargets);
  const transport = {
    system: { aliases, verifySudoRoute: session.verifySudoRoute },
    session,
  };
  const sshTargets = createSystemTargetResolver(transport);
  const ssh = createSshCommands({ ...transport, catalog, facts });
  const { approval } = prompts;
  const authorizeReplay = (scope: Scope, key: { sessionId: string; chatId: string }) =>
    scope.sessionId === key.sessionId && scope.chatId === key.chatId;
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
  });
  const invokeTool = createToolInvoker(catalog, execute, { session });
  const project = {
    projectRoot: diagnostics.workspace,
    build,
    report: (id: string, reason: string) =>
      console.warn(id ? `Plugin ${id}: ${reason}` : `Plugin catalog: ${reason}`),
  };
  const { watcher, tools } = await openDiagnosticPlugins(
    { session, catalog, forms: prompts.forms, invokeTool },
    project,
    plugins ? plugins.runPlugin : undefined,
  );
  observe?.(catalog, session);
  const codex = diagnosticHost(diagnostics.context, tools);
  const startup = new AbortController();
  void codex.listModels(startup.signal).catch((error: unknown) => {
    if (!startup.signal.aborted && error instanceof CodexError) console.warn(error.message);
  });
  const win = openWindow();
  win.once("closed", () => {
    startup.abort();
    aliases.close();
  });
  const canSend = (chatId: string) => {
    const { chats, targetImport } = session.snapshot();
    return (
      targetImport?.status === "ready" &&
      chats.some((chat) => chat.id === chatId && chat.serverIds.length > 0)
    );
  };
  const agent = createAgentSessions(session, codex.openDiagnosticThread, canSend, {
    version: diagnostics.version,
    workspace: diagnostics.workspace.cwd,
    refusal: (error) => (error instanceof CodexError ? error.refusal : undefined),
  });
  let closed: Promise<void> | undefined;
  try {
    closed = attachSession(win, session, {
      agent,
      listModels: codex.listModels,
      approval: prompts,
      readSession: () => {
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
declare const __PROJECT_TEST__: boolean;
if (!__PROJECT_TEST__)
  startDesktop().catch((error: unknown) => {
    console.error(error);
    app.exit(1);
  });
