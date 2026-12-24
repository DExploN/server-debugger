import { expect, type ElectronApplication, type Page } from "@playwright/test";
import type {} from "../../src/renderer/platform/ide";
import { test } from "./desktop-fixture";

const username = "fixture-login-marker";
const password = "fixture-password-marker";
const dialogName = "Подтверждение запроса";
const initialSQL = `SELECT pid, application_name, now() - query_start AS wait_time,
       pg_blocking_pids(pid) AS blocked_by
FROM pg_stat_activity
WHERE wait_event_type = 'Lock';`;

test.use({ trace: "off", screenshot: "off", video: "off" });

async function openChat(page: Page, title: string) {
  return page.evaluate(async (name) => {
    const id = await window.ide.openChat(name);
    await window.ide.setServers(id, ["stage", "prod"]);
    return id;
  }, title);
}

async function connect(page: Page, chatId: string, serverId = "stage") {
  return page.evaluate((login) => window.ide.connectDb(login), {
    chatId,
    serverId,
    engine: "postgres" as const,
    database: "shop-db",
    username,
    password,
  });
}

function report(desktop: ElectronApplication) {
  return desktop.evaluate(() => desktopTest.sql().report());
}

function start(
  desktop: ElectronApplication,
  chatId: string,
  connectionId: string,
  callId: string,
  toolId = "postgres-locks",
) {
  return desktop.evaluate((_, args) => desktopTest.sql().start(...args), [
    chatId,
    connectionId,
    callId,
    toolId,
  ] as const);
}

async function review(page: Page) {
  const modal = page.getByRole("dialog", { name: dialogName });
  await expect(
    page.getByRole("status", { name: "" }).filter({ hasText: "Ждёт подтверждения" }),
  ).toBeVisible();
  if (!(await modal.isVisible()))
    await page.getByRole("button", { name: "Проверить запрос" }).click();
  await expect(modal).toBeVisible();
  return modal;
}

async function promptId(page: Page, chatId: string, delivery: string) {
  const read = () =>
    page.evaluate(
      async ({ chatId, delivery }) => {
        const snapshot = await window.ide.snapshot();
        return (
          snapshot.chats
            .find(({ id }) => id === chatId)
            ?.prompts?.find((item) => item.kind === "sql" && item.delivery === delivery)?.id ?? ""
        );
      },
      { chatId, delivery },
    );
  await expect.poll(read).toMatch(/^approval-/);
  return read();
}

function tryAllow(page: Page, id: string) {
  return page.evaluate(async (prompt) => {
    try {
      await window.ide.replyPrompt(prompt, { kind: "allow" });
      return "accepted";
    } catch (error) {
      return (error as Error).message;
    }
  }, id);
}

test("lock proposal uses its exact SQL and private projection", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  const chat = await openChat(page, "502");
  const connection = await connect(page, chat);
  await start(desktop, chat, connection, "locks");
  await expect(page.getByRole("region", { name: "Проверка блокировок" })).toContainText(
    "stage · PostgreSQL · shop-db",
  );
  const modal = await review(page);
  await expect(modal.getByLabel("SQL-запрос", { exact: true })).toHaveValue(initialSQL);
  await expect(modal.getByRole("radio", { name: "Показать только мне" })).toBeChecked();
  expect((await report(desktop)).starts).toEqual([]);
  await modal.getByRole("button", { name: "Выполнить" }).click();
  await expect(page.getByText("Видно только вам", { exact: true })).toBeVisible();
  const outcome = await report(desktop);
  expect(outcome.starts).toEqual([{ serverId: "stage", database: "shop-db", sql: initialSQL }]);
  expect(outcome.entries[0]).toMatchObject({
    target: "stage",
    database: "shop-db",
    mode: "private",
  });
  expect(outcome.replies.locks?.text).toContain('"kind":"status"');
  expect(outcome.replies.locks?.text).not.toContain("fixture row");
});

test("manual login clears secrets and a revised query goes to the selected connection once", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  const chat = await openChat(page, "Manual");
  await openChat(page, "Other");
  await desktop.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.setContentSize(1200, 900),
  );
  await page.getByRole("button", { name: "SQL-запрос", exact: true }).click();
  await page.getByLabel("SQL-запрос", { exact: true }).fill("SELECT 42");
  await expect(page.getByRole("button", { name: "Предложить запрос" })).toBeDisabled();
  await page.getByRole("button", { name: "Подключить БД" }).click();
  const login = page.getByRole("dialog", { name: "Подключение к базе данных" });
  await expect(login.getByRole("button", { name: "Подключиться" })).toBeDisabled();
  await login.getByLabel("Сервер").selectOption("stage");
  await expect(login.getByLabel("СУБД").locator("option")).toHaveCount(4);
  await login.getByLabel("База данных").fill("offline");
  await login.getByLabel("Пользователь").fill(username);
  await login.getByLabel("Пароль").fill(password);
  await login.getByRole("button", { name: "Подключиться" }).click();
  await expect(login.getByRole("alert")).toHaveText(
    "Не удалось открыть или сохранить SSH-туннель.",
  );
  await expect(login.getByLabel("Пароль")).toHaveValue("");
  await login.getByLabel("База данных").fill("shop-db");
  await login.getByLabel("Пароль").fill(password);
  await login.getByRole("button", { name: "Подключиться" }).click();
  await expect(login).toHaveCount(0);
  const prod = await connect(page, chat, "prod");
  const activeConnection = page.getByRole("combobox");
  await expect(activeConnection).toHaveValue(/^db:/);
  const stage = await activeConnection.inputValue();
  await page.getByRole("button", { name: "Other", exact: true }).click();
  await page.getByRole("button", { name: "Manual", exact: true }).click();
  await expect(page.getByLabel("SQL-запрос", { exact: true })).toHaveValue("SELECT 42");
  await expect(page.getByRole("combobox")).toHaveValue(stage);
  await page.getByRole("button", { name: "Предложить запрос" }).click();
  let modal = await review(page);
  const old = await promptId(page, chat, "private");
  await expect(modal.getByRole("radio", { name: "Передать агенту" })).toBeDisabled();
  await expect(modal.getByLabel("Пояснение для агента (необязательно)")).toHaveCount(0);
  expect(
    await page.evaluate(
      async ({ id, connectionId }) => {
        try {
          await window.ide.replyPrompt(id, {
            kind: "editSql",
            sql: "SELECT 42",
            note: "",
            connectionId,
            delivery: "agent",
          });
          return "accepted";
        } catch (error) {
          return (error as Error).message;
        }
      },
      { id: old, connectionId: stage },
    ),
  ).toBe("DENIED");
  await modal.getByLabel("SQL-запрос", { exact: true }).fill("SELECT 43");
  await modal.getByLabel("Назначение").selectOption(prod);
  await modal.getByRole("radio", { name: "Сохранить как @result" }).check();
  await modal.getByRole("button", { name: "Обновить предложение" }).click();
  await promptId(page, chat, "save");
  expect(await tryAllow(page, old)).toBe("DENIED");
  expect((await report(desktop)).starts).toEqual([]);
  modal = await review(page);
  await expect(modal).toContainText("prod · PostgreSQL · shop-db");
  await expect(modal.getByLabel("SQL-запрос", { exact: true })).toHaveValue("SELECT 43");
  await modal.getByRole("button", { name: "Выполнить" }).click();
  await expect(page.getByText("Сохранено как @result", { exact: true })).toBeVisible();
  const outcome = await report(desktop);
  expect(outcome.starts).toEqual([{ serverId: "prod", database: "shop-db", sql: "SELECT 43" }]);
  expect(outcome.entries[0]).toMatchObject({
    target: "prod",
    dbms: "postgres",
    mode: "save",
    text: "SELECT 43",
  });
  const renderer = await page.evaluate(async () => ({
    chat: document.body.innerText,
    state: await window.ide.snapshot(),
    persistent: Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)]),
    temporary: Object.keys(sessionStorage).map((key) => [key, sessionStorage.getItem(key)]),
  }));
  const leakSites = JSON.stringify({ renderer, outcome });
  expect(leakSites.includes(username) || leakSites.includes(password)).toBe(false);
});

test("failure to store the result preserves the successful query outcome", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  const chat = await openChat(page, "Full results");
  const connection = await connect(page, chat);
  await desktop.evaluate((_, id) => desktopTest.sql().fillResults(id), chat);
  await start(desktop, chat, connection, "result-limit", "sql-exec");
  const modal = await review(page);
  await modal.getByRole("button", { name: "Выполнить" }).click();
  await expect(page.getByText("Запрос выполнен", { exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("Достигнут лимит хранилища результатов");
  await expect(page.getByText("Ошибка запроса", { exact: true })).toHaveCount(0);
  const outcome = await report(desktop);
  expect(outcome.starts).toHaveLength(1);
  expect(outcome.entries[0]).toMatchObject({ type: "SQL", status: "ok" });
  expect(outcome.replies["result-limit"]?.text).toContain("RESULT_LIMIT");
});

test("manual IPC accepts published proposals and rejects the next one at capacity", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  const chatId = await openChat(page, "Pending SQL");
  const connectionId = await connect(page, chatId);
  const replies = await page.evaluate(
    async ({ chatId, connectionId }) => {
      const outcomes = [];
      for (let ordinal = 0; ordinal < 5; ordinal++) {
        try {
          await window.ide.submitSql(chatId, { connectionId, sql: "SELECT 42" });
          outcomes.push("published");
        } catch {
          outcomes.push("denied");
        }
      }
      return outcomes;
    },
    { chatId, connectionId },
  );
  expect(replies).toEqual(["published", "published", "published", "published", "denied"]);
  await expect(page.getByRole("button", { name: "Проверить запрос" })).toHaveCount(4);
  expect((await report(desktop)).starts).toEqual([]);
});

test("changing only the receiver revokes the old decision and the note stays in the originating chat", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  const a = await openChat(page, "A");
  const b = await openChat(page, "B");
  await desktop.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.setContentSize(1200, 900),
  );
  await page.getByRole("button", { name: "A", exact: true }).click();
  const connection = await connect(page, a);
  const peerConnection = await connect(page, b);
  await start(desktop, a, connection, "origin", "sql-exec");
  let modal = await review(page);
  await modal.getByRole("radio", { name: "Передать агенту" }).check();
  await modal.getByLabel("Пояснение для агента (необязательно)").fill("проверяю сам");
  await modal.getByRole("button", { name: "Обновить предложение" }).click();
  const old = await promptId(page, a, "agent");
  modal = await review(page);
  await modal.getByRole("radio", { name: "Показать только мне" }).check();
  expect(await tryAllow(page, old)).toBe("DENIED");
  await modal.getByRole("button", { name: "Обновить предложение" }).click();
  await promptId(page, a, "private");
  expect(await tryAllow(page, old)).toBe("DENIED");
  expect((await report(desktop)).starts).toEqual([]);
  modal = await review(page);
  await modal.getByRole("button", { name: "Выполнить" }).click();
  await expect(page.getByText("Видно только вам")).toBeVisible();
  await page.getByTitle("B", { exact: true }).click();
  await start(desktop, b, peerConnection, "peer", "sql-exec");
  modal = await review(page);
  await modal.getByRole("radio", { name: "Передать агенту" }).check();
  await modal.getByRole("button", { name: "Обновить предложение" }).click();
  await promptId(page, b, "agent");
  modal = await review(page);
  await modal.getByRole("button", { name: "Выполнить" }).click();
  await expect(page.getByText("Передано агенту")).toBeVisible();
  const outcome = await report(desktop);
  expect(outcome.starts).toHaveLength(2);
  expect(outcome.replies.origin).toMatchObject({ chatId: a });
  expect(outcome.replies.origin?.text).toContain('"note":"проверяю сам"');
  expect(outcome.replies.origin?.text).not.toContain("fixture row");
  expect(outcome.replies.peer?.text).toContain("fixture row");
  expect(outcome.replies.peer?.text).not.toContain("проверяю сам");
  expect(outcome.entries.map((entry) => entry.type === "SQL" && entry.mode)).toEqual([
    "private",
    "agent",
  ]);
});

test("cancel, develop, invalid input and window close do not execute SQL", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  const chat = await openChat(page, "A");
  const connection = await connect(page, chat);
  await start(desktop, chat, connection, "cancel");
  let modal = await review(page);
  await modal.getByRole("button", { name: "Отмена" }).click();
  await expect(page.getByText("Отклонено", { exact: true })).toBeVisible();
  await start(desktop, chat, connection, "develop");
  modal = await review(page);
  await modal.getByRole("button", { name: "Создать плагин" }).click();
  await expect.poll(async () => (await report(desktop)).developments).toEqual(["SQL query"]);
  await page.getByRole("button", { name: "К чату" }).click();
  await start(desktop, chat, connection, "close");
  modal = await review(page);
  const id = await promptId(page, chat, "private");
  const invalidAccepted = await page.evaluate(
    async ({ id, connectionId }) => {
      try {
        await window.ide.replyPrompt(id, {
          kind: "editSql",
          sql: " ",
          note: "",
          connectionId,
          delivery: "agent",
        });
        return true;
      } catch {
        return false;
      }
    },
    { id, connectionId: connection },
  );
  expect(invalidAccepted).toBe(false);
  await expect(modal).toBeVisible();
  await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
  await desktop.evaluate(() => desktopTest.waitForClosedSession());
  expect((await report(desktop)).starts).toEqual([]);
  expect((await report(desktop)).entries).toEqual([]);
});
