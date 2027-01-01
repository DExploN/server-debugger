import { isQueueReply } from "../../contracts/queue";
import { isModelCatalog, isSessionIdentifier, isSessionView } from "../../contracts/session";
import { isDiagnosticRefusal, isAgentSessionView, isChatList } from "../../contracts/agent";
import type { Ide } from "../../contracts/session";
import { isTerminalPage, isTerminalServers } from "../../contracts/terminal";

declare global {
  interface Window {
    ide: Ide;
  }
}

export function diagnosticMessage(error: unknown) {
  if (!isDiagnosticRefusal(error)) return;
  switch (error.code) {
    case "INVALID_SETTINGS": {
      const reason =
        error.field === "file"
          ? "не удалось прочитать файл"
          : error.field === "TOML"
            ? "ошибка разбора TOML"
            : "проверьте " + error.field;
      return `Ошибка в ${error.source} — ${reason}. Исправьте настройки и повторите попытку.`;
    }
    case "WORKSPACE_UNAVAILABLE":
      return (
        "Рабочая папка «" +
        error.workspace +
        "» изменилась или недоступна. Проверьте папку и повторите попытку."
      );
    case "TRUST_REQUIRED":
      return "Предоставьте Codex доверие к папке «" + error.workspace + "» и повторите попытку.";
    case "SIGN_IN":
      return "Войдите в Codex через ChatGPT и повторите попытку.";
    case "PLAN_REQUIRED":
      return "Для диагностики нужна поддерживаемая подписка ChatGPT. Проверьте тариф и повторите попытку.";
    case "MCP_UNAVAILABLE":
      return "Не удалось подключить MCP. Проверьте настройки серверов и доступность обязательных переменных окружения.";
    case "CHECK_INCOMPLETE":
      return "Проверка команд не подтвердила все ограничения. Отправка заблокирована.";
    case "POLICY_UNVERIFIED":
      return "Codex не подтвердил запуск диалога с заданными ограничениями. Проверьте доступность песочницы.";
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
  async exportTerminal(address) {
    if ((await window.ide.exportTerminal(address)) !== undefined)
      throw new Error("Invalid terminal export response");
  },
  onTerminalChange(chat, callback) {
    return window.ide.onTerminalChange(chat, callback);
  },
  async checkChat(chatId) {
    if (!window.ide.checkChat) throw new Error("Missing self-check");
    await window.ide.checkChat(chatId);
  },
  async queueCommand(chatId, command) {
    const reply = await window.ide.queueCommand(chatId, command);
    if (!isQueueReply(reply, command)) throw new Error("Invalid queue reply");
    return reply;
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
  async openChat(title) {
    const id: unknown = await window.ide.openChat(title);
    if (!isSessionIdentifier(id)) throw new Error("Invalid chat ID");
    return id;
  },
  async setModel(chatId, modelId, effort) {
    if ((await window.ide.setModel(chatId, modelId, effort)) !== undefined)
      throw new Error("Invalid model selection response");
  },
  async applyServers(settings) {
    if ((await window.ide.applyServers(settings)) !== undefined)
      throw new Error("Invalid server settings response");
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
  async renameChat(chatId, title) {
    if ((await window.ide.renameChat(chatId, title)) !== undefined)
      throw new Error("Invalid rename response");
  },
  async decideClose(id, confirm) {
    if ((await window.ide.decideClose(id, confirm)) !== undefined)
      throw new Error("Invalid close decision response");
  },
  async closeChat(chatId) {
    if ((await window.ide.closeChat(chatId)) !== undefined) {
      throw new Error("Invalid close chat response");
    }
  },
};
