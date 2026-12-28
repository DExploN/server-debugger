import { createHash } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { _electron, expect } from "@playwright/test";
import type {} from "../../src/renderer/platform/ide";
import { privateDesktopEnv, test } from "./desktop-fixture";

const packagePath = "/opt/server-debugger";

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
  const workers = join(appPath, "dist/workers");
  for (const component of ["index.cjs", "plugin-launcher", "sandbox.node", "ssh-io.node"])
    await expect(access(join(workers, component))).resolves.toBeUndefined();
  await expect(access(join(workers, "plugin-install"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access("/workspace/src")).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access("/home/node/out/dist")).rejects.toMatchObject({ code: "ENOENT" });
  const project = join(dirname(profile), "fixture-project");
  const graph = JSON.parse(await readFile(join(appPath, "dist/main/graph.json"), "utf8")) as {
    chunks: Array<{ modules: string[] }>;
  };
  const modules = graph.chunks.flatMap((chunk) => chunk.modules);
  expect(modules).not.toContainEqual(expect.stringMatching(/^src\/(?:host|application)\/db\//));
  expect(modules).not.toContainEqual(
    expect.stringMatching(/plugins\/nginx-(?:compare|logs)\/|src\/host\/ssh\/sftp\.ts/),
  );

  const env = await privateDesktopEnv(profile);
  const codex = join(dirname(profile), "fixture-codex");
  await writeFile(
    codex,
    `#!/usr/local/bin/node
const version = "0.180.0";
if (process.argv[2] === "--version") {
  console.log("codex-cli " + version);
  process.exit(0);
}
const args = process.argv.slice(3);
const config = {
  mcp_servers: {}, plugins: {}, model_providers: {},
  chatgpt_base_url: "https://chatgpt.com/backend-api/",
  features: {},
};
for (let i = 0; i < args.length; i++) {
  if (args[i] === "-c") {
    const [key, value] = args[++i].split("=");
    config[key] = JSON.parse(value);
  } else if (args[i] === "--disable") config.features[args[++i]] = false;
}
const replies = {
  initialize: {
    userAgent: "server_debugger/" + version + " fixture", codexHome: process.env.CODEX_HOME,
    platformOs: "linux", platformFamily: "unix",
  },
  "config/read": { config, origins: {}, layers: null },
  "configRequirements/read": { requirements: null, supportsIndependentSpeedModes: true },
  "model/list": { data: [
    { id: "catalog-fixture", model: "fixture", displayName: "Fixture", hidden: false, isDefault: false, supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Fixture effort" }], defaultReasoningEffort: "medium" },
    { id: "catalog-alternate", model: "alternate", displayName: "Alternate", hidden: false, isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "high", description: "Fixture effort" }], defaultReasoningEffort: "high" },
  ] },
};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id !== undefined) console.log(JSON.stringify({ id, result: replies[method] }));
});
`,
    { mode: 0o700 },
  );
  const ssh = join(env.HOME!, ".ssh");
  await mkdir(ssh, { mode: 0o700 });
  const config = join(ssh, "config");
  const sshConfig =
    "Include extra.conf\nHost Artifact-Test Artifact-Other\n    HostName artifact.invalid\n";
  const oldTargets = JSON.stringify([{ id: "ofset-test", alias: "ofset-test" }]);
  const oldConfig = "Host legacy\n    HostName legacy.invalid\n";

  await mkdir(project, { mode: 0o700 });
  const legacyDraft = join(profile, "plugin-drafts");
  const legacyStage = join(project, "plugins/.draft-old");
  for (const directory of [legacyDraft, legacyStage]) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(join(directory, "fixture"), "existing plugin data");
  }
  const launcher = join(dirname(profile), "fixture-launcher");
  const diagnostics = join(dirname(profile), "fixture-diagnostics");
  await writeFile(
    launcher,
    '#!/bin/bash\nexec /opt/server-debugger/start "$@" 2> >(tee "$SD_FIXTURE_DIAGNOSTICS" >&2)\n',
    { mode: 0o700 },
  );
  const sessions = new Set();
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
  const entry = "export default () => 'fixture';";
  const contract = JSON.stringify([{ args: {}, stdout: "fixture" }]);
  const digest = (contents: string) => createHash("sha256").update(contents).digest("hex");
  const string = { type: "string", required: true, minLength: 1, maxLength: 128 };
  const retired = {
    "nginx-compare": {
      input: { from_server_id: string, from_path: string, to_server_id: string, to_path: string },
      capabilities: ["sftp"],
      templates: [],
      streams: [],
      result: { type: "json", maxBytes: 1024 },
    },
    "nginx-logs": {
      input: { target: string, container: string },
      capabilities: ["ssh"],
      templates: [
        {
          id: "nginx-logs",
          target: "target",
          executable: "/usr/bin/docker",
          args: ["logs", "--since=2m", "--tail=50"],
        },
      ],
      streams: ["stdout", "stderr"],
      result: { type: "text", maxBytes: 65536 },
    },
  };
  for (const phase of ["fresh-profile", "same-profile"]) {
    for (const [id, declaration] of Object.entries(retired)) {
      const bundle = join(project, "plugins", id);
      await mkdir(join(bundle, "tests"), { recursive: true, mode: 0o700 });
      await writeFile(join(bundle, "index.ts"), entry);
      await writeFile(join(bundle, "tests/contract.json"), contract);
      await writeFile(
        join(bundle, "plugin.json"),
        JSON.stringify({
          id,
          name: id,
          description: "Retired test bundle",
          version: "1.0.0",
          sdkVersion: "1.0.0",
          ...(phase === "fresh-profile"
            ? declaration
            : {
                input: {},
                capabilities: [],
                templates: [],
                streams: [],
                result: { type: "text", maxBytes: 1024 },
                entry: "index.ts",
                files: { "index.ts": digest(entry), "tests/contract.json": digest(contract) },
              }),
        }),
      );
    }
    if (phase === "same-profile") {
      await writeFile(join(profile, "targets.json"), oldTargets, { mode: 0o600 });
      await writeFile(join(profile, "config"), oldConfig, { mode: 0o600 });
    }
    const preferred = phase === "same-profile" ? "alternate" : "";
    const desktop = await _electron.launch({
      cwd: project,
      executablePath: launcher,
      args: [],
      chromiumSandbox: false,
      env: {
        ...env,
        SD_PLUGIN_PROJECT: project,
        SD_FIXTURE_DIAGNOSTICS: diagnostics,
        SD_CODEX_LOCAL: codex,
        SD_CODEX_MODEL: preferred,
        CODEX_VERSION: "0.180.0",
      },
    });
    const child = desktop.process();
    const exit = once(child, "exit");
    try {
      const page = await desktop.firstWindow();
      for (const id of Object.keys(retired))
        await expect
          .poll(() => readFile(diagnostics, "utf8"))
          .toContain(`Plugin ${id}: INVALID_MANIFEST`);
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
      expect(initial.targetImport).toMatchObject({ status: "ready", servers: [] });
      expect(initial.chats).toEqual([]);
      sessions.add(initial.sessionId);
      const sidebar = page.getByRole("button", { name: "Список чатов", exact: true });
      if ((await sidebar.getAttribute("aria-expanded")) === "false") await sidebar.click();
      await expect(page.getByRole("button", { name: "Плагины", exact: true })).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "Студия разработки" })).toHaveCount(0);
      expect(await page.evaluate(() => "listPlugins" in window.ide)).toBe(false);
      await page.locator("button.new-chat").click();
      const input = page.getByRole("textbox", { name: "Сообщение" });
      await expect(page.locator('label[for="draft"]')).toHaveCount(0);
      await expect(input).toHaveAttribute("placeholder", "Напишите сообщение…");
      await input.fill("Проверка ввода");
      await expect(input).toHaveValue("Проверка ввода");
      const chatId = (await page.evaluate(() => window.ide.snapshot())).chats[0]?.id;
      expect(chatId).toBeTruthy();
      expect((await page.evaluate(() => window.ide.snapshot())).chats[0]?.model).toMatchObject(
        preferred ? { id: "alternate", effort: "high" } : { id: "fixture", effort: "medium" },
      );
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
      await expect(page.getByRole("checkbox")).toHaveCount(9);
      await expect(alias).not.toBeChecked();
      await alias.check();
      await page.getByRole("button", { name: "Применить", exact: true }).click();
      expect((await snapshot()).chats[0]?.serverIds).toEqual(["artifact-test"]);
      const imported = (await snapshot()).targetImport?.servers;
      expect(imported).toHaveLength(3);
      expect(imported).toEqual(
        expect.arrayContaining([
          { id: "artifact-included", label: "Artifact-Included", system: false, docker: false },
          { id: "artifact-other", label: "Artifact-Other", system: false, docker: false },
          { id: "artifact-test", label: "Artifact-Test", system: false, docker: false },
        ]),
      );
      if ((await sidebar.getAttribute("aria-expanded")) === "false") await sidebar.click();
      await page.locator("button.new-chat").click();
      await expect
        .poll(async () => {
          const active = await page.locator("#messages").getAttribute("data-chat-id");
          return !!active && active !== chatId;
        })
        .toBe(true);
      await expect(input).toBeEnabled();
      await expect(input).toHaveValue("");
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
        expect(JSON.parse(await readFile(historicalPath, "utf8"))).toEqual(historic);
        expect(await page.evaluate(() => Object.keys(window.ide))).not.toContain("loadArchive");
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
  for (const directory of [legacyDraft, legacyStage])
    expect(await readFile(join(directory, "fixture"), "utf8")).toBe("existing plugin data");
  expect(await readFile(join(profile, "targets.json"), "utf8")).toBe(oldTargets);
  expect(await readFile(join(profile, "config"), "utf8")).toBe(oldConfig);
});
