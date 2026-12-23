import { randomUUID } from "node:crypto";
import { app } from "electron";
import { createSession } from "../application/session";
import { openAudit } from "../host/audit/jsonl";
import { attachSession } from "./ipc";
import { openWindow, prepareDesktop } from "./window";

async function startDesktop() {
  prepareDesktop();
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return;
  }
  await app.whenReady();
  const sessionId = randomUUID();
  const session = createSession([], sessionId);
  const services = {
    session,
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
    closed = attachSession(win, services.session);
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
