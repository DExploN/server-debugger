import { isQueueCommand, isQueueReply, type QueueReply } from "../contracts/queue";
import { isFieldsReply, isPromptDecision } from "../contracts/approval";
import {
  isDiagnosticRefusal,
  isAgentInput,
  isAgentSessionView,
  isChatList,
} from "../contracts/agent";
import { contextBridge, ipcRenderer } from "electron";
import type { IpcRendererEvent } from "electron";
import {
  hasFields,
  isModelCatalog,
  isServerSelection,
  isServerSettings,
  isChatTitle,
  isSessionIdentifier,
  isSessionRevision,
  isSessionView,
  sessionChannels,
  sessionVersion,
} from "../contracts/session";
import type { Ide } from "../contracts/session";
import {
  isTerminalAddress,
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
  | "applyServers"
  | "exportTerminal"
  | "cancelModels"
  | "setModel"
  | "decideContainer"
  | "decideTemplate"
  | "replyPrompt"
  | "replyFields"
  | "renameChat"
  | "decideClose"
  | "closeChat"
  | "checkChat"
  | "interrupt"];
type BoundChannel =
  | (typeof sessionChannels)[
      | "snapshot"
      | "openChat"
      | "listModels"
      | "queueCommand"
      | "sendMessage"
      | "resume"
      | "listChats"
      | "readTerminal"
      | "terminalServers"]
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
  failure = "Unable to handle the agent command",
): Promise<T> {
  let reply: unknown;
  try {
    reply = await invokeBound(channel, fields);
    if (hasFields(reply, "ok", "value") && reply.ok === true && validate(reply.value))
      return reply.value;
  } catch {
    // Electron errors are private to preload.
  }
  if (hasFields(reply, "ok", "refusal") && reply.ok === false && isDiagnosticRefusal(reply.refusal))
    return Promise.reject(reply.refusal);
  throw new Error(failure);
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
  async exportTerminal(address) {
    if (!isTerminalAddress(address)) throw new TypeError("Invalid terminal address");
    await mutate(sessionChannels.exportTerminal, { address });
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
  async checkChat(chatId) {
    if (!isSessionIdentifier(chatId)) throw new TypeError("Invalid chat ID");
    await mutate(sessionChannels.checkChat, { chatId });
  },
  async queueCommand(chatId, command) {
    if (!isSessionIdentifier(chatId) || !isQueueCommand(command))
      throw new TypeError("Invalid queue command");
    return readAgent(
      sessionChannels.queueCommand,
      (value): value is QueueReply => isQueueReply(value, command),
      { chatId, command },
    );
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
    return readAgent(
      sessionChannels.listModels,
      isModelCatalog,
      { requestId },
      "Unable to read the model catalog",
    );
  },
  async cancelModels(requestId) {
    if (!isSessionIdentifier(requestId)) throw new TypeError("Invalid catalog request");
    await mutate(sessionChannels.cancelModels, { requestId });
  },
  async openChat(title) {
    if (!isSessionIdentifier(title)) throw new TypeError("Invalid chat title");
    return readAgent(
      sessionChannels.openChat,
      isSessionIdentifier,
      { title },
      "Unable to open the chat",
    );
  },
  async setModel(chatId, modelId, effort) {
    if (
      !isSessionIdentifier(chatId) ||
      !isSessionIdentifier(modelId) ||
      !isSessionIdentifier(effort)
    )
      throw new TypeError("Invalid chat or model selection");
    await mutate(sessionChannels.setModel, { chatId, modelId, effort });
  },
  async applyServers(settings) {
    if (!isServerSettings(settings)) throw new TypeError("Invalid server settings");
    await mutate(sessionChannels.applyServers, { settings });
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
  async renameChat(chatId, title) {
    if (!isSessionIdentifier(chatId) || !isChatTitle(title))
      throw new TypeError("Invalid chat title");
    await mutate(sessionChannels.renameChat, { chatId, title });
  },
  async decideClose(id, confirm) {
    if (!isSessionIdentifier(id) || typeof confirm !== "boolean")
      throw new TypeError("Invalid close decision");
    await mutate(sessionChannels.decideClose, { id, confirm });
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
