import { createHash } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { _electron, expect } from "@playwright/test";
import type {} from "../../src/renderer/platform/ide";
import { privateDesktopEnv, test } from "./desktop-fixture";

const packagePath = "/opt/server-debugger";

async function writePlugin(project: string, id: string, scripted: boolean) {
  const base = join(project, "plugins", id);
  await mkdir(base, { recursive: true, mode: 0o700 });
  const source = "export default () => 'artifact result';\n";
  const examples = JSON.stringify([{ args: {}, stdout: "artifact result" }]);
  const digest = (body: string) => createHash("sha256").update(body).digest("hex");
  if (scripted) {
    await mkdir(join(base, "tests"), { mode: 0o700 });
    await writeFile(join(base, "index.ts"), source);
    await writeFile(join(base, "tests/contract.json"), examples);
  }
  await writeFile(
    join(base, "plugin.json"),
    JSON.stringify({
      id,
      name: id,
      description: "Synthetic artifact fixture",
      version: "1.0.0",
      sdkVersion: "1.0.0",
      capabilities: ["ssh"],
      result: { type: "text", maxBytes: 1024 },
      ...(scripted
        ? {
            input: {},
            streams: [],
            templates: [],
            entry: "index.ts",
            files: {
              "index.ts": digest(source),
              "tests/contract.json": digest(examples),
            },
          }
        : {
            input: { target: { type: "string", required: true, minLength: 1, maxLength: 128 } },
            templates: [
              { id: "hostname", target: "target", executable: "/usr/bin/hostname", args: [] },
            ],
            streams: ["stdout"],
          }),
    }),
  );
}

test("starts and closes the current portable application from an isolated directory", async ({
  profile,
}) => {
  const runId = process.env.SD_VERIFY_RUN;
  expect(runId).toMatch(/^[a-f0-9-]{36}$/);
  const appPath = join(packagePath, "resources/app");
  const manifest = JSON.parse(await readFile(join(appPath, "package.json"), "utf8")) as {
    runId: string;
  };
  expect(manifest.runId).toBe(runId);
  await expect(access("/workspace/src")).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access("/home/node/out/dist")).rejects.toMatchObject({ code: "ENOENT" });
  const project = join(dirname(profile), "fixture-project");
  await writePlugin(project, "artifact-simple", false);
  await writePlugin(project, "artifact-program", true);
  const graph = JSON.parse(await readFile(join(appPath, "dist/main/graph.json"), "utf8")) as {
    chunks: Array<{ modules: string[] }>;
  };
  expect(graph.chunks.flatMap(({ modules }) => modules)).not.toContainEqual(
    expect.stringMatching(/^src\/(?:host|application)\/db\//),
  );

  const env = await privateDesktopEnv(profile);
  const ssh = join(env.HOME!, ".ssh");
  await mkdir(ssh, { mode: 0o700 });
  const config = join(ssh, "config");
  const sshConfig =
    "Include extra.conf\nHost Artifact-Test Artifact-Other\n    HostName artifact.invalid\n";
  const oldTargets = JSON.stringify([{ id: "ofset-test", alias: "ofset-test" }]);
  const oldConfig = "Host legacy\n    HostName legacy.invalid\n";

  const sessions = new Set();
  let firstGrants: string | undefined;
  const archives = join(profile, "archives");
  const historicalPath = join(archives, "historical.jsonl");
  const historic = {
    version: 1,
    session: "previous",
    seq: 1,
    at: "2026-12-23T08:21:10.000Z",
    completedAt: "2026-12-23T08:21:11.000Z",
    chatId: "old",
    chat: "Old chat",
    target: "archive-test",
    type: "SSH",
    status: "error",
    truncated: false,
    code: 7,
  };
  await mkdir(archives, { mode: 0o700 });
  await writeFile(historicalPath, JSON.stringify(historic) + "\n", { mode: 0o600 });
  for (const phase of ["fresh-profile", "same-profile"]) {
    if (phase === "same-profile") {
      await writeFile(join(profile, "targets.json"), oldTargets, { mode: 0o600 });
      await writeFile(join(profile, "config"), oldConfig, { mode: 0o600 });
    }
    const desktop = await _electron.launch({
      cwd: project,
      executablePath: join(packagePath, "start"),
      args: [],
      chromiumSandbox: false,
      env: { ...env, SD_PLUGIN_PROJECT: project },
    });
    const child = desktop.process();
    const exit = once(child, "exit");
    try {
      const page = await desktop.firstWindow();
      await expect(page.getByRole("status")).toHaveText("В конфигурации SSH нет алиасов серверов.");
      expect(
        await desktop.evaluate(({ app }) => ({
          entry: app.getAppPath(),
          executable: process.execPath,
          packaged: app.isPackaged,
        })),
      ).toEqual({
        entry: appPath,
        executable: join(packagePath, "server-debugger"),
        packaged: true,
      });
      const initial = await page.evaluate(() => window.ide.snapshot());
      const grantSnapshot = await readFile(join(profile, "plugin-grants.json"), "utf8");
      if (firstGrants === undefined) {
        const grants = JSON.parse(grantSnapshot) as { keys: string[] };
        expect(
          grants.keys
            .map((key) => {
              const [id, , , , , edition] = JSON.parse(key) as string[];
              expect(edition).toMatch(/^stock\/[a-f0-9]{64}$/);
              return id;
            })
            .sort(),
        ).toEqual(["cat", "hostname", "ls"]);
        firstGrants = grantSnapshot;
      } else {
        expect(grantSnapshot).toBe(firstGrants);
      }
      expect(initial.targetImport).toMatchObject({ status: "ready", servers: [] });
      expect(initial.chats).toEqual([]);
      sessions.add(initial.sessionId);
      expect(await page.evaluate(() => window.ide.listPlugins())).toEqual([
        expect.objectContaining({ id: "artifact-program", status: "ready", version: "1.0.0" }),
        expect.objectContaining({ id: "artifact-simple", status: "ready", version: "1.0.0" }),
      ]);
      const sidebar = page.getByRole("button", { name: "Список чатов", exact: true });
      if ((await sidebar.getAttribute("aria-expanded")) === "false") await sidebar.click();
      await page.locator("button.new-chat").click();
      const input = page.getByRole("textbox", { name: "Сообщение" });
      await expect(page.locator('label[for="draft"]')).toHaveCount(0);
      await expect(input).toHaveAttribute("placeholder", "Напишите сообщение…");
      await input.fill("Проверка ввода");
      await expect(input).toHaveValue("Проверка ввода");
      const chatId = (await page.evaluate(() => window.ide.snapshot())).chats[0]?.id;
      expect(chatId).toBeTruthy();
      if (!chatId) throw new Error("No chat was opened");
      await expect(
        page.evaluate((id) => window.ide.sendMessage(id, "Синтетический запрос"), chatId),
      ).rejects.toThrow("Unable to handle the agent command");
      const extra = join(ssh, "extra.conf");
      await writeFile(extra, "Host Artifact-Included\n    HostName included.invalid\n", {
        mode: 0o600,
      });
      await writeFile(config, sshConfig, { mode: 0o600 });
      const snapshot = () => page.evaluate(() => window.ide.snapshot());
      const serverButton = page.getByRole("button", { name: "Серверы", exact: true });
      await expect(page.getByRole("status")).toHaveCount(0);
      await serverButton.click();
      const alias = page.getByRole("checkbox", { name: "Artifact-Test", exact: true });
      await expect(page.getByRole("checkbox")).toHaveCount(3);
      await expect(alias).not.toBeChecked();
      await alias.check();
      await page.getByRole("button", { name: "Применить", exact: true }).click();
      expect((await snapshot()).chats[0]?.serverIds).toEqual(["artifact-test"]);
      const imported = (await snapshot()).targetImport?.servers;
      expect(imported).toHaveLength(3);
      expect(imported).toEqual(
        expect.arrayContaining([
          { id: "artifact-included", label: "Artifact-Included" },
          { id: "artifact-other", label: "Artifact-Other" },
          { id: "artifact-test", label: "Artifact-Test" },
        ]),
      );
      if ((await sidebar.getAttribute("aria-expanded")) === "false") await sidebar.click();
      await page.locator("button.new-chat").click();
      await serverButton.click();
      await expect(page.getByRole("checkbox", { checked: true })).toHaveCount(0);
      await page.getByRole("button", { name: "Закрыть", exact: true }).click();
      await page.getByRole("button", { name: "Закрыть чат", exact: true }).click();
      await expect.poll(async () => (await snapshot()).chats).toHaveLength(1);
      await rm(config);
      await expect.poll(async () => (await snapshot()).chats[0]?.serverIds).toEqual([]);
      await expect(input).toHaveValue("Проверка ввода");
      expect(await page.evaluate(() => Object.keys(window.ide))).not.toContain("connectDb");
      expect(await page.evaluate(() => Object.keys(window.ide))).not.toContain("submitSql");
      if (phase === "same-profile") {
        await desktop.evaluate(({ dialog }, path) => {
          dialog.showOpenDialog = () => Promise.resolve({ canceled: false, filePaths: [path] });
        }, historicalPath);
        expect(await page.evaluate(() => window.ide.auditEntries())).toEqual([]);
        const archive = await page.evaluate(() => window.ide.loadArchive());
        expect(archive?.entries).toEqual([historic]);
        if (!archive) throw new Error("Missing previous session archive");
        const name = await page.evaluate(
          (id) => window.ide.exportLog({ kind: "archive", id }, {}),
          archive.id,
        );
        expect(JSON.parse(await readFile(join(archives, name), "utf8"))).toEqual(historic);
      }
      const subscribed = await test.step(
        "observe and remove a bridge subscription",
        () =>
          page.evaluate(async () => {
            let notifications = 0;
            const seen = new Promise<void>((resolve) => {
              const unsubscribe = window.ide.onChange(() => {
                notifications++;
                unsubscribe();
                resolve();
              });
            });
            await window.ide.openChat("First update");
            await seen;
            const next = new Promise<void>((resolve) => {
              const unsubscribe = window.ide.onChange(() => {
                unsubscribe();
                resolve();
              });
            });
            await window.ide.openChat("Second update");
            await next;
            return notifications;
          }),
        { timeout: 6000 },
      );
      expect(subscribed).toBe(1);
      const processes = await desktop.evaluate(({ app }) =>
        app.getAppMetrics().map(({ pid }) => pid),
      );
      expect(processes.length).toBeGreaterThan(1);
      await test.step(
        "wait for the product to exit after closing the window",
        async () => {
          await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
          expect(await exit).toEqual([0, null]);
        },
        { timeout: 6000 },
      );
      await expect
        .poll(async () => {
          const states = await Promise.all(
            processes.map((pid) => readFile(`/proc/${pid}/stat`, "utf8").catch(() => "")),
          );
          return states.filter((state) => state && !/\) Z /.test(state)).length;
        })
        .toBe(0);
    } finally {
      if (child.exitCode === null && !child.signalCode) await desktop.close();
    }
  }
  expect(sessions.size).toBe(2);
  expect(await readFile(join(profile, "targets.json"), "utf8")).toBe(oldTargets);
  expect(await readFile(join(profile, "config"), "utf8")).toBe(oldConfig);
});
