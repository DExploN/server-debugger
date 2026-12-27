import { dialog, type BrowserWindow } from "electron";
import type { Session } from "../application/session";
import type { TerminalAddress } from "../contracts/terminal";
import {
  formatTerminalExport,
  terminalTimestamp,
  writeTerminalExport,
} from "../host/storage/terminal-export";

export function createTerminalExport(
  win: BrowserWindow,
  terminal: Pick<Session["terminal"], "capture">,
) {
  return async (address: TerminalAddress, document: AbortSignal, current: () => boolean) => {
    const at = Date.now();
    const chat = new AbortController();
    let capture = terminal.capture(address, () => chat.abort());
    if (!capture) return false;
    const { stop } = capture;
    const signal = AbortSignal.any([document, chat.signal]);
    const release = () => {
      capture = undefined;
      stop();
    };
    signal.addEventListener("abort", release, { once: true });
    try {
      const { response } = await dialog.showMessageBox(win, {
        type: "warning",
        title: "Скачать лог",
        message: "Команды, stdin и ответы будут записаны без маскирования.",
        detail: "Файл может содержать секреты. Продолжить выгрузку?",
        buttons: ["Отмена", "Продолжить"],
        defaultId: 0,
        cancelId: 0,
        signal,
      });
      if (!capture || !current() || response !== 1) return true;

      const server =
        address.serverId
          .replace(/[^a-zA-Z0-9._-]/g, "_")
          .replace(/^\.+/, "")
          .slice(0, 80) || "server";
      const stamp = terminalTimestamp(at).replace(" ", "_").replaceAll(":", "-");
      const { canceled, filePath } = await dialog.showSaveDialog(win, {
        title: "Скачать лог",
        defaultPath: `${server}_${stamp}.txt`,
        filters: [{ name: "Текстовый файл", extensions: ["txt"] }],
        properties: ["showOverwriteConfirmation"],
      });
      if (!capture || !current() || canceled || !filePath) return true;
      const text = formatTerminalExport(capture.snapshot, address.serverId, at);
      capture = undefined;
      await writeTerminalExport(filePath, text, signal, current);
      return true;
    } finally {
      signal.removeEventListener("abort", release);
      release();
    }
  };
}
