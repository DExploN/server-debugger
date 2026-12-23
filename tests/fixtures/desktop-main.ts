import { EventEmitter } from "node:events";
import { app } from "electron";
import type { SessionView } from "../../src/contracts/session";
import { registerIpc } from "../../src/main/ipc";
import { openWindow, prepareDesktop } from "../../src/main/window";

const changes = new EventEmitter();
const initial: SessionView = { sessionId: "local", revision: 0, chats: [] };
const firstRead = Promise.withResolvers<void>();
const entered = Promise.withResolvers<void>();
let holdNext = false;
const release = Promise.withResolvers<SessionView>();

const controls = {
  waitForFirstRead() {
    return firstRead.promise;
  },
  holdNextRead() {
    holdNext = true;
  },
  waitForHeldRead() {
    return entered.promise;
  },
  releaseRead() {
    release.resolve({ ...initial, revision: 1 });
  },
  emitChange() {
    changes.emit("change");
  },
  listenerCount() {
    return changes.listenerCount("change");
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
    const win = openWindow();
    registerIpc({
      webContents: win.webContents,
      readSession: async () => {
        firstRead.resolve();
        if (!holdNext) return initial;
        holdNext = false;
        entered.resolve();
        return release.promise;
      },
      onSessionChange(callback) {
        changes.on("change", callback);
        return () => changes.off("change", callback);
      },
    });
    await win.loadURL("app://ide/index.html");
  })
  .catch((error: unknown) => {
    console.error(error);
    app.exit(1);
  });
