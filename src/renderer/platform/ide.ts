import { isSessionIdentifier, isSessionView } from "../../contracts/session";
import { isAgentSessionView, isChatList } from "../../contracts/agent";
import type { Ide } from "../../contracts/session";

declare global {
  interface Window {
    ide: Ide;
  }
}

export const ide: Ide = {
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
  async closeChat(chatId) {
    if ((await window.ide.closeChat(chatId)) !== undefined) {
      throw new Error("Invalid close chat response");
    }
  },
};
