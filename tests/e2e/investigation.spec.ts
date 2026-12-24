import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import type {} from "../../src/renderer/platform/ide";
import { privateContainerLog } from "../fixtures/container-engine";
import { leakSites } from "../fixtures/leaks";
import { archiveEntries } from "../fixtures/archive";
import {
  editHostname,
  findNginx,
  inspectBoth,
  offerComparison,
  restartStage,
} from "../fixtures/operator-session";
import { test } from "./desktop-fixture";
import { resizeWindow } from "./reference";

test.use({ trace: "off", screenshot: "off", video: "off" });

async function selectAndSend(page: Page, text: string, keyboard: boolean) {
  const draft = page.getByRole("textbox", { name: "Сообщение" });
  const server = page.getByRole("button", { name: "Серверы", exact: true });
  const dialog = page.getByRole("dialog");
  await draft.fill(text);
  await activate(server, keyboard);
  for (const target of ["test-prod", "test-stage"]) {
    const checkbox = dialog.getByRole("checkbox", { name: target });
    if (keyboard) await pressByTab(checkbox, "Space");
    else await checkbox.check();
  }
  await activate(dialog.getByRole("button", { name: "Применить" }), keyboard);
  if (keyboard) await pressByTab(draft, "Enter");
  else await page.getByRole("button", { name: "Отправить" }).click();
}

async function pressByTab(control: Locator, key: string) {
  await expect(control).toBeEnabled();
  const page = control.page();
  for (let index = 0; index < 100; index++) {
    if (await control.evaluate((element) => element === document.activeElement)) {
      await page.keyboard.press(key);
      return;
    }
    await page.keyboard.press("Tab");
  }
  await expect(control).toBeFocused();
}

async function activate(control: Locator, keyboard: boolean) {
  if (keyboard) await pressByTab(control, "Enter");
  else await control.click();
}

async function loginDatabase(page: Page, keyboard: boolean) {
  const login = page.getByRole("dialog", { name: "Подключение к базе данных" });
  await expect(login.getByRole("button", { name: "Подключиться" })).toBeDisabled();
  const server = login.getByLabel("Сервер");
  if (keyboard) {
    await pressByTab(server, "Home");
    await page.keyboard.press("ArrowDown");
    await expect(server).toHaveValue("prod");
  } else {
    await server.selectOption("prod");
  }
  await login.getByLabel("База данных").fill("shop-db");
  await login.getByLabel("Пользователь").fill("operator-fixture");
  await login.getByLabel("Пароль").fill("isolated-fixture");
  await activate(login.getByRole("button", { name: "Подключиться" }), keyboard);
  await expect(login).toHaveCount(0);
}

for (const keyboard of [false, true]) {
  test.describe(keyboard ? "keyboard" : "mouse", () => {
    test("read both targets or only the granted one", async ({ desktop, profile }) => {
      const page = await desktop.firstWindow();
      await resizeWindow(desktop, page, { width: 1440, height: 900 });
      await desktop.evaluate(() => desktopTest.operator());
      const access = page.getByRole("region", { name: "Разрешить доступ к контейнеру?" });
      const template = page.getByRole("region", { name: "Чтение по шаблону" });
      const report = () => desktop.evaluate(() => desktopTest.approval().report());
      const instance = (serverId: string) => (serverId === "prod" ? "3" : "1").repeat(64);
      const markers = ["prod", "stage"].map((target) => `fixture private logs ${target}`);
      const requests: string[] = [];
      page.on("request", (request) => {
        if (request.url().startsWith("https://")) requests.push(request.url());
      });
      let primary: { chatId: string; seq: number } | undefined;

      for (const partial of [false, true]) {
        const before = await report();
        await activate(page.locator(".new-chat"), keyboard);
        await expect(page.getByRole("heading", { name: "Новый чат" })).toBeVisible();
        const chatId = await page.evaluate(
          async () => (await window.ide.snapshot()).chats.at(-1)?.id,
        );
        if (!chatId) throw new Error("Missing fixture chat");
        await selectAndSend(page, inspectBoth, keyboard);
        await expect(page.getByText("Выполняется диагностика…")).toBeVisible();
        for (const id of ["prod", "stage"]) {
          await expect(access).toContainText(new RegExp(`\\b${id}\\b`));
          await expect(access).toContainText(instance(id));
          const denied = partial && id === "stage";
          await activate(
            access.getByRole("button", { name: denied ? "Отклонить" : "Разрешить доступ" }),
            keyboard,
          );
          if (denied) {
            await expect(
              page.getByText("test-stage · Доступ отклонён", { exact: true }),
            ).toBeVisible();
          } else {
            await expect(template).toContainText(instance(id));
            await expect(template).toContainText(new RegExp(`\\b${id}\\b`));
            await activate(template.getByRole("button", { name: "Выполнить один раз" }), keyboard);
          }
        }

        await expect(
          page.getByText(
            partial ? "test-stage · Доступ отклонён" : "test-stage · Журнал nginx прочитан",
            { exact: true },
          ),
        ).toBeVisible();
        await expect(page.getByText("Выполняется диагностика…")).toHaveCount(0);
        const after = await report();
        const issued = after.commands.slice(before.commands.length);
        const actualEffects = issued.filter(({ text }) => !text.includes(" inspect --format "));
        const expectedServers = partial ? ["prod"] : ["prod", "stage"];
        expect(actualEffects).toEqual(
          expectedServers.map((serverId) => ({
            serverId,
            text: `/usr/bin/docker --host=unix:///var/run/docker.sock container logs --since=2m --tail=50 -- ${instance(serverId)}`,
          })),
        );
        const starts = after.containerStarts.slice(before.containerStarts.length);
        const turn = await page.evaluate(async (id) => {
          const chat = (await window.ide.snapshot()).chats.find(({ id: chat }) => chat === id);
          return chat?.agent?.turns.at(-1);
        }, chatId);
        expect(turn?.status).toBe("completed");
        expect(starts).toEqual(
          expectedServers.map((target, index) => ({
            callId: `logs-${turn?.id}-${target}`,
            chatId,
            seq: before.journal.length + index + 1,
            target,
            container: { id: instance(target), operation: "logs" },
          })),
        );
        expect(after.journal.slice(before.journal.length)).toMatchObject(
          starts.map(({ chatId, seq, target, container }) => ({ chatId, seq, target, container })),
        );
        for (const id of ["prod", "stage"]) {
          const text = expectedServers.includes(id)
            ? `test-${id} · Журнал nginx прочитан`
            : `test-${id} · Доступ отклонён`;
          expect(
            turn?.messages.filter((message) => message.id === `logs-${turn.id}-${id}`),
          ).toEqual([{ id: `logs-${turn?.id}-${id}`, role: "assistant", text, complete: true }]);
          await expect(page.getByText(text, { exact: true })).toHaveCount(1);
        }
        for (const { target } of starts) {
          const action = page
            .locator(".chat-action")
            .filter({ hasText: `SSH · ${target} · Выполнено` });
          const summary = action.locator("summary");
          if (keyboard) await pressByTab(summary, "Enter");
          else await summary.click();
          await expect(action.getByLabel("Стандартный вывод")).toHaveText(
            privateContainerLog(target, partial ? 2 : 1),
          );
          await expect(action.locator("img, script")).toHaveCount(0);
        }
        await expect(page.getByText("Журнал контейнера · только вам", { exact: true })).toHaveCount(
          expectedServers.length,
        );
        if (partial) {
          expect(primary).toBeDefined();
          await expect(page.locator(".chat-action").filter({ hasText: "SSH · stage" })).toHaveCount(
            0,
          );
          expect(
            await page.evaluate(
              async ({ chatId, seq }) =>
                window.ide
                  .readContainerLog(chatId, seq)
                  .catch((error: Error) => ({ error: error.message })),
              { chatId, seq: primary!.seq },
            ),
          ).toEqual({ error: "DENIED" });
        } else {
          primary = { chatId, seq: starts[0]!.seq };
        }
        await activate(page.getByRole("button", { name: "Консоль", exact: true }), keyboard);
        const dialog = page.getByRole("dialog");
        const operations = dialog.getByRole("region", { name: "Операции" }).locator("article");
        await expect(operations).toHaveCount(expectedServers.length);
        for (const [index, { seq, target, container }] of starts.entries()) {
          const row = operations.nth(index);
          await expect(row).toContainText(`№${seq}`);
          await expect(row).toContainText(`· ${target} · SSH`);
          await expect(row).toContainText(container.id);
        }
        const root = join(profile, "logs");
        const raw = await Promise.all(
          (await readdir(root, { recursive: true }))
            .filter((file) => file.endsWith(".jsonl"))
            .map((file) => readFile(join(root, file), "utf8")),
        );
        expect(raw.length).toBeGreaterThan(0);
        const observer = await page.evaluate(async () => ({
          history: await window.ide.snapshot(),
          audit: await window.ide.auditEntries(),
          file: await window.ide.exportLog({ kind: "live" }, {}),
        }));
        const exported = await readFile(join(profile, "archives", observer.file), "utf8");
        expect(JSON.parse(exported.trim().split("\n").at(-1) ?? "{}")).toMatchObject({ chatId });
        expect(
          leakSites(
            {
              agent: after.toolReplies,
              history: observer.history,
              journal: raw,
              audit: observer.audit,
              exported,
              console: await operations.allTextContents(),
            },
            markers,
          ),
        ).toEqual([]);
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
      }
      if (!primary) throw new Error("Missing successful read");
      const result = await page.evaluate(async ({ chatId, seq }) => {
        const first = await window.ide.readContainerLog(chatId, seq);
        await window.ide.setServers(chatId, ["stage"]);
        await window.ide.setServers(chatId, ["prod", "stage"]);
        const revoked = await window.ide
          .readContainerLog(chatId, seq)
          .catch((error: Error) => ({ error: error.message }));
        await window.ide.closeChat(chatId);
        const closed = await window.ide
          .readContainerLog(chatId, seq)
          .catch((error: Error) => ({ error: error.message }));
        return { first, revoked, closed };
      }, primary);
      expect(result).toEqual({
        first: { stdout: privateContainerLog("prod"), stderr: "", truncated: false },
        revoked: { error: "DENIED" },
        closed: { error: "DENIED" },
      });
      expect(requests).toEqual([]);
      expect(await page.evaluate(() => "fixtureExecuted" in window)).toBe(false);
    });
  });
}

for (const keyboard of [false, true]) {
  test(`separate restart and edit decisions with ${keyboard ? "keyboard" : "mouse"}`, async ({
    desktop,
  }) => {
    const page = await desktop.firstWindow();
    await resizeWindow(desktop, page, { width: 1440, height: 900 });
    await desktop.evaluate(() => desktopTest.operator());
    await activate(page.locator(".new-chat"), keyboard);
    await selectAndSend(page, restartStage, keyboard);
    const access = page.getByRole("region", { name: "Разрешить доступ к контейнеру?" });
    await expect(access).toContainText("Узел: stage");
    const report = () => desktop.evaluate(() => desktopTest.approval().report());
    await activate(access.getByRole("button", { name: "Разрешить доступ" }), keyboard);
    const card = page.getByRole("region", { name: "Согласование команды" });
    await expect(card).toContainText("перезапустит один указанный экземпляр");
    await expect(card.getByLabel("Проверенная команда")).toContainText(
      "container restart -- " + "1".repeat(64),
    );
    expect((await report()).restarts).toEqual([]);
    await activate(card.getByRole("button", { name: "Отмена" }), keyboard);
    await expect(card).toHaveCount(0);
    const draft = page.getByRole("textbox", { name: "Сообщение" });
    await expect(draft).toBeEnabled();
    const send = async (text: string) => {
      await draft.fill(text);
      if (keyboard) await pressByTab(draft, "Enter");
      else await page.getByRole("button", { name: "Отправить" }).click();
    };
    await send(editHostname);
    await expect(card).toContainText("Сервер: prod");
    const command = card.getByRole("textbox", { name: "Команда" });
    await expect(command).toHaveValue("hostname");
    await command.fill("whoami");
    await activate(card.getByRole("button", { name: "Проверить редакцию" }), keyboard);
    await activate(card.getByRole("button", { name: "Выполнить", exact: true }), keyboard);
    await expect
      .poll(async () => (await report()).journal.map(({ target, text }) => [target, text]))
      .toEqual([["prod", "whoami"]]);

    await send(editHostname);
    await command.fill("whoami");
    await activate(card.getByRole("button", { name: "Проверить редакцию" }), keyboard);
    await activate(card.getByRole("button", { name: "Создать плагин" }), keyboard);
    await expect(page.getByLabel("Исходный текст")).toHaveText("whoami");
    await activate(page.getByRole("button", { name: "К чату", exact: true }), keyboard);
    expect(await report()).toMatchObject({
      journal: [{ target: "prod", text: "whoami" }],
      restarts: [],
      executedTexts: ["whoami"],
    });
    const id = await page.evaluate(async () => (await window.ide.snapshot()).chats[0]?.id);
    if (!id) throw new Error("Missing diagnostic chat");
    await desktop.evaluate(
      (_, id) =>
        desktopTest
          .approval()
          .start(id, "text-unknown", "echo fixture-unreachable", undefined, "prod"),
      id,
    );
    await activate(card.getByRole("button", { name: "Выполнить", exact: true }), keyboard);
    await expect(page.getByText("SSH · prod · Исход неизвестен", { exact: true })).toBeVisible();
    expect((await report()).journal.map(({ target, status }) => [target, status])).toEqual([
      ["prod", "ok"],
      ["prod", "unknown"],
    ]);
    await expect(page.getByRole("button", { name: /повтор/i })).toHaveCount(0);
  });

  test(`only the visible comparison recipient changes with ${keyboard ? "keyboard" : "mouse"}`, async ({
    desktop,
  }) => {
    const page = await desktop.firstWindow();
    await resizeWindow(desktop, page, { width: 1100, height: 760 });
    await desktop.evaluate(() => desktopTest.operator());
    await activate(page.locator(".new-chat"), keyboard);
    await selectAndSend(page, offerComparison, keyboard);
    const comparison = page.getByRole("region", { name: "Сравнение конфигураций nginx" });
    const read = page.getByRole("region", { name: "Чтение файла через SFTP" });
    const modal = page.getByRole("dialog", { name: "Подтвердите перезапись" });
    const report = () => desktop.evaluate(() => desktopTest.comparison().report());
    const before = await report();
    for (const allow of [false, true]) {
      await expect(comparison.getByLabel("Источник")).toHaveValue("prod");
      await expect(comparison.getByLabel("Назначение")).toHaveValue("stage");
      await activate(comparison.getByRole("button", { name: "Сравнить", exact: true }), keyboard);
      for (const server of ["test-prod", "test-stage"]) {
        await expect(read).toContainText(server);
        await activate(read.getByRole("button", { name: "Прочитать" }), keyboard);
      }
      await activate(
        comparison.getByRole("button", { name: "Копировать test-prod → test-stage" }),
        keyboard,
      );
      await expect(modal).toContainText("Без перезапуска nginx");
      await activate(
        modal.getByRole("button", { name: allow ? "Перезаписать на test-stage" : "Отмена" }),
        keyboard,
      );
      await expect(modal).toHaveCount(0);
      if (!allow) expect(await report()).toMatchObject({ files: before.files, writes: [] });
    }
    await expect.poll(report).toMatchObject({
      files: { prod: before.files.prod, stage: before.files.prod },
      reads: ["prod", "stage", "prod", "stage"],
      writes: ["stage"],
    });
    expect((await desktop.evaluate(() => desktopTest.approval().report())).restarts).toEqual([]);
  });
}

for (const keyboard of [false, true]) {
  test(`selected PostgreSQL cells and studio round trip with ${keyboard ? "keyboard" : "mouse"}`, async ({
    desktop,
  }) => {
    const page = await desktop.firstWindow();
    await resizeWindow(desktop, page, { width: 1440, height: 900 });
    await desktop.evaluate(() => {
      desktopTest.operator();
      desktopTest.sql().enableShareFixtures();
    });
    await activate(page.locator(".new-chat"), keyboard);
    const { chatId } = await page.evaluate(async () => {
      const chatId = (await window.ide.snapshot()).chats.at(-1)?.id;
      if (!chatId) throw new Error("Chat is missing");
      return { chatId };
    });
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await activate(button("@result"), keyboard);
    await expect(page.getByRole("region", { name: "Результаты чата" })).toContainText(
      "Выполните SQL-запрос",
    );
    await activate(button("@result"), keyboard);
    // An inert starting message enters the new chat through the same server picker as diagnostics.
    await selectAndSend(page, "502 на /api/orders", keyboard);
    await activate(button("Подключить БД"), keyboard);
    await loginDatabase(page, keyboard);
    const connection = await page.evaluate(async (chatId) => {
      const chat = (await window.ide.snapshot()).chats.find(({ id }) => id === chatId);
      const database = chat?.databases?.[0];
      if (!database) throw new Error("Connection is missing");
      return database;
    }, chatId);
    expect(connection).toMatchObject({ serverId: "prod", database: "shop-db", engine: "postgres" });
    const report = () => desktop.evaluate(() => desktopTest.sql().report());
    const review = page.getByRole("dialog", { name: "Подтверждение запроса" });
    const propose = async (tool: string, call: string) => {
      await desktop.evaluate(
        (_, [chatId, connectionId, call, tool]) =>
          desktopTest.sql().start(chatId, connectionId, call, tool),
        [chatId, connection.id, call, tool] as const,
      );
      await activate(button("Проверить запрос"), keyboard);
      await expect(review).toContainText("prod");
      await expect(review).toContainText("shop-db");
    };
    await propose("postgres-locks", "locks");
    await expect(review.getByRole("radio", { name: "Показать только мне" })).toBeChecked();
    expect((await report()).starts).toEqual([]);
    await activate(review.getByRole("button", { name: "Выполнить", exact: true }), keyboard);
    const picker = page.getByRole("region", { name: "Выбор ячеек" }).first();
    const filter = picker.getByRole("searchbox");
    const change = async (name: string) => {
      const box = picker.getByRole("checkbox", { name, exact: true });
      if (keyboard) await pressByTab(box, "Space");
      else await box.click();
    };
    await change("Строка 1");
    await filter.fill("billing-worker");
    await change("Строка 3");
    await change("Столбец 2 application_name");
    await change("Столбец 3 wait_time");
    await filter.fill("orders-api");
    await expect(picker).toContainText("Выбрано строк: 2, скрыто 1. Столбцов: 2.");
    const preview = page.getByRole("dialog", { name: "Что получит агент" });
    const show = picker.getByRole("button", { name: "Предпросмотр" });
    await activate(show, keyboard);
    await expect(preview.locator("td")).toHaveText(["4271", "3910", "4302", "4271"]);
    await preview.getByLabel("Комментарий").fill("Проверь блокировки");
    await activate(preview.getByRole("button", { name: "Изменить выбор" }), keyboard);
    await expect(show).toBeFocused();
    await activate(show, keyboard);
    await activate(preview.getByRole("button", { name: "Отправить в чат" }), keyboard);
    await expect.poll(async () => (await report()).deliveries.length).toBe(2);
    const share = (await report()).deliveries[1]!;
    expect(share.chatId).toBe(chatId);
    expect(JSON.parse(share.text)).toEqual({
      kind: "disclosure",
      columnIds: [0, 3],
      truncated: false,
      rows: [
        ["4271", "3910"],
        ["4302", "4271"],
      ],
      comment: "Проверь блокировки",
    });

    await desktop.evaluate(
      (_, { chatId, connectionId }) =>
        desktopTest
          .sql()
          .start(chatId, connectionId, "query-error", "sql-exec", "SELECT fixture_error"),
      { chatId, connectionId: connection.id },
    );
    await activate(button("Проверить запрос"), keyboard);
    await activate(review.getByRole("button", { name: "Выполнить", exact: true }), keyboard);
    await expect.poll(async () => (await report()).entries.at(-1)?.status).toBe("error");
    await expect(page.getByText("Ошибка запроса", { exact: true })).toBeVisible();

    const draft = page.getByRole("textbox", { name: "Сообщение" });
    await draft.fill("Следующий запрос");
    await expect(picker.getByText("4271")).toBeVisible();
    const tools = () =>
      desktop.evaluate((_, chatId) => desktopTest.studio().search(chatId, ""), chatId);
    const before = (await tools()).find(({ id }) => id === "nginx-logs");
    expect(before).toBeTruthy();
    await activate(button("Плагины"), keyboard);
    const item = page
      .getByRole("listitem")
      .filter({ has: page.getByRole("heading", { name: "Журнал nginx" }) });
    await activate(item.getByRole("button", { name: "Редактировать" }), keyboard);
    const purpose = page.getByRole("textbox", { name: "Назначение" });
    await purpose.fill("Проверка заказа 502");
    await activate(button("К чату"), keyboard);
    await expect(draft).toHaveValue("Следующий запрос");
    await expect(picker.getByText("4271")).toBeVisible();
    await activate(button("Плагины"), keyboard);
    await activate(item.getByRole("button", { name: "Продолжить" }), keyboard);
    await expect(purpose).toHaveValue("Проверка заказа 502");
    await activate(button("Сохранить в каталог"), keyboard);
    const latest = async () => (await tools()).find(({ id }) => id === "nginx-logs");
    await expect.poll(latest).toMatchObject({ description: "Проверка заказа 502" });
    const published = await latest();
    expect(published?.revision).not.toBe(before?.revision);
    await activate(button("К чату"), keyboard);
    await expect(draft).toHaveValue("Следующий запрос");
    await draft.fill(findNginx);
    if (keyboard) await pressByTab(draft, "Enter");
    else await activate(button("Отправить"), false);
    await expect(
      page.getByText(`${published?.name} · ${published?.revision}`, { exact: true }),
    ).toBeVisible();

    await activate(page.locator(".new-chat"), keyboard);
    await activate(button("@result"), keyboard);
    await expect(page.getByRole("region", { name: "Результаты чата" })).toContainText(
      "Выполните SQL-запрос",
    );
    await expect(page.locator("[data-result-id]")).toHaveCount(0);
  });
}

for (const keyboard of [false, true]) {
  test(`SELECT 42 in a new chat with ${keyboard ? "keyboard" : "mouse"}`, async ({ desktop }) => {
    const page = await desktop.firstWindow();
    await resizeWindow(desktop, page, { width: 1440, height: 900 });
    await desktop.evaluate(() => desktopTest.operator());
    const other = await page.evaluate(() => window.ide.openChat("Другой чат"));
    await activate(page.locator(".new-chat"), keyboard);
    await expect(page.locator("#title")).toHaveText("Новый чат");
    const chatId = await page.evaluate(async () => (await window.ide.snapshot()).chats.at(-1)?.id);
    if (!chatId || chatId === other) throw new Error("Missing new diagnostic chat");
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await activate(button("SQL-запрос"), keyboard);
    const sql = page.getByRole("textbox", { name: "SQL-запрос", exact: true });
    await sql.fill("SELECT 42");
    await expect(button("Предложить запрос")).toBeDisabled();

    const serverDialog = page.getByRole("dialog", { name: "Серверы" });
    await activate(button("Серверы"), keyboard);
    const prod = serverDialog.getByRole("checkbox", { name: "test-prod" });
    if (keyboard) await pressByTab(prod, "Space");
    else await prod.check();
    await activate(serverDialog.getByRole("button", { name: "Применить" }), keyboard);
    await activate(button("Подключить БД"), keyboard);
    await loginDatabase(page, keyboard);
    await expect(page.locator("#messages .sql-form select option:checked")).toContainText(
      "prod · PostgreSQL · shop-db",
    );
    const report = () => desktop.evaluate(() => desktopTest.sql().report());
    const review = page.getByRole("dialog", { name: "Подтверждение запроса" });
    await activate(button("Предложить запрос"), keyboard);
    await activate(button("Проверить запрос"), keyboard);
    await expect(
      review.getByRole("radio", { name: "Передать агенту", exact: true }),
    ).toBeDisabled();
    await expect(review).toContainText("prod");
    await expect(review).toContainText("shop-db");
    expect((await report()).starts).toEqual([]);
    await activate(review.getByRole("button", { name: "Выполнить", exact: true }), keyboard);
    await expect(page.getByText("Видно только вам", { exact: true })).toBeVisible();
    expect((await report()).replies).toEqual({});

    const draft = page.getByRole("textbox", { name: "Сообщение" });
    const rows = () => page.evaluate((chatId) => window.ide.listResults(chatId), chatId);
    for (const [mode, arrow, status] of [
      ["private", "", "Видно только вам"],
      ["save", "ArrowRight", "Сохранено как @result"],
      ["agent", "ArrowLeft", "Передано агенту"],
    ] as const) {
      const before = await report();
      await draft.fill("SELECT 42");
      if (keyboard) await pressByTab(draft, "Enter");
      else await activate(button("Отправить"), false);
      await activate(button("Проверить запрос"), keyboard);
      await expect(review.getByLabel("SQL-запрос", { exact: true })).toHaveValue("SELECT 42");
      expect((await report()).starts).toEqual(before.starts);
      if (arrow) {
        if (keyboard) await pressByTab(review.locator('input[type="radio"]:checked'), arrow);
        else await review.locator(`input[value="${mode}"]`).check();
        await activate(review.getByRole("button", { name: "Обновить предложение" }), keyboard);
      }
      await activate(review.getByRole("button", { name: "Выполнить", exact: true }), keyboard);
      await expect
        .poll(async () => Object.keys((await report()).replies).length)
        .toBe(Object.keys(before.replies).length + 1);
      const after = await report();
      const delivery = after.deliveries.at(-1);
      expect(delivery).toEqual({ chatId, threadId: `thread-${chatId}`, text: "SELECT 42" });
      const reply = Object.values(after.replies).at(-1);
      expect(reply?.chatId).toBe(chatId);
      const result = (await rows()).at(-1);
      expect(result).toMatchObject({ serverId: "prod", mode, sql: "SELECT 42" });
      const payload = JSON.parse(reply?.text ?? "{}");
      expect(payload).toMatchObject({
        status: "ok",
        result:
          mode === "private"
            ? { kind: "status" }
            : mode === "save"
              ? { kind: "reference", resultId: result?.id, mode, rowCount: 1 }
              : { kind: "data", rows: [["42"]] },
      });
      if (mode !== "agent") expect(payload.result).not.toHaveProperty("rows");
      const card = page.locator(`[data-result-id="${result?.id}"]`);
      await expect(card.getByRole("status").filter({ hasText: status })).toBeVisible();
      if (mode === "save") {
        await expect(card.locator("table")).toHaveCount(0);
        await activate(card.getByRole("button", { name: "Открыть таблицу" }), keyboard);
      }
      await expect(card.getByRole("cell", { name: "42", exact: true })).toBeVisible();
    }
    expect((await report()).starts).toEqual(
      Array.from({ length: 4 }, () => ({
        serverId: "prod",
        database: "shop-db",
        sql: "SELECT 42",
      })),
    );
    await activate(button("@result"), keyboard);
    const results = page.getByRole("region", { name: "Результаты чата" });
    await expect(results.getByRole("button")).toHaveCount(4);
    await activate(results.getByRole("button", { name: /Сохранено.*SELECT 42/ }), keyboard);
    await expect(results.getByRole("cell", { name: "42", exact: true })).toBeVisible();
    await activate(page.locator("#chats").getByRole("button", { name: "Другой чат" }), keyboard);
    await activate(button("@result"), keyboard);
    await expect(results).toContainText("Выполните SQL-запрос");
    expect(await page.evaluate((other) => window.ide.listResults(other), other)).toEqual([]);
  });
}

for (const keyboard of [false, true]) {
  test(`archive only replays and exports its selected source with ${keyboard ? "keyboard" : "mouse"}`, async ({
    desktop,
    profile,
  }) => {
    const page = await desktop.firstWindow();
    await resizeWindow(desktop, page, { width: 1100, height: 760 });
    const chatId = await page.evaluate(() => window.ide.openChat("Приёмка архива"));
    const live = archiveEntries("live").map((entry) => ({ ...entry, chatId }));
    await desktop.evaluate((_, entries) => desktopTest.showDiagnostics(entries), live);
    const root = join(profile, "archives");
    await mkdir(root, { recursive: true });
    const file = join(root, "fixture.jsonl");
    const unsafe = '<img src="https://fixture.invalid/load" onerror="window.fixtureExecuted=true">';
    const archive = archiveEntries("archive").map((entry) =>
      entry.type === "SSH" ? { ...entry, stdout: unsafe } : entry,
    );
    const activity = () => desktop.evaluate(() => desktopTest.archiveActivity());
    const before = await activity();
    const requests: string[] = [];
    page.on("request", (request) => {
      if (request.url().startsWith("https://")) requests.push(request.url());
    });

    await activate(page.getByRole("button", { name: "Консоль", exact: true }), keyboard);
    const modal = page.getByRole("dialog");
    const operation = modal.getByRole("region", { name: "Операции" });
    const control = (name: string) => modal.getByRole("button", { name, exact: true });
    await expect(operation).toContainText("LIVE_ONLY");
    await writeFile(file, "broken JSONL\n");
    const load = async () => {
      await desktop.evaluate((_, path) => desktopTest.pickArchive(path), file);
      await activate(control("Загрузить JSONL"), keyboard);
    };
    await load();
    await expect(modal.getByRole("alert")).toBeVisible();
    await expect(operation).toContainText("LIVE_ONLY");
    await writeFile(file, archive.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    await load();
    await expect(modal).toHaveAccessibleName("Консоль · архив без выполнения");
    await modal.getByRole("combobox", { name: "Чат", exact: true }).selectOption("A");
    await modal.getByRole("combobox", { name: "Сервер", exact: true }).selectOption("prod");
    await expect(operation.locator("article")).toHaveCount(1);
    await expect(operation).toContainText(unsafe);
    await expect(operation.locator("img,script")).toHaveCount(0);
    await activate(control("Далее"), keyboard);
    await expect(operation.locator("article")).toHaveCount(2);
    await activate(control("Назад"), keyboard);
    await expect(operation.locator("article")).toHaveCount(1);
    await activate(control("Скачать JSONL"), keyboard);
    const status = modal.getByRole("status");
    await expect(status).toContainText("archives/server-debugger-archive-chat-A-server-prod.jsonl");
    const exported = await readFile(
      join(root, "server-debugger-archive-chat-A-server-prod.jsonl"),
      "utf8",
    );
    expect(
      exported
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).seq),
    ).toEqual([1, 2, 4]);
    await activate(control("К сессии"), keyboard);
    await expect(operation).toContainText("LIVE_ONLY");
    expect(await activity()).toEqual(before);
    expect(requests).toEqual([]);
    expect(await page.evaluate(() => "fixtureExecuted" in window)).toBe(false);
  });
}

test("private log lookup follows the original operation and living chat", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  await resizeWindow(desktop, page, { width: 1440, height: 900 });
  const [chatId, other] = await page.evaluate(async () => {
    const chat = await window.ide.openChat("Утилита");
    const other = await window.ide.openChat("Другой чат");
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
  await page
    .locator(".chat-action")
    .filter({ hasText: "SSH · stage · Выполнено" })
    .first()
    .locator("summary")
    .click();
  await expect(page.getByLabel("Стандартный вывод")).toHaveText(privateContainerLog("stage"));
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
