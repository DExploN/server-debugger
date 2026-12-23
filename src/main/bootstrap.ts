import { randomUUID } from "node:crypto";
import { app } from "electron";
import { createSession } from "../application/session";
import { attachSession } from "./ipc";
import { openWindow, prepareDesktop } from "./window";

async function startDesktop() {
  prepareDesktop();
  await app.whenReady();
  const win = openWindow();
  let closed: Promise<void> | undefined;
  try {
    closed = attachSession(win, createSession([], randomUUID()));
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
