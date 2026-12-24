import { expect } from "@playwright/test";
import type {} from "../../src/renderer/platform/ide";
import { test } from "./desktop-fixture";

test("selects servers and switches diagnostic drafts with the keyboard", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  const [a, b] = await page.evaluate(async () => [
    await window.ide.openChat("Расследование A"),
    await window.ide.openChat("Расследование B"),
  ]);
  await desktop.evaluate(() => desktopTest.showDiagnostics([]));

  const draft = page.getByRole("textbox", { name: "Сообщение" });
  const servers = page.getByRole("button", { name: "Серверы", exact: true });
  const dialog = page.getByRole("dialog");
  const title = page.locator("h1");

  await expect(title).toHaveText("Расследование A");
  await expect(servers).toBeEnabled();
  await draft.focus();
  await page.keyboard.type("Draft A");
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("checkbox", { name: "test-prod" })).toBeFocused();
  await page.keyboard.press("Space");
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("checkbox", { name: "test-stage" })).toBeFocused();
  await page.keyboard.press("Space");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(draft).toHaveValue("Draft A");

  await desktop.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(800, 761);
  });
  await expect(page.locator("#sidebar")).toBeHidden();
  const toggle = page.getByRole("button", { name: "Список чатов", exact: true });
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#sidebar")).toBeVisible();
  await page.keyboard.press("Control+k");
  await expect(dialog.getByRole("searchbox")).toBeFocused();
  await page.keyboard.type("B");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(title).toHaveText("Расследование B");
  await expect(page.locator("#sidebar")).toBeHidden();
  await expect(draft).toHaveValue("");
  await expect(draft).toHaveCSS("min-height", "42px");

  await servers.focus();
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("checkbox", { name: "test-prod" })).not.toBeChecked();
  await expect(dialog.getByRole("checkbox", { name: "test-stage" })).not.toBeChecked();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Space");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.ide.snapshot().then(({ chats }) => chats.map(({ serverIds }) => serverIds)),
      ),
    )
    .toEqual([["prod", "stage"], ["stage"]]);

  await desktop.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(800, 760);
  });
  await expect(draft).toHaveCSS("min-height", "36px");
  await draft.focus();
  await page.keyboard.type("Draft B");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("second line");
  await expect(draft).toHaveValue("Draft B\nsecond line");

  await desktop.evaluate(
    (_electron, id) =>
      desktopTest.showDiagnostics(
        ["prod", "stage"].map((serverId, index) => ({
          seq: index + 1,
          chatId: id,
          version: 1,
          session: "local",
          chat: "Расследование A",
          target: serverId,
          type: "SSH",
          status: index === 0 ? "ok" : "error",
          at: "2026-12-24T12:00:00.000Z",
          completedAt: "2026-12-24T12:00:01.000Z",
          stdout: `Ответ nginx: ${serverId}`,
          ...(index === 1 && { stderr: "Диагностика SSH", error: "Сбой SSH" }),
          truncated: index === 1,
        })),
        {
          chatId: id,
          availability: "connected",
          partial: false,
          turns: [
            {
              id: "turn",
              status: "completed",
              messages: [
                {
                  id: "question",
                  role: "user",
                  complete: true,
                  text: "Проверь nginx на обоих серверах",
                },
              ],
            },
          ],
        },
      ),
    a,
  );
  await expect(page.locator(".chat-action")).toHaveCount(0);
  await page.keyboard.press("Control+k");
  await page.keyboard.type("Разработка");
  await expect(dialog.getByText("Нет совпадений")).toBeVisible();
  await page.keyboard.press("Control+a");
  await page.keyboard.type("A");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(title).toHaveText("Расследование A");
  await expect(draft).toHaveValue("Draft A");
  await expect(page.getByText("Проверь nginx на обоих серверах")).toBeVisible();
  await expect(page.locator(".chat-action")).toHaveCount(2);
  await page.getByText("SSH · prod · Выполнено").press("Enter");
  await expect(page.getByText("Ответ nginx: prod")).toBeVisible();
  const stageAction = page.getByText("SSH · stage · Ошибка");
  await stageAction.press("Enter");
  await expect(page.getByText("Ответ nginx: stage")).toBeVisible();
  await expect(page.getByText("Диагностика SSH")).toBeVisible();
  await expect(page.getByText("Сбой SSH")).toBeVisible();
  await expect(page.getByText("Вывод усечён.")).toBeVisible();
  await expect(stageAction).toBeFocused();

  await desktop.evaluate(() => desktopTest.holdNextRead());
  await page.evaluate((id) => window.ide.setServers(id, ["prod"]), b);
  await desktop.evaluate(() => desktopTest.waitForHeldRead());
  await expect(page.getByText("Обновляется сессия. Отправка пока недоступна.")).toBeVisible();
  await expect(stageAction).toBeFocused();
  await expect(page.getByText("Вывод усечён.")).toBeVisible();
  await desktop.evaluate(() => desktopTest.releaseRead(false));
  await expect(page.getByText("Обновляется сессия. Отправка пока недоступна.")).toHaveCount(0);
  await expect(stageAction).toBeFocused();
  await expect(page.getByText("Вывод усечён.")).toBeVisible();

  await page.evaluate((id) => window.ide.setServers(id, ["stage"]), a);
  await expect(page.locator(".chat-action")).toHaveCount(1);
  await page.evaluate((id) => window.ide.closeChat(id), a);
  await expect(title).toHaveText("Расследование B");
  await expect(draft).toHaveValue("Draft B\nsecond line");
  expect((await page.evaluate(() => window.ide.snapshot())).chats.map(({ id }) => id)).toEqual([b]);

  await toggle.focus();
  await page.keyboard.press("Enter");
  const create = page.getByRole("button", { name: "Новый чат" });
  await create.focus();
  await page.keyboard.press("Enter");
  await expect(title).toHaveText("Новый чат");
  await expect(draft).toHaveValue("");
});

test("a new chat never shows another draft while awaiting its snapshot", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  await desktop.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1100, 761);
  });
  await page.evaluate(async () => {
    await window.ide.openChat("A");
    await window.ide.openChat("B");
  });
  const draft = page.getByRole("textbox", { name: "Сообщение" });
  await draft.fill("Черновик A");
  await page.getByRole("button", { name: "B", exact: true }).click();
  await draft.fill("Черновик B");

  await desktop.evaluate(() => desktopTest.holdNextRead());
  await page.getByRole("button", { name: "Новый чат", exact: true }).click();
  await desktop.evaluate(() => desktopTest.waitForHeldRead());
  await expect(page.getByText("Открывается новый чат…")).toBeVisible();
  await expect(draft).toBeDisabled();
  await page.keyboard.type("Текст во время ожидания");
  await desktop.evaluate(() => desktopTest.releaseRead(false));
  await expect(page.getByRole("heading", { name: "Новый чат" })).toBeVisible();
  await expect(draft).toBeEnabled();
  await expect(draft).toBeEmpty();
  await page.getByRole("button", { name: "A", exact: true }).click();
  await expect(draft).toHaveValue("Черновик A");
  await page.getByRole("button", { name: "B", exact: true }).click();
  await expect(draft).toHaveValue("Черновик B");
});
