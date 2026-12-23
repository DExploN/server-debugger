import { contextBridge, ipcRenderer } from "electron";
import type { IpcRendererEvent } from "electron";
import {
  hasFields,
  isSessionIdentifier,
  isSessionView,
  sessionChannels,
  sessionVersion,
} from "../contracts/session";
import type { Ide } from "../contracts/session";

const subscribers = new Set<() => void>();
let generation = 0;
let binding: Promise<string> | undefined;
let pageToken: string | undefined;
let subscription: Promise<void> | undefined;

function setSubscribed(subscribe: boolean, token: string) {
  const channel = subscribe ? sessionChannels.subscribe : sessionChannels.unsubscribe;
  subscription = ipcRenderer
    .invoke(channel, { version: sessionVersion, pageToken: token })
    .then((reply: unknown) => {
      if (!hasFields(reply, "ok") || reply.ok !== true)
        throw new Error("Session subscription denied");
    })
    .catch(() => {
      if (pageToken === token) console.error("Unable to update the session subscription");
    });
}

async function bind(ownGeneration: number): Promise<string> {
  const attemptId = globalThis.crypto.randomUUID();
  const offer: unknown = await ipcRenderer.invoke(sessionChannels.bind, {
    version: sessionVersion,
    attemptId,
  });
  if (
    generation !== ownGeneration ||
    !hasFields(offer, "ok", "pageToken") ||
    offer.ok !== true ||
    !isSessionIdentifier(offer.pageToken)
  ) {
    throw new Error("Session binding denied");
  }
  const token = offer.pageToken;
  const reply: unknown = await ipcRenderer.invoke(sessionChannels.confirm, {
    version: sessionVersion,
    attemptId,
    pageToken: token,
  });
  if (generation !== ownGeneration || !hasFields(reply, "ok") || reply.ok !== true) {
    throw new Error("Session binding denied");
  }
  pageToken = token;
  if (subscribers.size > 0) setSubscribed(true, token);
  await subscription;
  return token;
}

function currentBinding() {
  const ownGeneration = generation;
  binding ??= bind(ownGeneration).catch((error: unknown) => {
    if (generation === ownGeneration) binding = undefined;
    throw error;
  });
  return binding;
}

ipcRenderer.on(sessionChannels.rebind, (_event, message: unknown) => {
  if (!hasFields(message, "version") || message.version !== sessionVersion) return;
  const ownGeneration = ++generation;
  binding = undefined;
  pageToken = undefined;
  subscription = undefined;
  currentBinding()
    .then(() => {
      if (generation !== ownGeneration) return;
      for (const notify of [...subscribers]) {
        if (subscribers.has(notify)) notify();
      }
    })
    .catch(() => {});
});

const ide: Ide = {
  async snapshot() {
    try {
      const token = await currentBinding();
      await subscription;
      if (token !== pageToken) throw new Error("Session binding expired");
      const reply: unknown = await ipcRenderer.invoke(sessionChannels.snapshot, {
        version: sessionVersion,
        pageToken: token,
      });
      if (
        token === pageToken &&
        hasFields(reply, "ok", "value") &&
        reply.ok === true &&
        isSessionView(reply.value)
      ) {
        return reply.value;
      }
    } catch {
      // An Electron error must not escape through the public bridge.
    }
    throw new Error("Unable to read the session snapshot");
  },
  onChange(callback) {
    if (typeof callback !== "function") throw new TypeError("Expected a session change callback");
    const notify = () => {
      try {
        callback();
      } catch {
        console.error("Session change callback failed");
      }
    };
    const listener = (_event: IpcRendererEvent, message: unknown) => {
      if (
        pageToken !== undefined &&
        hasFields(message, "version", "pageToken") &&
        message.version === sessionVersion &&
        message.pageToken === pageToken &&
        subscribers.has(notify)
      ) {
        notify();
      }
    };
    subscribers.add(notify);
    ipcRenderer.on(sessionChannels.change, listener);
    if (subscribers.size === 1) {
      if (pageToken) setSubscribed(true, pageToken);
      else currentBinding().catch(() => {});
    }
    return () => {
      if (!subscribers.delete(notify)) return;
      ipcRenderer.removeListener(sessionChannels.change, listener);
      if (subscribers.size === 0 && pageToken) setSubscribed(false, pageToken);
    };
  },
};

contextBridge.exposeInMainWorld("ide", ide);
