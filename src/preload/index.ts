import {
  isArchiveLoad,
  isArchiveName,
  isAuditEntries,
  isAuditFilter,
  isLogSource,
} from "../contracts/audit";
import { isFieldsReply, isPromptDecision } from "../contracts/approval";
import { isCopyResult, isDiffView, isFileRef } from "../contracts/files";
import { isAgentInput, isAgentSessionView, isChatList } from "../contracts/agent";
import { contextBridge, ipcRenderer } from "electron";
import type { IpcRendererEvent } from "electron";
import {
  hasFields,
  isContainerLogView,
  isModelCatalog,
  isServerSelection,
  isSessionIdentifier,
  isSessionRevision,
  isSessionView,
  sessionChannels,
  sessionVersion,
} from "../contracts/session";
import type { Ide } from "../contracts/session";
import {
  isTerminalChat,
  isTerminalPage,
  isTerminalRead,
  isTerminalServers,
} from "../contracts/terminal";
import type { TerminalChat } from "../contracts/terminal";

const subscribers = new Set<() => void>();
let generation = 0;
let binding: Promise<string> | undefined;
let pageToken: string | undefined;
let subscription: Promise<void> | undefined;
interface TerminalWatch {
  chat: TerminalChat;
  id: string;
  callback: (closed: boolean) => void;
  token?: string;
}
let terminalWatch: TerminalWatch | undefined;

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

type MutationChannel = (typeof sessionChannels)[
  | "setServers"
  | "cancelModels"
  | "setModel"
  | "decideContainer"
  | "decideTemplate"
  | "replyPrompt"
  | "replyFields"
  | "changePair"
  | "closeChat"
  | "interrupt"];
type BoundChannel =
  | (typeof sessionChannels)[
      | "snapshot"
      | "openChat"
      | "listModels"
      | "compareFiles"
      | "requestCopy"
      | "sendMessage"
      | "resume"
      | "listChats"
      | "readContainerLog"
      | "readTerminal"
      | "terminalServers"
      | "auditEntries"
      | "loadArchive"
      | "exportLog"]
  | MutationChannel;

async function invokeBound(
  channel: BoundChannel,
  fields?: Record<string, unknown>,
): Promise<unknown> {
  const token = await currentBinding();
  await subscription;
  if (token !== pageToken) throw new Error("Session binding expired");
  const reply: unknown = await ipcRenderer.invoke(channel, {
    ...fields,
    version: sessionVersion,
    pageToken: token,
  });
  if (token !== pageToken) throw new Error("Session binding expired");
  return reply;
}

async function mutate(channel: MutationChannel, fields: Record<string, unknown>): Promise<void> {
  let reply: unknown;
  try {
    reply = await invokeBound(channel, fields);
  } catch {
    // Electron errors are private to preload.
  }
  if (hasFields(reply, "ok") && reply.ok === true) return;
  if (
    hasFields(reply, "ok", "code") &&
    reply.ok === false &&
    reply.code === "DENIED" &&
    (channel === sessionChannels.decideTemplate ||
      channel === sessionChannels.replyPrompt ||
      channel === sessionChannels.replyFields)
  )
    throw new Error("DENIED");
  throw new Error("Unable to handle the session command");
}

async function readAgent<T>(
  channel: BoundChannel,
  validate: (value: unknown) => value is T,
  fields?: Record<string, unknown>,
): Promise<T> {
  let reply: unknown;
  try {
    reply = await invokeBound(channel, fields);
    if (hasFields(reply, "ok", "value") && reply.ok === true && validate(reply.value))
      return reply.value;
  } catch {
    // Electron errors are private to preload.
  }
  if (
    channel === sessionChannels.readContainerLog &&
    hasFields(reply, "ok", "code") &&
    reply.ok === false &&
    reply.code === "DENIED"
  )
    throw new Error("DENIED");
  throw new Error("Unable to handle the agent command");
}

async function watchTerminal(watch: TerminalWatch, token: string) {
  if (terminalWatch !== watch || pageToken !== token || watch.token === token) return;
  watch.token = token;
  try {
    const reply: unknown = await ipcRenderer.invoke(sessionChannels.subscribeTerminal, {
      version: sessionVersion,
      pageToken: token,
      chat: watch.chat,
      id: watch.id,
    });
    if (hasFields(reply, "ok") && reply.ok === true) return;
  } catch {
    // Electron errors are private to preload.
  }
  if (terminalWatch === watch && pageToken === token) notifyTerminal(watch, true);
}

function notifyTerminal(watch: TerminalWatch, closed: boolean) {
  if (closed) terminalWatch = undefined;
  try {
    watch.callback(closed);
  } catch {
    console.error("Terminal change callback failed");
  }
}

function stopTerminalWatch(watch: TerminalWatch) {
  if (terminalWatch !== watch) return;
  terminalWatch = undefined;
  if (!watch.token || watch.token !== pageToken) return;
  ipcRenderer
    .invoke(sessionChannels.unsubscribeTerminal, {
      version: sessionVersion,
      pageToken: watch.token,
      id: watch.id,
    })
    .catch(() => {});
}

ipcRenderer.on(sessionChannels.terminalChange, (_event, message: unknown) => {
  const watch = terminalWatch;
  if (
    watch?.token &&
    watch.token === pageToken &&
    hasFields(message, "version", "pageToken", "id", "closed") &&
    message.version === sessionVersion &&
    message.pageToken === watch.token &&
    message.id === watch.id &&
    typeof message.closed === "boolean"
  ) {
    notifyTerminal(watch, message.closed);
  }
});

ipcRenderer.on(sessionChannels.rebind, (_event, message: unknown) => {
  if (!hasFields(message, "version") || message.version !== sessionVersion) return;
  const ownGeneration = ++generation;
  const previousWatch = terminalWatch;
  binding = undefined;
  pageToken = undefined;
  subscription = undefined;
  currentBinding()
    .then((token) => {
      if (generation !== ownGeneration) return;
      for (const notify of [...subscribers]) {
        if (subscribers.has(notify)) notify();
      }
      if (terminalWatch) return watchTerminal(terminalWatch, token);
    })
    .catch(() => {
      if (previousWatch && terminalWatch === previousWatch && generation === ownGeneration)
        notifyTerminal(previousWatch, true);
    });
});

const ide: Ide = {
  async terminalServers(chat, after = 0) {
    if (!isTerminalChat(chat) || !isSessionRevision(after))
      throw new TypeError("Invalid terminal address");
    return readAgent(sessionChannels.terminalServers, isTerminalServers, { chat, after });
  },
  async readTerminal(request) {
    if (!isTerminalRead(request)) throw new TypeError("Invalid terminal request");
    return readAgent(sessionChannels.readTerminal, isTerminalPage, { request });
  },
  onTerminalChange(chat, callback) {
    if (!isTerminalChat(chat) || typeof callback !== "function")
      throw new TypeError("Invalid terminal subscription");
    if (terminalWatch) stopTerminalWatch(terminalWatch);
    const watch: TerminalWatch = { chat, callback, id: globalThis.crypto.randomUUID() };
    terminalWatch = watch;
    const ownGeneration = generation;
    currentBinding()
      .then((token) => watchTerminal(watch, token))
      .catch(() => {
        if (terminalWatch === watch && generation === ownGeneration) notifyTerminal(watch, true);
      });
    return () => stopTerminalWatch(watch);
  },
  async readContainerLog(chatId, seq) {
    if (!isSessionIdentifier(chatId) || !Number.isSafeInteger(seq) || seq <= 0)
      throw new TypeError("Invalid log address");
    return readAgent(sessionChannels.readContainerLog, isContainerLogView, { chatId, seq });
  },
  auditEntries() {
    return readAgent(sessionChannels.auditEntries, isAuditEntries);
  },
  loadArchive() {
    return readAgent(sessionChannels.loadArchive, isArchiveLoad);
  },
  exportLog(source, filter) {
    if (!isLogSource(source) || !isAuditFilter(filter)) throw new Error("INVALID");
    return readAgent(sessionChannels.exportLog, isArchiveName, { source, filter });
  },
  async changePair(id, from, to) {
    if (!isSessionIdentifier(id) || !isFileRef(from) || !isFileRef(to))
      throw new TypeError("Invalid file pair");
    await mutate(sessionChannels.changePair, { id, from, to });
  },
  async compareFiles(id, from, to) {
    if (!isSessionIdentifier(id) || !isFileRef(from) || !isFileRef(to))
      throw new TypeError("Invalid file pair");
    return readAgent(sessionChannels.compareFiles, isDiffView, { id, from, to });
  },
  async requestCopy(diffId) {
    if (!isSessionIdentifier(diffId)) throw new TypeError("Invalid file comparison ID");
    return readAgent(sessionChannels.requestCopy, isCopyResult, { diffId });
  },
  async sendMessage(chatId, text) {
    if (!isSessionIdentifier(chatId) || !isAgentInput(text))
      throw new TypeError("Invalid agent message");
    return readAgent(sessionChannels.sendMessage, isSessionIdentifier, { chatId, text });
  },
  async interrupt(chatId, turnId) {
    if (!isSessionIdentifier(chatId) || !isSessionIdentifier(turnId))
      throw new TypeError("Invalid turn");
    await mutate(sessionChannels.interrupt, { chatId, turnId });
  },
  async resume(chatId) {
    if (!isSessionIdentifier(chatId)) throw new TypeError("Invalid chat ID");
    const view = await readAgent(sessionChannels.resume, isAgentSessionView, { chatId });
    if (view.chatId !== chatId) throw new Error("Invalid agent snapshot");
    return view;
  },
  async listChats() {
    return readAgent(sessionChannels.listChats, isChatList);
  },
  async snapshot() {
    try {
      const reply = await invokeBound(sessionChannels.snapshot);
      if (hasFields(reply, "ok", "value") && reply.ok === true && isSessionView(reply.value)) {
        return reply.value;
      }
    } catch {
      // An Electron error must not escape through the public bridge.
    }
    throw new Error("Unable to read the session snapshot");
  },
  async listModels(requestId) {
    if (!isSessionIdentifier(requestId)) throw new TypeError("Invalid catalog request");
    try {
      const reply = await invokeBound(sessionChannels.listModels, { requestId });
      if (hasFields(reply, "ok", "value") && reply.ok === true && isModelCatalog(reply.value))
        return reply.value;
    } catch {
      // Electron errors are private to preload.
    }
    throw new Error("Unable to read the model catalog");
  },
  async cancelModels(requestId) {
    if (!isSessionIdentifier(requestId)) throw new TypeError("Invalid catalog request");
    await mutate(sessionChannels.cancelModels, { requestId });
  },
  async openChat(title, modelId) {
    if (!isSessionIdentifier(title) || !isSessionIdentifier(modelId))
      throw new TypeError("Invalid chat title or model ID");
    try {
      const reply = await invokeBound(sessionChannels.openChat, { title, modelId });
      if (
        hasFields(reply, "ok", "value") &&
        reply.ok === true &&
        isSessionIdentifier(reply.value)
      ) {
        return reply.value;
      }
    } catch {
      // Electron errors are private to preload.
    }
    throw new Error("Unable to open the chat");
  },
  async setModel(chatId, modelId) {
    if (!isSessionIdentifier(chatId) || !isSessionIdentifier(modelId))
      throw new TypeError("Invalid chat or model ID");
    await mutate(sessionChannels.setModel, { chatId, modelId });
  },
  async setServers(chatId, serverIds, revision) {
    if (
      !isSessionIdentifier(chatId) ||
      !isServerSelection(serverIds) ||
      (revision !== undefined && !isSessionRevision(revision))
    ) {
      throw new TypeError("Invalid server selection");
    }
    await mutate(sessionChannels.setServers, {
      chatId,
      serverIds: [...serverIds],
      revision: revision ?? null,
    });
  },
  async decideContainer(requestId, allow) {
    if (!isSessionIdentifier(requestId) || typeof allow !== "boolean") {
      throw new TypeError("Invalid container decision");
    }
    await mutate(sessionChannels.decideContainer, { requestId, allow });
  },
  async replyPrompt(id, decision) {
    if (!isSessionIdentifier(id) || !isPromptDecision(decision))
      throw new TypeError("Invalid command decision");
    await mutate(sessionChannels.replyPrompt, { id, decision });
  },
  async replyFields(id, values) {
    if (!isSessionIdentifier(id) || !isFieldsReply(values))
      throw new TypeError("Invalid form decision");
    await mutate(sessionChannels.replyFields, { id, values });
  },
  async decideTemplate(id, allow) {
    if (!isSessionIdentifier(id) || typeof allow !== "boolean")
      throw new TypeError("Invalid template decision");
    await mutate(sessionChannels.decideTemplate, { id, allow });
  },
  async closeChat(chatId) {
    if (!isSessionIdentifier(chatId)) throw new TypeError("Invalid chat ID");
    await mutate(sessionChannels.closeChat, { chatId });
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
