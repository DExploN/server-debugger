import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { app } from "electron";
import { createFileTools } from "../application/plugins/invoke";
import { createConnections, type DbTarget } from "../application/db/connections";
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
import { readPluginManifest } from "../host/plugins/read";
import { createSshCommands } from "../host/ssh/hostname";
import { createSftp } from "../host/ssh/sftp";
import { createTargetResolver, loadSshProfile, type SshProfile } from "../host/ssh/target";
import { createTunnelAdapter } from "../host/ssh/tunnel";
import { attachSession } from "./ipc";
import { openWindow, prepareDesktop } from "./window";

async function loadCatalog() {
  const catalog = createCatalog(parseManifest);
  // The launchers run from the checkout even when the main bundle is outside it.
  const projectRoot = process.cwd();
  const launcher = await lstat(join(projectRoot, "scripts", "start-isolated.mjs")).catch(
    () => undefined,
  );
  if (!launcher?.isFile()) {
    console.warn("SSH plugins unavailable: expected the application project root");
    return catalog;
  }

  for (const plugin of [
    "hostname",
    "ssh-command",
    "cat",
    "grep",
    "tail",
    "nginx-compare",
    "nginx-logs",
    "sql-exec",
    "postgres-locks",
  ]) {
    try {
      const result = catalog.register(await readPluginManifest(projectRoot, plugin));
      if (result.code !== "OK") {
        // Allow only fixed parser messages through the startup log.
        const reason =
          result.code === "UNSUPPORTED" && result.message === "TypeScript plugins are unavailable"
            ? "ISOLATION_UNAVAILABLE"
            : result.code === "UNSUPPORTED" && result.message === "Unsupported plugin SDK version"
              ? result.message
              : result.code;
        console.warn(`Plugin ${plugin} unavailable: ${reason}`);
      }
    } catch (error) {
      // Parser and filesystem errors may include manifest text or local paths.
      const reason =
        error instanceof SyntaxError ? "invalid manifest JSON" : "manifest unavailable";
      console.warn(`Plugin ${plugin} unavailable: ${reason}`);
    }
  }
  return catalog;
}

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
  const catalog = await loadCatalog();
  const sshPath = "/usr/bin/ssh";
  const targetIds = new Set(targets.map(({ id }) => id));
  function facts(scope: Scope) {
    const chat = session.snapshot().chats.find(({ id }) => id === scope.chatId);
    return {
      targetIds,
      grants: { serverIds: new Set(chat?.serverIds), containerDecisions: new Map() },
      resourceAccess: () => "deny" as const,
      isTemplateAllowed: () => false,
    };
  }
  const audit = await openAudit(app.getPath("userData"), {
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
      const publicCommand = ["/usr/bin/hostname", "/usr/bin/whoami"].includes(command.text);
      return {
        ...details,
        text: { value: command.text, sources: [publicCommand ? "public" : "private"] },
        ...(command.stdin !== undefined && {
          stdin: { value: command.stdin, sources: ["private"] },
        }),
      };
    },
  });
  const pluginNode = process.env.SD_PLUGIN_NODE ?? "/usr/bin/node";
  const plugins =
    isAbsolute(pluginNode) &&
    createPluginRuntime({
      node: pluginNode,
      worker: resolve(__dirname, "../workers/index.cjs"),
      sandbox: resolve(__dirname, "../workers/sandbox.node"),
    });
  const services = {
    session,
    codex: createCodexHost(app.getPath("userData")),
    catalog,
    plugins,
    ssh: profile && createSshCommands({ profile, sshPath, session, catalog, facts }),
    files:
      profile &&
      createFileTools(
        catalog,
        () => Promise.resolve({ status: "denied" }),
        {
          session,
          audit,
          facts,
          id: randomUUID,
          maxPending: 4,
          open: createSftp({ profile, sshPath, session, controlledRoot: () => undefined }),
          // The window cannot yet issue decisions for file operations.
          approval: {
            propose: () => Promise.resolve({ kind: "deny" }),
            consume: () => false,
          },
          authorizeReplay: (scope, key) =>
            scope.sessionId === key.sessionId && scope.chatId === key.chatId,
        },
        () => {},
      ),
    audit,
  };
  // Trusted database destinations must be provisioned separately from the SSH aliases.
  const dbTargets: readonly DbTarget[] = [];
  const connectDb =
    profile &&
    createDbLogin({
      session,
      targets: dbTargets,
      drivers: { postgres, clickhouse, mysql, mariadb: mysql },
      connections: createConnections(
        session,
        createTunnelAdapter({
          session,
          targets: dbTargets,
          resolveTarget: createTargetResolver({ profile, session, sshPath: "/usr/bin/ssh" }),
        }),
      ),
    });
  const win = openWindow();
  let closed: Promise<void> | undefined;
  try {
    closed = attachSession(win, services.session, {
      ...(connectDb && { connectDb }),
      readSession: () => ({
        ...services.session.snapshot(),
        ...(reason && { targetRegistryReason: reason }),
      }),
    });
    await win.loadURL("app://ide/index.html");
  } catch (error) {
    if (!win.isDestroyed()) win.destroy();
    await closed?.catch(() => {});
    await Promise.allSettled([
      services.codex.close(),
      services.plugins && services.plugins.close(),
    ]);
    throw error;
  }
  await closed.catch(() => {});
  await Promise.all([services.codex.close(), services.plugins && services.plugins.close()]);
  app.quit();
}

app.once("window-all-closed", () => {
  // startDesktop waits for session cleanup before quitting.
});
startDesktop().catch((error: unknown) => {
  console.error(error);
  app.exit(1);
});
