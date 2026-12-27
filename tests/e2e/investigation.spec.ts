import { expect } from "@playwright/test";
import type {} from "../../src/renderer/platform/ide";
import { privateContainerLog } from "../fixtures/container-engine";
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
  const report = () => desktop.evaluate(() => desktopTest.approval().report());
  const terminal = page.getByRole("region", { name: "Терминал", exact: true });
  const blocks = terminal.getByRole("article");
  const logs = blocks.filter({
    has: page.locator(".terminal-dispatch").filter({ hasText: "container logs" }),
  });
  for (const attempt of [1, 2]) {
    await desktop.evaluate(
      (_, { chatId, attempt }) =>
        desktopTest
          .approval()
          .start(
            chatId,
            `plugin-read-${attempt}`,
            undefined,
            undefined,
            "stage",
            "plugin-turn",
            true,
          ),
      { chatId, attempt },
    );
    if (attempt === 1) await page.getByRole("button", { name: "Разрешить доступ" }).click();
    await page.getByRole("button", { name: "Выполнить один раз" }).click();
    await expect(logs.nth(attempt - 1).getByLabel("Стандартный вывод")).toHaveText(
      privateContainerLog("stage", attempt),
    );
    await expect(terminal.locator("img")).toHaveCount(0);
    await expect
      .poll(async () => (await report()).toolReplies[`plugin-read-${attempt}`])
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
  const select = (name: string) =>
    page.locator("#chats").getByRole("button", { name, exact: true });
  await select("Другой чат").click();
  await expect(blocks).toHaveCount(0);
  await select("Утилита").click();
  await expect(logs).toHaveCount(2);

  const access = await page.evaluate(
    async ({ chatId, other }) => {
      const { sessionId } = await window.ide.snapshot();
      const source = { chatId, sessionId, serverId: "stage", after: 0, operationId: null };
      const page = await window.ide.readTerminal(source);
      const { id } = page.entries.find(
        ({ event }) =>
          event.kind === "sent" &&
          event.dispatch.kind === "ssh" &&
          event.dispatch.command.includes("container logs"),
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
    { chatId, other },
  );
  expect(access).toEqual({
    visible: privateContainerLog("stage"),
    unavailable: "denied",
    closed: "denied",
  });
});
