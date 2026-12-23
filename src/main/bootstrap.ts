import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { app } from "electron";
import { createCatalog } from "../application/plugins/catalog";
import type { Target } from "../application/session";
import { createSession } from "../application/session";
import { parseManifest } from "../contracts/plugin";
import type { TargetRegistryReason } from "../contracts/session";
import { openAudit } from "../host/audit/jsonl";
import { readPluginManifest } from "../host/plugins/read";
import { loadSshProfile } from "../host/ssh/target";
import { attachSession } from "./ipc";
import { openWindow, prepareDesktop } from "./window";

async function loadCatalog() {
  const catalog = createCatalog(parseManifest);
  try {
    // The launchers run from the checkout even when the main bundle is outside it.
    const projectRoot = process.cwd();
    const launcher = await lstat(join(projectRoot, "scripts", "start-isolated.mjs"));
    if (!launcher.isFile()) {
      console.warn("Hostname plugin unavailable: expected the application project root");
      return catalog;
    }

    const result = catalog.register(await readPluginManifest(projectRoot, "hostname"));
    if (result.code !== "OK") {
      // Allow only fixed parser messages through the startup log.
      const reason =
        result.code === "UNSUPPORTED" &&
        (result.message === "Unsupported plugin SDK version" ||
          result.message === "TypeScript plugins are unavailable")
          ? result.message
          : result.code;
      console.warn(`Hostname plugin unavailable: ${reason}`);
    }
  } catch (error) {
    // Parser and filesystem errors may include manifest text or local paths.
    const reason = error instanceof SyntaxError ? "invalid manifest JSON" : "manifest unavailable";
    console.warn(`Hostname plugin unavailable: ${reason}`);
  }
  return catalog;
}

async function loadTargetRegistry(directory: string): Promise<{
  targets: readonly Target[];
  reason?: TargetRegistryReason;
}> {
  try {
    const { targets } = await loadSshProfile(directory);
    return targets.length ? { targets } : { targets, reason: "empty-list" };
  } catch (error) {
    const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
    return { targets: [], reason: missing ? "missing-profile-files" : "invalid-profile" };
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
  const { targets, reason } = await loadTargetRegistry(app.getPath("userData"));
  const session = createSession(targets, sessionId);
  const services = {
    session,
    catalog: await loadCatalog(),
    audit: await openAudit(app.getPath("userData"), {
      sessionId,
      now: Date.now,
      maxValueBytes: 4096,
      describe: ({ scope, action }) => ({
        chat: session.snapshot().chats.find(({ id }) => id === scope.chatId)?.title ?? "",
        target: action.targetIds[0] ?? "",
      }),
    }),
  };
  const win = openWindow();
  let closed: Promise<void> | undefined;
  try {
    closed = attachSession(win, services.session, {
      readSession: () => ({
        ...services.session.snapshot(),
        ...(reason && { targetRegistryReason: reason }),
      }),
    });
    await win.loadURL("app://ide/index.html");
  } catch (error) {
    if (!win.isDestroyed()) win.destroy();
    await closed?.catch(() => {});
    throw error;
  }
  await closed.catch(() => {});
  app.quit();
}

app.once("window-all-closed", () => {
  // startDesktop waits for session cleanup before quitting.
});
startDesktop().catch((error: unknown) => {
  console.error(error);
  app.exit(1);
});
