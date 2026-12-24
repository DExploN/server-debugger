import { isArchiveLoad, isArchiveName, isAuditEntries } from "../../contracts/audit";
import { isContainerLogView, isSessionIdentifier, isSessionView } from "../../contracts/session";
import { isCopyResult, isDiffView, sameFile } from "../../contracts/files";
import { isAgentSessionView, isChatList } from "../../contracts/agent";
import {
  isDevThread,
  isPublishResult,
  isDraft,
  isDraftUpdate,
  isPluginList,
} from "../../contracts/development";
import type { Ide } from "../../contracts/session";
import { isResultPage, isResultPreview, isResultSummaries } from "../../contracts/results";

declare global {
  interface Window {
    ide: Ide;
  }
}

export const ide: Ide = {
  async readContainerLog(chatId, seq) {
    const value = await window.ide.readContainerLog(chatId, seq);
    if (!isContainerLogView(value)) throw new Error("Invalid container log");
    return value;
  },
  async auditEntries() {
    const value = await window.ide.auditEntries();
    if (!isAuditEntries(value)) throw new Error("Invalid audit entries");
    return value;
  },
  async loadArchive() {
    const value = await window.ide.loadArchive();
    if (!isArchiveLoad(value)) throw new Error("Invalid archive");
    return value;
  },
  async exportLog(source, filter) {
    const name = await window.ide.exportLog(source, filter);
    if (!isArchiveName(name)) throw new Error("Invalid archive name");
    return name;
  },
  async listResults(chatId) {
    const results = await window.ide.listResults(chatId);
    if (!isResultSummaries(results)) throw new Error("Invalid result list");
    return results;
  },
  async readResultPage(chatId, id, query) {
    const page = await window.ide.readResultPage(chatId, id, query);
    if (!isResultPage(page) || page.rows.length > query.limit)
      throw new Error("Invalid result page");
    return page;
  },
  async previewCells(id, pick) {
    const preview = await window.ide.previewCells(id, pick);
    if (!isResultPreview(preview)) throw new Error("Invalid result preview");
    return preview;
  },
  async discardPreview(id) {
    if ((await window.ide.discardPreview(id)) !== undefined)
      throw new Error("Invalid preview discard");
  },
  async shareCells(id, note) {
    if ((await window.ide.shareCells(id, note)) !== undefined)
      throw new Error("Invalid result share");
  },
  async changePair(id, from, to) {
    if ((await window.ide.changePair(id, from, to)) !== undefined)
      throw new Error("Invalid file pair response");
  },
  async compareFiles(id, from, to) {
    const result = await window.ide.compareFiles(id, from, to);
    if (
      !isDiffView(result) ||
      (result.kind !== "unavailable" && (!sameFile(from, result.from) || !sameFile(to, result.to)))
    )
      throw new Error("Invalid comparison response");
    return result;
  },
  async requestCopy(diffId) {
    const result = await window.ide.requestCopy(diffId);
    if (!isCopyResult(result)) throw new Error("Invalid copy response");
    return result;
  },
  async listPlugins() {
    const cards = await window.ide.listPlugins();
    if (!isPluginList(cards)) throw new Error("INVALID");
    return cards;
  },
  async editPlugin(source) {
    const draft = await window.ide.editPlugin(source);
    if (!isDraft(draft) || (source && draft.id !== source.id)) throw new Error("INVALID");
    return draft;
  },
  async readDraft(draftId) {
    const draft = await window.ide.readDraft(draftId);
    if (!isDraft(draft) || draft.id !== draftId) throw new Error("INVALID");
    return draft;
  },
  async updateDraft(draftId, revision, fields) {
    const result = await window.ide.updateDraft(draftId, revision, fields);
    if (!isDraftUpdate(result) || (!("code" in result) && result.id !== draftId))
      throw new Error("INVALID");
    return result;
  },
  async developPrompt(id) {
    const draft = await window.ide.developPrompt(id);
    if (!isDraft(draft)) throw new Error("INVALID");
    return draft;
  },
  async startDevelopment(draftId) {
    const thread = await window.ide.startDevelopment(draftId);
    if (!isDevThread(thread) || thread.draftId !== draftId)
      throw new Error("Invalid development thread");
    return thread;
  },
  async requestChange(draftId, text) {
    if ((await window.ide.requestChange(draftId, text)) !== undefined)
      throw new Error("Invalid change response");
  },
  async publishDraft(draftId, base, revision) {
    const result = await window.ide.publishDraft(draftId, base, revision);
    if (!isPublishResult(result)) throw new Error("Invalid publication response");
    return result;
  },
  async sendMessage(chatId, text) {
    const id = await window.ide.sendMessage(chatId, text);
    if (!isSessionIdentifier(id)) throw new Error("Invalid turn ID");
    return id;
  },
  async interrupt(chatId, turnId) {
    if ((await window.ide.interrupt(chatId, turnId)) !== undefined)
      throw new Error("Invalid interrupt response");
  },
  async resume(chatId) {
    const view = await window.ide.resume(chatId);
    if (!isAgentSessionView(view) || view.chatId !== chatId)
      throw new Error("Invalid agent snapshot");
    return view;
  },
  async listChats() {
    const chats = await window.ide.listChats();
    if (!isChatList(chats)) throw new Error("Invalid chat list");
    return chats;
  },
  async snapshot() {
    const value: unknown = await window.ide.snapshot();
    if (!isSessionView(value)) throw new Error("Invalid session snapshot");
    return value;
  },
  onChange(callback) {
    return window.ide.onChange(callback);
  },
  async openChat(title) {
    const id: unknown = await window.ide.openChat(title);
    if (!isSessionIdentifier(id)) throw new Error("Invalid chat ID");
    return id;
  },
  async connectDb(input) {
    const id: unknown = await window.ide.connectDb(input);
    if (!isSessionIdentifier(id)) throw new Error("Invalid database connection ID");
    return id;
  },
  async submitSql(chatId, input) {
    if ((await window.ide.submitSql(chatId, input)) !== undefined)
      throw new Error("Invalid SQL proposal response");
  },
  async setServers(chatId, serverIds) {
    if ((await window.ide.setServers(chatId, serverIds)) !== undefined) {
      throw new Error("Invalid server selection response");
    }
  },
  async decideContainer(requestId, allow) {
    if ((await window.ide.decideContainer(requestId, allow)) !== undefined) {
      throw new Error("Invalid container decision response");
    }
  },
  async replyPrompt(id, decision) {
    if ((await window.ide.replyPrompt(id, decision)) !== undefined)
      throw new Error("Invalid command decision response");
  },
  async replyFields(id, values) {
    if ((await window.ide.replyFields(id, values)) !== undefined)
      throw new Error("Invalid form decision response");
  },
  async decideTemplate(id, allow) {
    if ((await window.ide.decideTemplate(id, allow)) !== undefined)
      throw new Error("Invalid template decision response");
  },
  async closeChat(chatId) {
    if ((await window.ide.closeChat(chatId)) !== undefined) {
      throw new Error("Invalid close chat response");
    }
  },
};
