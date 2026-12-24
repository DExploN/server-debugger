import { createHash } from "node:crypto";
import { readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect } from "@playwright/test";
import { leakSites } from "../fixtures/leaks";
import { archiveEntries } from "../fixtures/archive";
import { test } from "./desktop-fixture";

test("export ignores search and replay never executes", async ({ profile, desktop }) => {
  const page = await desktop.firstWindow();
  await desktop.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 1000),
  );
  const [a, b] = await page.evaluate(async () => [
    await window.ide.openChat("Replay A"),
    await window.ide.openChat("Replay B"),
  ]);
  const fixture = (session: string) =>
    archiveEntries(session).map((row) => ({
      ...row,
      chatId: row.chatId === "A" ? a : b,
      chat: session === "archive" ? "Новый чат" : row.chat,
    }));
  await desktop.evaluate((_, rows) => desktopTest.showDiagnostics(rows), fixture("live"));
  const before = await desktop.evaluate(() => desktopTest.archiveActivity());
  const networkRequests: string[] = [];
  page.on("request", (request) => {
    if (/^https?:/.test(request.url())) networkRequests.push(request.url());
  });
  await page.getByRole("button", { name: "Replay A", exact: true }).click();
  await page.getByRole("button", { name: "Консоль", exact: true }).click();

  const root = join(profile, "archives");
  const modal = page.getByRole("dialog");
  const operations = modal.getByRole("region", { name: "Операции" });
  const server = modal.getByRole("combobox", { name: "Сервер" });
  const chat = modal.getByRole("combobox", { name: "Чат" });
  const search = modal.getByRole("searchbox", { name: "Поиск по журналу" });
  const exportFile = async (session: string, chat: string, server: string) => {
    const name = `server-debugger-${session}-chat-${chat}-server-${server}.jsonl`;
    await modal.getByRole("button", { name: "Скачать JSONL" }).click();
    await expect(modal.getByRole("status")).toHaveText(`Сохранено в archives/${name}`);
    const content = await readFile(join(root, name), "utf8");
    expect(content.endsWith("\n")).toBe(true);
    return content
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as { session: string; seq: number });
  };

  const safe = (id: string) =>
    "_id_" + createHash("sha256").update(JSON.stringify(id)).digest("hex").slice(0, 56);
  await server.selectOption("prod");
  await search.fill("/destination");
  await expect(operations.locator("article")).toHaveCount(1);
  await expect(operations).toContainText("/destination");
  await search.fill("NOT_FOUND");
  await expect(operations).toHaveText("Нет операций");
  const prod = await exportFile("live", safe(a), "prod");
  expect(prod.map((row) => row.seq)).toEqual([1, 2, 4]);
  expect(await exportFile("live", safe(a), "prod")).toEqual(prod);
  await chat.selectOption("");
  await server.selectOption("stage");
  const stage = await exportFile("live", "all", "stage");
  expect(stage.map((row) => row.seq)).toEqual([3, 5]);
  expect([...prod, ...stage].map((row) => row.seq).sort((left, right) => left - right)).toEqual([
    1, 2, 3, 4, 5,
  ]);
  await chat.selectOption(b);
  expect((await exportFile("live", safe(b), "stage")).map((row) => row.seq)).toEqual([5]);

  const path = join(root, "archive-fixture.jsonl");
  await writeFile(
    path,
    fixture("archive")
      .map((row) => JSON.stringify(row))
      .join("\n") + "\n",
  );
  const load = async (selected: string) => {
    await desktop.evaluate((_, selected) => desktopTest.pickArchive(selected), selected);
    await modal.getByRole("button", { name: "Загрузить JSONL" }).click();
  };
  const link = join(root, "linked.jsonl");
  await symlink(path, link);
  await load(link);
  await expect(modal.getByRole("alert")).toBeVisible();
  await load(path);
  await expect(modal).toHaveAccessibleName("Консоль · архив без выполнения");
  await expect(operations.locator("article")).toHaveCount(1);
  await expect(operations).toContainText("<script>alert(1)</script>");
  await expect(operations.locator("script")).toHaveCount(0);
  await expect(modal.getByRole("button", { name: "Назад" })).toBeDisabled();
  await modal.getByRole("button", { name: "Далее" }).click();
  await expect(operations.locator("article")).toHaveCount(2);
  await modal.getByRole("button", { name: "Назад" }).click();
  await expect(operations.locator("article")).toHaveCount(1);
  await chat.selectOption({ label: `Новый чат (${b})` });
  await expect(operations).toContainText(`Новый чат (${b})`);
  await expect(operations).toContainText("№5");
  await chat.selectOption({ label: `Новый чат (${a})` });
  await server.selectOption("prod");
  await search.fill("NOT_FOUND");
  await expect(modal.getByRole("button", { name: "Далее" })).toBeDisabled();
  const replayed = await exportFile("archive", safe(a), "prod");
  expect(replayed.map((row) => [row.session, row.seq])).toEqual([
    ["archive", 1],
    ["archive", 2],
    ["archive", 4],
  ]);
  expect(JSON.stringify(replayed)).not.toContain("LIVE_ONLY");
  await modal.getByRole("button", { name: "К сессии" }).click();
  await expect(operations).toContainText("LIVE_ONLY");
  const oldPath = join(root, "pairs.jsonl");
  const base = { at: "2026-12-23T08:21:10.000Z", chatId: a, chat: "Replay A", target: "prod" };
  const marker = "LEGACY_PRIVATE_RESULT";
  const pairs = ["ClickHouse", "MariaDB", "postgres", ""].flatMap((detail, operation) => [
    { ...base, operation, detail, type: "command", text: detail ? "SELECT 1" : "ambiguous" },
    { ...base, operation, type: "result", text: marker },
  ]);
  await writeFile(oldPath, pairs.map((row) => JSON.stringify(row)).join("\n") + "\n");
  await load(oldPath);
  await expect(operations.getByText("Старый журнал · результат скрыт")).toHaveCount(1);
  for (let step = 2; step <= 4; step++) {
    await modal.getByRole("button", { name: "Далее" }).click();
    await expect(operations.getByText("Старый журнал · результат скрыт")).toHaveCount(step);
  }
  const legacy = "legacy-" + Date.parse(base.at);
  await exportFile(legacy, "all", "all");
  const legacyBytes = await readFile(
    join(root, `server-debugger-${legacy}-chat-all-server-all.jsonl`),
  );
  const malformed = join(root, "malformed.jsonl");
  await writeFile(
    malformed,
    JSON.stringify({ ...pairs[0], at: "2026-02-30T00:00:00Z" }) + "\n" + marker,
  );
  await desktop.evaluate((_, path) => desktopTest.pickArchive(path), malformed);
  const failure = await page.evaluate(() =>
    window.ide.loadArchive().then(
      () => "accepted",
      (error: Error) => error.message,
    ),
  );
  expect(failure).toBe("Unable to handle the agent command");
  expect(
    leakSites({ legacyBytes, dom: await operations.textContent(), failure }, [marker]),
  ).toEqual([]);
  await exportFile(legacy, "all", "all");

  expect(await desktop.evaluate(() => desktopTest.archiveActivity())).toEqual(before);
  expect(networkRequests).toEqual([]);
});
