import { expect, type Page } from "@playwright/test";
import type {} from "../../src/renderer/platform/ide";
import { test } from "./desktop-fixture";

const prod = "proxy_read_timeout 30s;";
const stage = "proxy_read_timeout 60s;";

async function openComparison(page: Page) {
  const chat = await page.evaluate(async () => {
    const id = await window.ide.openChat("Конфигурации", "fixture");
    await window.ide.setServers(id, ["stage", "prod"]);
    return id;
  });
  return chat;
}

function compareControls(page: Page) {
  const card = page.getByRole("region", { name: "Сравнение конфигураций nginx" });
  const read = page.getByRole("region", { name: "Чтение файла через SFTP" });
  const dialog = page.getByRole("dialog", { name: "Подтвердите перезапись" });
  const reverse = () => card.getByRole("button", { name: "Поменять направление" }).click();
  const compare = async (from: string, to: string) => {
    await card.getByRole("button", { name: "Сравнить", exact: true }).click();
    for (const target of [from, to]) {
      await expect(read).toContainText(target);
      await read.getByRole("button", { name: "Прочитать" }).click();
    }
  };
  return { card, read, dialog, reverse, compare };
}

test("an external edit or a failed destination read leaves no copy action", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  const chat = await openComparison(page);
  expect(
    await desktop.evaluate((_, id) => desktopTest.comparison().offer(id, "conflict"), chat),
  ).toEqual({ status: "ok" });
  const { card, dialog, compare } = compareControls(page);
  await compare("test-prod", "test-stage");
  const copy = card.getByRole("button", { name: "Копировать test-prod → test-stage" });
  await copy.click();
  const changed = "proxy_read_timeout 45s;";
  await desktop.evaluate((_, text) => desktopTest.comparison().change("stage", text), changed);
  await dialog.getByRole("button", { name: "Перезаписать на test-stage" }).click();
  await expect(card.getByRole("status")).toHaveText("Содержимое изменилось. Сравните файлы снова.");
  await expect(copy).toHaveCount(0);
  await desktop.evaluate(() => desktopTest.comparison().failRead("stage"));
  await compare("test-prod", "test-stage");
  await expect(card.getByRole("alert")).toHaveText("Нет прав на чтение файла назначения.");
  await expect(copy).toHaveCount(0);
  expect(await desktop.evaluate(() => desktopTest.comparison().report())).toMatchObject({
    writes: [],
    files: { prod, stage: changed },
  });
});

test("the comparison survives a chat switch and is revoked with its tool revision", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  const chat = await openComparison(page);
  await page.evaluate(() => window.ide.openChat("Другой чат", "fixture"));
  await desktop.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1200, 900);
  });
  const sidebar = page.getByRole("complementary", { name: "Список чатов" });
  await sidebar.getByTitle("Конфигурации", { exact: true }).click();
  expect(
    await desktop.evaluate((_, id) => desktopTest.comparison().offer(id, "revision", true), chat),
  ).toEqual({ status: "ok" });
  const { card, read, dialog, reverse } = compareControls(page);
  const escaped = "/etc/nginx/nginx\\u0020\\u0020\\u0009\\u202e.conf";
  await expect(card.getByText(escaped, { exact: true })).toBeVisible();
  await reverse();
  await expect(card.getByLabel("Источник")).toHaveValue("stage");
  await expect(card.locator("label").filter({ hasText: "Источник" })).toContainText(escaped);
  await card.getByRole("button", { name: "Сравнить", exact: true }).click();
  await expect(read).toContainText(escaped);
  await read.getByRole("button", { name: "Прочитать" }).click();
  await expect(read).toContainText("test-prod");
  await expect(read).toContainText("/etc/nginx/nginx.conf");
  await sidebar.getByTitle("Другой чат", { exact: true }).click();
  await expect(read).toHaveCount(0);
  await sidebar.getByTitle("Конфигурации", { exact: true }).click();
  await read.getByRole("button", { name: "Прочитать" }).click();
  await card.getByRole("button", { name: "Копировать test-stage → test-prod" }).click();
  await expect(dialog.getByText(`Источник ${escaped} на test-stage`)).toBeVisible();
  await expect(dialog.getByText("Назначение /etc/nginx/nginx.conf на test-prod")).toBeVisible();
  const decision = await page.evaluate(async (id) => {
    const prompt = (await window.ide.snapshot()).chats.find((chat) => chat.id === id)?.prompts?.[0];
    if (prompt?.kind !== "file-copy") throw new Error("Missing copy review");
    return prompt.id;
  }, chat);
  await desktop.evaluate(() => desktopTest.comparison().removeTool());
  await expect(dialog).toHaveCount(0);
  await expect(card).toHaveCount(0);
  expect(
    await page.evaluate(
      (id) => window.ide.replyPrompt(id, { kind: "allow" }).catch((error: Error) => error.message),
      decision,
    ),
  ).toBe("DENIED");
  expect(await desktop.evaluate(() => desktopTest.comparison().report())).toMatchObject({
    reads: ["stage", "prod"],
    writes: [],
    files: { prod, stage },
  });
});

test("trusted roots are required and an audit failure preserves successful replacement", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  const chat = await openComparison(page);
  expect(
    await desktop.evaluate((_, id) => desktopTest.comparison().offer(id, "audit"), chat),
  ).toEqual({ status: "ok" });
  const { card, read, dialog, compare } = compareControls(page);
  await compare("test-prod", "test-stage");
  await card.getByRole("button", { name: "Копировать test-prod → test-stage" }).click();
  await desktop.evaluate(() => desktopTest.comparison().failCopyAudit());
  await dialog.getByRole("button", { name: "Перезаписать на test-stage" }).click();
  await expect(card.getByRole("status")).toHaveText(
    "Файл перезаписан. Не удалось сохранить итог в журнале.",
  );
  await desktop.evaluate(() => desktopTest.comparison().removeTrustedRoots());
  await card.getByRole("button", { name: "Сравнить", exact: true }).click();
  await expect(card.getByRole("alert")).toHaveText(
    "Для выбранных узлов не настроена доверенная область SFTP.",
  );
  await expect(read).toHaveCount(0);
  expect(await desktop.evaluate(() => desktopTest.comparison().report())).toMatchObject({
    reads: ["prod", "stage"],
    writes: ["stage"],
    files: { prod, stage: prod },
  });
});

declare global {
  interface Window {
    __comparison?: ReturnType<Window["ide"]["compareFiles"]>;
  }
}
