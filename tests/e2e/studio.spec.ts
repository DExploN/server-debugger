import { expect } from "@playwright/test";
import type {} from "../../src/renderer/platform/ide";
import { test } from "./desktop-fixture";

test("catalog publishes only a verified working copy", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  await desktop.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.setContentSize(1200, 900),
  );
  const chatId = await page.evaluate(() => window.ide.openChat("Проверка"));
  const read = () => page.evaluate(() => window.ide.listPlugins());
  const card = (name: string) =>
    page.getByRole("listitem").filter({ has: page.getByRole("heading", { name, exact: true }) });
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const search = (term: string) =>
    desktop.evaluate((_, { chatId, term }) => desktopTest.studio().search(chatId, term), {
      chatId,
      term,
    });
  await button("Плагины").click();
  for (const name of ["Журнал nginx", "Сравнение конфигураций nginx", "Блокировки PostgreSQL"]) {
    await expect(card(name)).toBeVisible();
  }
  await expect(button("Выполнить")).toHaveCount(0);

  const name = page.getByRole("textbox", { name: "Название" });
  const purpose = page.getByRole("textbox", { name: "Назначение" });
  const publish = button("Сохранить в каталог");
  await button("Новый плагин").click();
  await expect(name).toBeVisible();
  const studio = page.locator(".plugin-studio");
  await expect(studio).toHaveCSS("grid-template-columns", /^\d+(?:\.\d+)?px \d+(?:\.\d+)?px$/);
  await desktop.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.setContentSize(620, 520),
  );
  await expect(studio).toHaveCSS("grid-template-columns", /^\d+(?:\.\d+)?px$/);
  await name.fill("Новая утилита");
  await name.press("Tab");
  await expect(purpose).toBeFocused();
  await purpose.fill("Рабочая копия");
  await purpose.press("Tab");
  await expect(publish).toBeFocused();
  await button("Каталог").click();
  await card("Новая утилита").getByRole("button", { name: "Продолжить" }).click();
  await expect(purpose).toHaveValue("Рабочая копия");
  await button("Каталог").click();

  await desktop.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.setContentSize(1200, 900),
  );
  const before = await read();
  expect(before.map(({ id }) => id)).not.toContain("pipeline");
  expect(before.map(({ id }) => id)).not.toContain("container-restart");
  const first = before.find(({ id }) => id === "nginx-logs");
  await card("Журнал nginx").getByRole("button", { name: "Редактировать" }).click();
  await name.fill("");
  await publish.click();
  expect(await name.evaluate((input: HTMLInputElement) => input.validity.valueMissing)).toBe(true);
  await name.fill("Лог");
  await purpose.fill("");
  await publish.click();
  expect(await purpose.evaluate((input: HTMLTextAreaElement) => input.validity.valueMissing)).toBe(
    true,
  );
  await purpose.fill("Проверка 502");
  await button("Плагины").click();
  await card("Журнал nginx").getByRole("button", { name: "Продолжить" }).click();
  await expect(name).toHaveValue("Лог");
  await expect(purpose).toHaveValue("Проверка 502");
  const stale = await page.evaluate(async () => {
    const draft = await window.ide.readDraft("nginx-logs");
    await window.ide.updateDraft(draft.id, draft.revision, {
      name: draft.name,
      purpose: draft.purpose,
    });
    return window.ide.updateDraft(draft.id, draft.revision, {
      name: "Устарело",
      purpose: "Устарело",
    });
  });
  expect(stale).toEqual({ code: "CONFLICT" });
  expect(
    await page.evaluate(() =>
      window.ide.readDraft("nginx-compare").then(
        () => true,
        () => false,
      ),
    ),
  ).toBe(false);
  await purpose.fill("Проверка 502 вручную");
  await button("Плагины").click();
  await expect(page.getByRole("status")).toContainText("Черновик изменился");
  await expect(purpose).toHaveValue("Проверка 502 вручную");
  const legacy = await page.evaluate(async () => {
    const draft = await window.ide.readDraft("nginx-logs");
    return window.ide.publishDraft(draft.id, draft.base).then(
      () => "accepted",
      () => "denied",
    );
  });
  expect(legacy).toBe("denied");
  await button("Загрузить актуальную редакцию").click();

  await desktop.evaluate(() => desktopTest.studio().pausePublication());
  await publish.click();
  await expect
    .poll(() => desktop.evaluate(() => desktopTest.studio().publicationEntered()))
    .toBe(true);
  await button("Плагины").click();
  await expect(page.getByRole("heading", { name: "Студия разработки" })).toBeVisible();
  expect((await read()).find(({ id }) => id === "nginx-logs")?.revision).toBe(first?.revision);
  expect(await search("Проверка 502")).toEqual([]);
  await desktop.evaluate(() => desktopTest.studio().resumePublication());
  await expect(card("Лог")).toContainText("Проверка 502");
  const updated = (await read()).find(({ id }) => id === "nginx-logs");
  expect(updated?.revision).not.toBe(first?.revision);
  expect(await search("Проверка 502")).toEqual([
    expect.objectContaining({ id: "nginx-logs", revision: updated?.revision }),
  ]);
  expect((await read()).filter(({ id }) => id !== "nginx-logs")).toEqual(
    before.filter(({ id }) => id !== "nginx-logs"),
  );
  expect(await desktop.evaluate(() => desktopTest.studio().requests())).toEqual([]);

  await card("Лог").getByRole("button", { name: "Редактировать" }).click();
  await expect(name).toHaveValue("Лог");
  await desktop.evaluate(() => desktopTest.studio().invalidateDraft("nginx-logs"));
  await publish.click();
  await expect(page.getByRole("status")).toContainText("Комплект изменился");
  await button("Каталог").click();
  await card("Лог").getByRole("button", { name: "Продолжить" }).click();
  await publish.click();
  await expect(page.getByRole("status")).toContainText("Комплект не прошёл проверку");
  await button("Каталог").click();
  await expect(card("Лог")).toContainText("Проверка 502");
  expect((await read()).find(({ id }) => id === "nginx-logs")?.revision).toBe(updated?.revision);

  // A separate valid candidate is paused before validation so removal wins.
  await desktop.evaluate(() => desktopTest.studio().restoreDraft("nginx-logs"));
  await card("Лог").getByRole("button", { name: "Продолжить" }).click();
  await desktop.evaluate(() => desktopTest.studio().pausePublication());
  await publish.click();
  await expect
    .poll(() => desktop.evaluate(() => desktopTest.studio().publicationEntered()))
    .toBe(true);
  await desktop.evaluate(() => desktopTest.studio().deleteBundle("nginx-logs"));
  await expect.poll(() => search("Проверка 502")).toEqual([]);
  await desktop.evaluate(() => desktopTest.studio().resumePublication());
  await expect(page.getByRole("status")).toContainText("Комплект изменился");
  await button("Каталог").click();
  await expect(card("Лог")).toContainText("Рабочая редакция недоступна");
  expect(await search("Проверка 502")).toEqual([]);
});

test("edited SSH and SQL approvals open separate drafts and return to diagnostics", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  await desktop.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.setContentSize(1200, 900),
  );
  const chatId = await page.evaluate(async () => {
    const id = await window.ide.openChat("Расследование");
    await window.ide.setServers(id, ["stage"]);
    return id;
  });
  const connectionId = await page.evaluate(
    (chatId) =>
      window.ide.connectDb({
        chatId,
        serverId: "stage",
        engine: "postgres",
        database: "shop-db",
        username: "fixture-user",
        password: "fixture-password",
      }),
    chatId,
  );
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const composer = page.getByRole("textbox", { name: "Сообщение" });
  const visibleSource = page.locator('pre[aria-label="Исходный текст"]');
  const result = page.locator("[data-result-id]");
  await composer.fill("Несохранённый ввод");
  await page.evaluate(
    ({ chatId, connectionId }) => window.ide.submitSql(chatId, { connectionId, sql: "SELECT 42" }),
    { chatId, connectionId },
  );
  await button("Проверить запрос").click();
  const review = page.getByRole("dialog", { name: "Подтверждение запроса" });
  await review.getByRole("radio", { name: "Сохранить как @result" }).check();
  await review.getByRole("button", { name: "Обновить предложение" }).click();
  await review.getByRole("button", { name: "Выполнить" }).click();
  await expect(result).toHaveCount(1);
  const originalId = await result.getAttribute("data-result-id");

  const ssh = (call: string) =>
    desktop.evaluate(
      (_, { chatId, call }) => desktopTest.approval().start(chatId, call, "hostname"),
      { chatId, call },
    );
  await ssh("text-studio-ssh");
  await page
    .getByRole("region", { name: "Согласование команды" })
    .getByRole("textbox", { name: "Команда" })
    .fill("whoami");
  await button("Проверить редакцию").click();
  await button("Создать плагин").click();
  await expect(visibleSource).toHaveText("whoami");
  const discussion = page.getByRole("textbox", { name: "Запрос разработки" });
  await discussion.fill("Проверь параметры");
  await page
    .getByRole("region", { name: "Обсуждение" })
    .getByRole("button", { name: "Отправить" })
    .click();
  await expect(page.getByText("Параметры проверены")).toBeVisible();
  await button("Каталог").click();
  await page
    .getByRole("listitem")
    .filter({ hasText: "SSH command" })
    .getByRole("button", { name: "Продолжить" })
    .click();
  await expect(page.getByText("Параметры проверены")).toBeVisible();
  await button("К чату").click();
  await expect(composer).toHaveValue("Несохранённый ввод");
  await expect(result).toHaveAttribute("data-result-id", originalId ?? "");

  await desktop.evaluate(
    (_, { chatId, connectionId }) =>
      desktopTest.sql().start(chatId, connectionId, "studio-sql", "sql-exec"),
    { chatId, connectionId },
  );
  await button("Проверить запрос").click();
  await review.getByRole("textbox", { name: "SQL-запрос", exact: true }).fill("SELECT 42;");
  await review.getByRole("button", { name: "Обновить предложение" }).click();
  await review.getByRole("button", { name: "Создать плагин" }).click();
  await expect(visibleSource).toHaveText("SELECT 42;");
  await expect(page.getByText("Параметры проверены")).toHaveCount(0);
  await button("К чату").click();

  await desktop.evaluate(
    (_, { chatId, connectionId }) =>
      desktopTest.sql().start(chatId, connectionId, "studio-private", "sql-exec"),
    { chatId, connectionId },
  );
  await button("Проверить запрос").click();
  const secret = "SELECT 'password=fixture-only'";
  await review.getByRole("textbox", { name: "SQL-запрос", exact: true }).fill(secret);
  await review.getByRole("button", { name: "Обновить предложение" }).click();
  await review.getByRole("button", { name: "Создать плагин" }).click();
  await expect(
    page.getByText("Текст может содержать закрытые данные и остался в диагностике."),
  ).toBeVisible();
  await expect(page.locator(".plugin-studio")).not.toContainText(secret);
  await button("К чату").click();
  await expect(composer).toHaveValue("Несохранённый ввод");
  await expect(result).toHaveAttribute("data-result-id", originalId ?? "");
  expect(await page.evaluate(async () => (await window.ide.snapshot()).chats)).toHaveLength(1);
  expect((await desktop.evaluate(() => desktopTest.approval().report())).executedTexts).toEqual([]);
  expect((await desktop.evaluate(() => desktopTest.sql().report())).starts).toHaveLength(1);
  const requests = await desktop.evaluate(() => desktopTest.studio().requests());
  expect(requests).toHaveLength(1);
  expect(requests[0]).toContain('"approvedSource":"whoami"');
});
