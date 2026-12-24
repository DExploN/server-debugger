import { expect, type Page } from "@playwright/test";
import type {} from "../../src/renderer/platform/ide";
import { test } from "./desktop-fixture";

const prod = "proxy_read_timeout 30s;";
const stage = "proxy_read_timeout 60s;";

async function openComparison(page: Page) {
  const chat = await page.evaluate(async () => {
    const id = await window.ide.openChat("Конфигурации");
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

test("comparison revisions and confirmation are bound to the visible destination", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  const chat = await openComparison(page);
  const offer = () =>
    desktop.evaluate((_, id) => desktopTest.comparison().offer(id, "offer"), chat);
  expect(await offer()).toEqual({ status: "ok" });
  expect(await offer()).toEqual({ status: "ok" });
  const { card, dialog, reverse, compare } = compareControls(page);
  await expect(card).toHaveCount(1);
  await expect(card.getByLabel("Источник")).toHaveValue("prod");
  await expect(card.getByLabel("Назначение")).toHaveValue("stage");
  await reverse();
  await expect(card.getByRole("button", { name: "Сравнить", exact: true })).toBeEnabled();
  const stale = await page.evaluate(async () => {
    const offer = (await window.ide.snapshot()).chats[0]?.comparisons?.[0];
    if (!offer) throw new Error("No comparison");
    window.__comparison = window.ide.compareFiles(offer.id, offer.from, offer.to);
    return offer;
  });
  const read = page.getByRole("region", { name: "Чтение файла через SFTP" });
  for (const target of ["test-stage", "test-prod"]) {
    await expect(read).toContainText(target);
    await read.getByRole("button", { name: "Прочитать" }).click();
  }
  const oldId = await page.evaluate(async () => {
    const diff = await window.__comparison;
    if (diff?.kind !== "different") throw new Error("Expected differences");
    return diff.id;
  });
  await reverse();
  await expect(card.getByLabel("Источник")).toHaveValue("prod");
  await reverse();
  await expect(card.getByLabel("Источник")).toHaveValue("stage");
  expect(await page.evaluate((id) => window.ide.requestCopy(id), oldId)).toBe("STALE");
  await expect(dialog).toHaveCount(0);
  const report = () => desktop.evaluate(() => desktopTest.comparison().report());
  expect((await report()).writes).toEqual([]);

  await compare("test-stage", "test-prod");
  const copy = card.getByRole("button", { name: "Копировать test-stage → test-prod" });
  await copy.click();
  await expect(dialog).toContainText("Без перезапуска nginx");
  await expect(dialog.getByLabel("Различия")).toHaveText(`− ${prod}\n+ ${stage}`);
  await dialog.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(card.getByRole("heading")).toBeFocused();
  expect((await report()).writes).toEqual([]);

  await compare("test-stage", "test-prod");
  await copy.click();
  const decision = await page.evaluate(async () => {
    const prompt = (await window.ide.snapshot()).chats[0]?.prompts?.[0];
    if (prompt?.kind !== "file-copy") throw new Error("Missing copy review");
    return prompt.id;
  });
  await page.evaluate(({ id, to, from }) => window.ide.changePair(id, to, from), stale);
  await expect(dialog).toHaveCount(0);
  expect(
    await page.evaluate(
      (id) => window.ide.replyPrompt(id, { kind: "allow" }).catch((error: Error) => error.message),
      decision,
    ),
  ).toBe("DENIED");
  expect((await report()).writes).toEqual([]);

  await expect(card.getByLabel("Источник")).toHaveValue("prod");
  await reverse();
  await compare("test-stage", "test-prod");
  await copy.click();
  await dialog.getByRole("button", { name: "Перезаписать на test-prod" }).click();
  await expect(card.getByRole("status")).toHaveText("Файл перезаписан.");
  expect(await report()).toMatchObject({ writes: ["prod"], files: { prod: stage, stage } });
  await expect(page.getByText("SFTP · prod · Выполнено").last()).toBeVisible();

  await compare("test-stage", "test-prod");
  await expect(card).toContainText("Файлы совпадают");
  await expect(copy).toHaveCount(0);
  expect((await report()).writes).toEqual(["prod"]);

  await desktop.evaluate((_, text) => desktopTest.comparison().change("prod", text), prod);
  await reverse();
  await compare("test-prod", "test-stage");
  await card.getByRole("button", { name: "Копировать test-prod → test-stage" }).click();
  await dialog.getByRole("button", { name: "Перезаписать на test-stage" }).click();
  await expect(card.getByRole("status")).toHaveText("Файл перезаписан.");
  expect(await report()).toMatchObject({ writes: ["prod", "stage"], files: { prod, stage: prod } });
  const journal = await desktop.evaluate(
    async () => (await desktopTest.approval().report()).journal,
  );
  expect(
    journal
      .filter((entry) => entry.type === "SFTP" && entry.action === "copy")
      .map(({ target }) => target),
  ).toEqual(["prod", "stage"]);
  expect(JSON.stringify(journal)).not.toMatch(/proxy_read_timeout/);
});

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

test("an unselected or identical destination cannot start a comparison", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  const chat = await page.evaluate(async () => {
    const id = await window.ide.openChat("Один узел");
    await window.ide.setServers(id, ["prod"]);
    return id;
  });
  expect(
    await desktop.evaluate((_, id) => desktopTest.comparison().offer(id, "single"), chat),
  ).toEqual({ status: "ok" });
  const { card, read, dialog } = compareControls(page);
  const compare = card.getByRole("button", { name: "Сравнить", exact: true });
  await expect(card.getByLabel("Назначение")).toHaveValue("");
  await expect(compare).toBeDisabled();
  await card.getByLabel("Назначение").selectOption("prod");
  await expect(compare).toBeDisabled();
  expect(
    await page.evaluate(async () => {
      const proposal = (await window.ide.snapshot()).chats[0]?.comparisons?.[0];
      if (!proposal) throw new Error("Missing comparison");
      return window.ide.compareFiles(proposal.id, proposal.from, proposal.to);
    }),
  ).toEqual({ kind: "unavailable", reason: "stale" });
  await expect(read).toHaveCount(0);
  await expect(dialog).toHaveCount(0);
  expect(await desktop.evaluate(() => desktopTest.comparison().report())).toMatchObject({
    reads: [],
    writes: [],
  });
});

test("the comparison survives a chat switch and is revoked with its tool revision", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  const chat = await openComparison(page);
  await page.evaluate(() => window.ide.openChat("Другой чат"));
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
