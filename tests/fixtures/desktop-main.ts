import { EventEmitter } from "node:events";
import { app } from "electron";
import { createSession } from "../../src/application/session";
import type { SessionView } from "../../src/contracts/session";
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
    const snapshot = session.snapshot();
    release.resolve({ ...snapshot, revision: snapshot.revision + 1 });
  },
  emitChange() {
    changes.emit("change");
  },
  listenerCount() {
    return changes.listenerCount("change");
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
    const win = openWindow();
    closing = attachSession(win, session, {
      readSession: async () => {
        firstRead.resolve();
        if (!holdNext) return session.snapshot();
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
