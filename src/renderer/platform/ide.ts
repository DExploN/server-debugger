import { isSessionIdentifier, isSessionView } from "../../contracts/session";
import type { Ide } from "../../contracts/session";

declare global {
  interface Window {
    ide: Ide;
  }
}

export const ide: Ide = {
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
