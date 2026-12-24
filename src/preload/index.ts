import {
  isArchiveLoad,
  isArchiveName,
  isAuditEntries,
  isAuditFilter,
  isLogSource,
} from "../contracts/audit";
import { isFieldsReply, isPromptDecision } from "../contracts/approval";
import { isCopyResult, isDiffView, isFileRef } from "../contracts/files";
import { isDbError, isDbLogin, isSqlSubmission } from "../contracts/database";
import { isAgentInput, isAgentSessionView, isChatList } from "../contracts/agent";
import {
  isDraftBase,
  isDraftId,
  isDevThread,
  isPublishResult,
  isDraft,
  isDraftFields,
  isDraftRevision,
  isDraftSource,
  isDraftUpdate,
  isPluginList,
} from "../contracts/development";
import { contextBridge, ipcRenderer } from "electron";
import type { IpcRendererEvent } from "electron";
import {
  hasFields,
  isContainerLogView,
  isServerSelection,
  isSessionIdentifier,
  isSessionView,
  sessionChannels,
  sessionVersion,
} from "../contracts/session";
import type { Ide } from "../contracts/session";
import {
  isPageQuery,
  isResultId,
  isResultNote,
  isResultPage,
  isResultPreview,
  isResultSelection,
  isResultSummaries,
} from "../contracts/results";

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

type MutationChannel = (typeof sessionChannels)[
  | "submitSql"
  | "setServers"
  | "decideContainer"
  | "decideTemplate"
  | "replyPrompt"
  | "replyFields"
  | "changePair"
  | "closeChat"
  | "discardPreview"
  | "shareCells"
  | "interrupt"
  | "requestChange"];
type BoundChannel =
  | (typeof sessionChannels)[
      | "snapshot"
      | "openChat"
      | "connectDb"
      | "compareFiles"
      | "requestCopy"
      | "sendMessage"
      | "resume"
      | "listChats"
      | "listPlugins"
      | "editPlugin"
      | "readDraft"
      | "updateDraft"
      | "developPrompt"
      | "readContainerLog"
      | "auditEntries"
      | "loadArchive"
      | "exportLog"
      | "listResults"
      | "readResultPage"
      | "previewCells"
      | "startDevelopment"
      | "publishDraftRevision"
      | "publishDraft"]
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
    channel === sessionChannels.shareCells &&
    hasFields(reply, "ok", "code") &&
    reply.ok === false &&
    reply.code === "STALE"
  )
    throw new Error("STALE");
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
    (channel === sessionChannels.readResultPage || channel === sessionChannels.readContainerLog) &&
    hasFields(reply, "ok", "code") &&
    reply.ok === false &&
    reply.code === "DENIED"
  )
    throw new Error("DENIED");
  throw new Error("Unable to handle the agent command");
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
  listPlugins() {
    return readAgent(sessionChannels.listPlugins, isPluginList);
  },
  async editPlugin(source) {
    if (!isDraftSource(source)) throw new Error("INVALID");
    const draft = await readAgent(sessionChannels.editPlugin, isDraft, { source });
    if (source && draft.id !== source.id) throw new Error("INVALID");
    return draft;
  },
  async readDraft(draftId) {
    if (!isDraftId(draftId)) throw new Error("INVALID");
    const draft = await readAgent(sessionChannels.readDraft, isDraft, { draftId });
    if (draft.id !== draftId) throw new Error("INVALID");
    return draft;
  },
  async updateDraft(draftId, revision, fields) {
    if (!isDraftId(draftId) || !isDraftRevision(revision) || !isDraftFields(fields))
      throw new Error("INVALID");
    const result = await readAgent(sessionChannels.updateDraft, isDraftUpdate, {
      draftId,
      revision,
      fields,
    });
    if (!("code" in result) && result.id !== draftId) throw new Error("INVALID");
    return result;
  },
  developPrompt(id) {
    if (!isSessionIdentifier(id)) throw new Error("INVALID");
    return readAgent(sessionChannels.developPrompt, isDraft, { id });
  },
  async startDevelopment(draftId) {
    if (!isDraftId(draftId)) throw new TypeError("Invalid draft ID");
    const thread = await readAgent(sessionChannels.startDevelopment, isDevThread, { draftId });
    if (thread.draftId !== draftId) throw new Error("Invalid development thread");
    return thread;
  },
  async requestChange(draftId, text) {
    if (!isDraftId(draftId) || !isAgentInput(text)) throw new TypeError("Invalid change request");
    await mutate(sessionChannels.requestChange, { draftId, text });
  },
  async publishDraft(draftId, base, revision) {
    if (!isDraftId(draftId) || !isDraftBase(base)) throw new TypeError("Invalid draft revision");
    if (revision !== undefined) {
      if (!isDraftRevision(revision)) throw new Error("INVALID");
      return readAgent(sessionChannels.publishDraftRevision, isPublishResult, {
        draftId,
        base,
        revision,
      });
    }
    return readAgent(sessionChannels.publishDraft, isPublishResult, { draftId, base });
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
  async listResults(chatId) {
    if (!isSessionIdentifier(chatId)) throw new TypeError("Invalid chat");
    return readAgent(sessionChannels.listResults, isResultSummaries, { chatId });
  },
  async readResultPage(chatId, id, query) {
    if (!isSessionIdentifier(chatId) || !isResultId(id) || !isPageQuery(query))
      throw new TypeError("Invalid result page");
    return readAgent(sessionChannels.readResultPage, isResultPage, { chatId, id, query });
  },
  async previewCells(id, pick) {
    if (!isResultId(id) || !isResultSelection(pick))
      throw new TypeError("Invalid result selection");
    return readAgent(sessionChannels.previewCells, isResultPreview, { id, pick });
  },
  async discardPreview(previewId) {
    if (!isResultId(previewId)) throw new TypeError("Invalid preview ID");
    await mutate(sessionChannels.discardPreview, { previewId });
  },
  async shareCells(previewId, note) {
    if (!isResultId(previewId) || !isResultNote(note)) throw new TypeError("Invalid disclosure");
    await mutate(sessionChannels.shareCells, { previewId, note });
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
  async openChat(title) {
    if (!isSessionIdentifier(title)) throw new TypeError("Invalid chat title");
    try {
      const reply = await invokeBound(sessionChannels.openChat, { title });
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
  async connectDb(input) {
    if (!isDbLogin(input)) throw new TypeError("Invalid database login");
    let code: unknown;
    try {
      const reply = await invokeBound(sessionChannels.connectDb, { login: input });
      if (
        hasFields(reply, "ok", "value") &&
        reply.ok === true &&
        isSessionIdentifier(reply.value)
      ) {
        return reply.value;
      }
      if (hasFields(reply, "ok", "code") && reply.ok === false) code = reply.code;
    } catch {
      // Electron errors are private to preload.
    }
    throw new Error(isDbError(code) ? code : "DENIED");
  },
  async submitSql(chatId, input) {
    if (!isSessionIdentifier(chatId) || !isSqlSubmission(input)) throw new TypeError("Invalid SQL");
    await mutate(sessionChannels.submitSql, { chatId, input });
  },
  async setServers(chatId, serverIds) {
    if (!isSessionIdentifier(chatId) || !isServerSelection(serverIds)) {
      throw new TypeError("Invalid server selection");
    }
    await mutate(sessionChannels.setServers, { chatId, serverIds: [...serverIds] });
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
