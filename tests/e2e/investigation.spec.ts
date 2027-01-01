import { expect } from "@playwright/test";
import type {} from "../../src/renderer/platform/ide";
import { investigationCommand, investigationOutput } from "../fixtures/investigation";
import { test } from "./desktop-fixture";

test.use({ trace: "off", screenshot: "off", video: "off" });

test("private log lookup follows the original operation and living chat", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  await desktop.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1440, 900);
  });
  const [chatId, other] = await page.evaluate(async () => {
    const chat = await window.ide.openChat("Утилита");
    const other = await window.ide.openChat("Другой чат");
    for (const id of [chat, other]) await window.ide.setServers(id, ["stage"]);
    return [chat, other];
  });
  const select = (name: string) => page.locator("#chats").getByTitle(name, { exact: true });
  await select("Утилита").click();
  await expect(page.locator("#messages")).toHaveAttribute("data-chat-id", chatId);
  const report = () => desktop.evaluate(() => desktopTest.approval().report());
  const terminal = page.getByRole("region", { name: "Терминал", exact: true });
  const blocks = terminal.getByRole("article");
  const logs = blocks.filter({
    has: page.locator(".terminal-dispatch").filter({ hasText: investigationCommand }),
  });
  for (const attempt of [1, 2]) {
    await desktop.evaluate(
      (_, { chatId, attempt, command }) =>
        desktopTest
          .approval()
          .start(
            chatId,
            `text-plugin-read-${attempt}`,
            command,
            undefined,
            "stage",
            "plugin-turn",
            true,
          ),
      { chatId, attempt, command: investigationCommand },
    );
    await page.getByRole("button", { name: "Выполнить", exact: true }).click();
    await expect(logs.nth(attempt - 1).getByLabel("Стандартный вывод")).toHaveText(
      investigationOutput,
    );
    await expect(terminal.locator("img")).toHaveCount(0);
    await expect
      .poll(async () => (await report()).toolReplies[`text-plugin-read-${attempt}`])
      .toEqual({ status: "ok" });
  }

  await desktop.evaluate(
    (_, id) =>
      desktopTest
        .approval()
        .start(id, "hostname-diagnostic", undefined, undefined, "stage", "1", false, true),
    chatId,
  );
  await expect(blocks.filter({ hasText: "fixture-host" })).toHaveCount(1);
  await select("Другой чат").click();
  await expect(blocks).toHaveCount(0);
  await select("Утилита").click();
  await expect(logs).toHaveCount(2);

  const access = await page.evaluate(
    async ({ chatId, other, command }) => {
      const { sessionId } = await window.ide.snapshot();
      const source = { chatId, sessionId, serverId: "stage", after: 0, operationId: null };
      const page = await window.ide.readTerminal(source);
      const { id } = page.entries.find(
        ({ event }) =>
          event.kind === "sent" &&
          event.dispatch.kind === "ssh" &&
          event.dispatch.command === command,
      )!.operation;
      const read = (address: typeof source) =>
        window.ide.readTerminal({ ...address, operationId: id }).then(
          ({ entries }) =>
            entries
              .flatMap(({ event }) =>
                event.kind === "output" && event.text !== null ? [event.text] : [],
              )
              .join(""),
          () => "denied",
        );
      const visible = await read(source);
      const unavailable = await read({ ...source, chatId: other });
      await window.ide.closeChat(chatId);
      const closed = await read(source);
      return { visible, unavailable, closed };
    },
    { chatId, other, command: investigationCommand },
  );
  expect(access).toEqual({
    visible: investigationOutput,
    unavailable: "denied",
    closed: "denied",
  });
});
