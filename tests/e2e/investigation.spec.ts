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
    const chat = await window.ide.openChat("Утилита", "fixture");
    const other = await window.ide.openChat("Другой чат", "fixture");
    for (const id of [chat, other]) await window.ide.setServers(id, ["stage"]);
    return [chat, other];
  });
  const report = () => desktop.evaluate(() => desktopTest.approval().report());
  const command = page.getByRole("region", { name: "Согласование команды" });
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
    const actions = page.locator(".chat-action").filter({ hasText: "SSH · stage · Выполнено" });
    await expect(actions).toHaveCount(attempt);
    const action = actions.nth(attempt - 1);
    const summary = action.locator("summary");
    await summary.click();
    await expect(action.getByLabel("Стандартный вывод")).toHaveText(
      privateContainerLog("stage", attempt),
    );
    await summary.click();
    await expect(action.getByLabel("Стандартный вывод")).toHaveCount(0);
    expect((await report()).toolReplies[`plugin-read-${attempt}`]).toEqual({ status: "ok" });
  }

  await desktop.evaluate(
    (_, id) => desktopTest.approval().start(id, "text-non-log", "hostname"),
    chatId,
  );
  await command.getByRole("button", { name: "Выполнить", exact: true }).click();
  await expect.poll(async () => (await report()).journal.length).toBe(3);
  const [first, second, unrelated] = (await report()).journal.map(({ seq }) => seq);
  if (first === undefined || second === undefined || unrelated === undefined)
    throw new Error("Missing observed operation numbers");
  const firstAction = page
    .locator(".chat-action")
    .filter({ hasText: "SSH · stage · Выполнено" })
    .first()
    .locator("summary");
  await firstAction.click();
  await expect(page.getByLabel("Стандартный вывод")).toHaveText(privateContainerLog("stage"));
  await firstAction.click();
  await desktop.evaluate(
    (_, id) =>
      desktopTest
        .approval()
        .start(id, "hostname-diagnostic", undefined, undefined, "stage", "1", false, true),
    chatId,
  );
  const hostname = page
    .locator(".chat-action")
    .filter({ hasText: "SSH · stage · Выполнено" })
    .nth(3);
  await hostname.locator("summary").click();
  await expect(hostname.getByLabel("Стандартный вывод")).toHaveText("fixture-host");
  const select = (name: string) =>
    page.locator("#chats").getByRole("button", { name, exact: true });
  await select("Другой чат").click();
  await expect(page.getByLabel("Стандартный вывод")).toHaveCount(0);
  await select("Утилита").click();
  await expect(page.getByLabel("Стандартный вывод")).toHaveCount(0);

  const access = await page.evaluate(
    async ({ chatId, other, first, second, unrelated }) => {
      const read = (chat: string, seq: number) =>
        window.ide.readContainerLog(chat, seq).then(
          ({ stdout }) => stdout,
          (error: Error) => error.message,
        );
      const visible = await Promise.all([read(chatId, first), read(chatId, second)]);
      const unavailable = await Promise.all([read(other, first), read(chatId, unrelated)]);
      await window.ide.closeChat(chatId);
      const closed = await Promise.all([read(chatId, first), read(chatId, second)]);
      return { visible, unavailable, closed };
    },
    { chatId, other, first, second, unrelated },
  );
  expect(access).toEqual({
    visible: [privateContainerLog("stage", 1), privateContainerLog("stage", 2)],
    unavailable: ["DENIED", "DENIED"],
    closed: ["DENIED", "DENIED"],
  });
});
