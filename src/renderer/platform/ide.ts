import { isSessionIdentifier, isSessionView } from "../../contracts/session";
import { isCopyResult, isDiffView, sameFile } from "../../contracts/files";
import { isAgentSessionView, isChatList } from "../../contracts/agent";
import { isDevThread, isPublishResult } from "../../contracts/development";
import type { Ide } from "../../contracts/session";

declare global {
  interface Window {
    ide: Ide;
  }
}

export const ide: Ide = {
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
  async publishDraft(draftId, base) {
    const result = await window.ide.publishDraft(draftId, base);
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
