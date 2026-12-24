import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Page, type ElectronApplication } from "@playwright/test";
import type {} from "../../src/renderer/platform/ide";
import type { Mode } from "../../src/contracts/results";
import { leakSites } from "../fixtures/leaks";
import { rows } from "../fixtures/orders-locks";
import { test } from "./desktop-fixture";

test.use({ trace: "off", screenshot: "off", video: "off" });

function report(desktop: ElectronApplication) {
  return desktop.evaluate(() => desktopTest.sql().report());
}

async function query(
  page: Page,
  desktop: ElectronApplication,
  chatId: string,
  connectionId: string,
  callId: string,
  tool: string,
  mode: Mode,
  sql = "SELECT 42",
) {
  await desktop.evaluate((_, args) => desktopTest.sql().start(...args), [
    chatId,
    connectionId,
    callId,
    tool,
    sql,
  ] as const);
  const readPrompt = (delivery: Mode) =>
    page.evaluate(
      async ({ chatId, delivery }) =>
        (await window.ide.snapshot()).chats
          .find(({ id }) => id === chatId)
          ?.prompts?.find((item) => item.kind === "sql" && item.delivery === delivery)?.id,
      { chatId, delivery },
    );
  await expect.poll(() => readPrompt("private")).toBeTruthy();
  if (mode !== "private") {
    await page.evaluate(
      ({ id, connectionId, mode, sql }) =>
        window.ide.replyPrompt(id, {
          kind: "editSql",
          connectionId,
          delivery: mode,
          sql,
          note: "",
        }),
      { id: (await readPrompt("private"))!, connectionId, mode, sql },
    );
  }
  await expect.poll(() => readPrompt(mode)).toBeTruthy();
  await page.evaluate(
    (id) => window.ide.replyPrompt(id, { kind: "allow" }),
    (await readPrompt(mode))!,
  );
  await expect.poll(async () => (await report(desktop)).replies[callId]).toBeTruthy();
  const items = await page.evaluate((chat) => window.ide.listResults(chat), chatId);
  const result = items.at(-1);
  expect(result?.mode).toBe(mode);
  return result!.id;
}

test("shares exact cells once with the originating chat through the desktop bridge", async ({
  desktop,
  profile,
}) => {
  const page = await desktop.firstWindow();
  await desktop.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 1000);
    desktopTest.showDiagnostics([]);
    desktopTest.sql().enableShareFixtures();
  });
  const [a, b, connectionId] = await page.evaluate(async () => {
    const a = await window.ide.openChat("Share A");
    const b = await window.ide.openChat("Share B");
    await window.ide.setServers(a, ["stage"]);
    await window.ide.setServers(b, ["stage"]);
    const connection = await window.ide.connectDb({
      chatId: a,
      serverId: "stage",
      engine: "postgres",
      database: "shop-db",
      username: "fixture-user",
      password: "fixture-pass",
    });
    return [a, b, connection] as const;
  });
  const composer = page.getByRole("button", { name: "@result", exact: true });
  const results = page.getByRole("region", { name: "Результаты чата" });
  await composer.click();
  await expect(results).toContainText("Выполните SQL-запрос");
  await composer.click();
  const privateId = await query(
    page,
    desktop,
    a,
    connectionId,
    "private",
    "postgres-locks",
    "private",
  );
  await expect(page.getByRole("region", { name: "Выбор ячеек" }).getByText("4302")).toBeVisible();
  const pages = await page.evaluate(
    async ({ a, b, privateId }) => {
      const query = { search: "", offset: 0, limit: 2 };
      const foreign = await window.ide
        .readResultPage(b, privateId, query)
        .catch((error: Error) => ({
          code: error.message,
        }));
      const first = await window.ide.readResultPage(a, privateId, query);
      const search = await window.ide.readResultPage(a, privateId, {
        ...query,
        search: "billing-worker",
      });
      return { foreign, first, search };
    },
    { a, b, privateId },
  );
  expect([pages.first, pages.search].map(({ rows }) => rows.map(({ cells }) => cells[0]))).toEqual([
    ["4271", "4276"],
    ["4302"],
  ]);
  expect(pages.foreign).toEqual({ code: "DENIED" });
  expect(leakSites({ foreign: pages.foreign }, rows.flat())).toEqual([]);

  const saveId = await query(
    page,
    desktop,
    a,
    connectionId,
    "save",
    "sql-exec",
    "save",
    "SELECT 43",
  );
  await expect(page.locator(`[data-result-id="${saveId}"] table`)).toHaveCount(0);
  const agentId = await query(page, desktop, a, connectionId, "agent", "sql-exec", "agent");
  await expect(page.locator(`[data-result-id="${agentId}"] table`)).toContainText("fixture row");
  await composer.click();
  await expect(results.getByRole("button")).toHaveCount(3);
  await expect(results).toContainText("SELECT 43");
  await results.getByRole("button", { name: /Сохранено/ }).click();
  await expect(results.getByRole("checkbox", { name: "Столбец 1 answer" })).toBeChecked();
  await expect(results.getByRole("checkbox", { name: "Столбец 3 answer" })).toBeChecked();
  const duplicate = await page.evaluate(async (id) => {
    const preview = await window.ide.previewCells(id, { rowIds: [0], columnIds: [2, 0] });
    await window.ide.discardPreview(preview.id);
    return preview.rows;
  }, saveId);
  expect(duplicate).toEqual([["last", "first"]]);
  await results.getByRole("button", { name: /Только вам/ }).click();
  await expect(results.getByText("4361")).toBeVisible();
  await composer.click();

  await page.getByRole("textbox", { name: "Сообщение" }).fill("@result");
  await page.getByRole("button", { name: "Отправить", exact: true }).click();
  await expect
    .poll(async () => (await report(desktop)).deliveries.map(({ text }) => text))
    .toEqual(["@result"]);
  await expect(page.getByText("@result", { exact: true }).filter({ visible: true })).toHaveCount(2);

  const picker = page
    .locator(`[data-result-id="${privateId}"]`)
    .getByRole("region", { name: "Выбор ячеек" });
  const search = picker.getByRole("searchbox", { name: "Поиск по таблице" });
  await picker.getByRole("checkbox", { name: "Строка 1", exact: true }).check();
  await search.fill("billing-worker");
  await picker.getByRole("checkbox", { name: "Строка 3", exact: true }).check();
  await picker.getByRole("checkbox", { name: "Столбец 2 application_name" }).uncheck();
  await picker.getByRole("checkbox", { name: "Столбец 3 wait_time" }).uncheck();
  await search.fill("orders-api");
  await expect(picker.getByText("Выбрано строк: 2, скрыто 1. Столбцов: 2.")).toBeVisible();
  const open = picker.getByRole("button", { name: "Предпросмотр" });
  const preview = page.getByRole("dialog", { name: "Что получит агент" });
  await open.press("Enter");
  const expectedCells = [
    ["4271", "3910"],
    ["4302", "4271"],
  ];
  await expect(preview.locator("td")).toHaveText(expectedCells.flat());
  await preview.getByLabel("Комментарий").fill("выборка");
  const old = (await desktop.evaluate(() => desktopTest.sql().lastPreview()))!;
  await preview.getByRole("button", { name: "Изменить выбор" }).press("Enter");
  await expect(open).toBeFocused();
  expect(
    await page.evaluate(
      (id) => window.ide.shareCells(id, "old").catch((error: Error) => error.message),
      old,
    ),
  ).toBe("STALE");
  await open.press("Enter");
  await expect(preview.getByLabel("Комментарий")).toHaveValue("выборка");
  const confirmation = (await desktop.evaluate(() => desktopTest.sql().lastPreview()))!;
  expect((await report(desktop)).deliveries).toHaveLength(1);
  await desktop.evaluate(() => desktopTest.sql().holdNextTurn());
  await preview.getByRole("button", { name: "Отправить в чат" }).press("Enter");
  await expect(preview).toHaveCount(0);
  await expect(open).toBeFocused();
  await expect(page.getByText("Отправляется выборка…")).toBeVisible();
  await expect.poll(async () => (await report(desktop)).deliveries.length).toBe(2);
  const tabB = page.getByRole("button", { name: "Share B", exact: true });
  const tabA = page.getByTitle("Share A", { exact: true });
  await tabB.click();
  await expect(page.getByText("Отправляется выборка…")).toHaveCount(0);
  const repeated = await page.evaluate(
    async ({ b, id }) => ({
      visible: await window.ide.listResults(b),
      duplicate: await window.ide.shareCells(id, "выборка").then(
        () => "accepted",
        (error: Error) => error.message,
      ),
    }),
    { b, id: confirmation },
  );
  expect(repeated).toEqual({ visible: [], duplicate: "STALE" });
  await tabA.click();
  await expect(page.getByText("Отправляется выборка…")).toBeVisible();
  await tabB.click();
  await desktop.evaluate(() => desktopTest.sql().releaseTurn(true));
  await tabA.click();
  await expect(
    page.getByText("Отправка не подтверждена. Проверьте историю исходного чата."),
  ).toBeVisible();
  const after = await report(desktop);
  const { deliveries, entries, replies } = after;
  expect(deliveries.map(({ chatId, threadId }) => [chatId, threadId])).toEqual([
    [a, `thread-${a}`],
    [a, `thread-${a}`],
  ]);
  expect(JSON.parse(deliveries[1]!.text)).toEqual({
    kind: "disclosure",
    rows: expectedCells,
    columnIds: [0, 3],
    truncated: false,
    comment: "выборка",
  });
  expect(Object.keys(replies)).toEqual(["private", "save", "agent"]);
  expect(replies.private?.text).toContain('"kind":"status"');
  expect(leakSites({ tool: replies.private, journal: entries }, rows.flat())).toEqual([]);
  expect(leakSites({ agent: deliveries }, ["billing-worker", "00:00:58", "4361"])).toEqual([]);

  const source = { kind: "live" } as const;
  const filter = { chatId: a, serverId: "stage" };
  const name = await page.evaluate(({ source, filter }) => window.ide.exportLog(source, filter), {
    source,
    filter,
  });
  const path = join(profile, "archives", name);
  const liveFile = await readFile(path);
  expect(liveFile.at(-1)).toBe(10);
  expect(
    liveFile
      .toString()
      .trimEnd()
      .split("\n")
      .map((line) => {
        const { mode, rowCount } = JSON.parse(line) as { mode: string; rowCount: number };
        return [mode, rowCount];
      }),
  ).toEqual([
    ["private", rows.length],
    ["save", 1],
    ["agent", 1],
  ]);
  await desktop.evaluate((_, path) => desktopTest.pickArchive(path), path);
  const archive = await page.evaluate(() => window.ide.loadArchive());
  expect(Boolean(archive)).toBe(true);
  await unlink(path);
  const archiveFile = await page.evaluate(
    ({ id, filter }) => window.ide.exportLog({ kind: "archive", id }, filter),
    { id: archive!.id, filter },
  );
  const replayFile = await readFile(join(profile, "archives", archiveFile));
  expect(leakSites({ liveFile, replayFile }, rows.flat())).toEqual([]);
  expect(replayFile.equals(liveFile)).toBe(true);

  const peerConnection = await page.evaluate(
    (chatId) =>
      window.ide.connectDb({
        chatId,
        serverId: "stage",
        engine: "postgres",
        database: "shop-db",
        username: "peer-user",
        password: "peer-pass",
      }),
    b,
  );
  await desktop.evaluate(
    (_, [chatId, connectionId]) => desktopTest.sql().denyQueries(chatId, connectionId, 33),
    [b, peerConnection] as const,
  );
  await expect(page.locator(`[data-result-id="${privateId}"]`)).toHaveCount(0);
  expect(
    await page.evaluate(
      (chatId) => window.ide.listResults(chatId).then((results) => results.map(({ id }) => id)),
      a,
    ),
  ).toEqual([privateId, saveId, agentId]);

  const late = await page.evaluate(
    (id) => window.ide.previewCells(id, { rowIds: [5], columnIds: [1] }),
    privateId,
  );
  expect(late.rows).toEqual([["orders-api"]]);
  await desktop.evaluate(() => desktopTest.sql().expireResults());
  const expired = await page.evaluate(
    async ({ a, id, previewId }) => ({
      page: await window.ide
        .readResultPage(a, id, { search: "orders", limit: 2, offset: 0 })
        .catch((error: Error) => ({ code: error.message })),
      share: await window.ide.shareCells(previewId, "").then(
        () => "accepted",
        (error: Error) => error.message,
      ),
    }),
    { a, id: privateId, previewId: late.id },
  );
  expect(expired).toEqual({ page: { code: "DENIED" }, share: "STALE" });
  expect(leakSites({ expired }, rows.flat())).toEqual([]);

  const reopened = await query(
    page,
    desktop,
    a,
    connectionId,
    "close",
    "postgres-locks",
    "private",
  );
  const closed = await page.evaluate(
    async ({ a, reopened }) => {
      const preview = await window.ide.previewCells(reopened, { rowIds: [0], columnIds: [1] });
      await window.ide.closeChat(a);
      return window.ide.shareCells(preview.id, "").then(
        () => "accepted",
        (error: Error) => error.message,
      );
    },
    { a, reopened },
  );
  expect(closed).toBe("STALE");
  expect((await report(desktop)).deliveries).toEqual(deliveries);
});
