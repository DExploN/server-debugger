import { isArchiveLoad, isArchiveName, isAuditEntries } from "../../contracts/audit";
import {
  isContainerLogView,
  isModelCatalog,
  isSessionIdentifier,
  isSessionView,
} from "../../contracts/session";
import { isCopyResult, isDiffView, sameFile } from "../../contracts/files";
import { isAgentSessionView, isChatList } from "../../contracts/agent";
import type { Ide } from "../../contracts/session";
import { isTerminalPage, isTerminalServers } from "../../contracts/terminal";

declare global {
  interface Window {
    ide: Ide;
  }
}

export const ide: Ide = {
  async terminalServers(chat, after) {
    const value = await window.ide.terminalServers(chat, after);
    if (!isTerminalServers(value)) throw new Error("Invalid terminal servers");
    return value;
  },
  async readTerminal(request) {
    const value = await window.ide.readTerminal(request);
    if (!isTerminalPage(value)) throw new Error("Invalid terminal page");
    return value;
  },
  onTerminalChange(chat, callback) {
    return window.ide.onTerminalChange(chat, callback);
  },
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
  async listModels(requestId) {
    const value: unknown = await window.ide.listModels(requestId);
    if (!isModelCatalog(value)) throw new Error("Invalid model catalog");
    return value;
  },
  async cancelModels(requestId) {
    if ((await window.ide.cancelModels(requestId)) !== undefined)
      throw new Error("Invalid catalog cancellation response");
  },
  async openChat(title, modelId) {
    const id: unknown = await window.ide.openChat(title, modelId);
    if (!isSessionIdentifier(id)) throw new Error("Invalid chat ID");
    return id;
  },
  async setModel(chatId, modelId) {
    if ((await window.ide.setModel(chatId, modelId)) !== undefined)
      throw new Error("Invalid model selection response");
  },
  async setServers(chatId, serverIds, revision) {
    if ((await window.ide.setServers(chatId, serverIds, revision)) !== undefined) {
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
