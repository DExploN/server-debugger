import { diagnosticToml } from "../fixtures/codex/diagnostic.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  access,
  chmod,
  readdir,
  mkdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { _electron, expect } from "@playwright/test";
import type {} from "../../src/renderer/platform/ide";
import { privateDesktopEnv, test } from "./desktop-fixture";

const packagePath = "/opt/server-debugger";

test("starts and closes the current portable application from an isolated directory", async ({
  profile,
}) => {
  await checkPackage(profile);
});

async function checkPackage(profile: string) {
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
  const codex = join(env.HOME!, ".codex");
  const workspace = join(project, "workspace");
  await mkdir(codex);
  await mkdir(join(workspace, ".codex"), { recursive: true });
  await writeFile(
    join(codex, "config.toml"),
    '[projects."' + workspace + '"]\ntrust_level="trusted"',
  );
  await expect(access("/usr/lib/server-debugger/codex")).rejects.toMatchObject({ code: "ENOENT" });
  const ssh = join(env.HOME!, ".ssh");
  await mkdir(ssh, { mode: 0o700 });
  const config = join(ssh, "config");
  const sshConfig =
    "Include extra.conf\nHost Artifact-Test Artifact-Other\n    HostName artifact.invalid\n";
  const oldTargets = JSON.stringify([{ id: "ofset-test", alias: "ofset-test" }]);
  const oldConfig = "Host legacy\n    HostName legacy.invalid\n";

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
      const bundle = join(workspace, "plugins", id);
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
    await writeFile(
      join(workspace, ".codex/config.toml"),
      (preferred ? 'model="alternate"\nmodel_reasoning_effort="high"\n' : "") + diagnosticToml(),
    );
    const desktop = await _electron.launch({
      cwd: project,
      executablePath: launcher,
      args: [],
      chromiumSandbox: false,
      env: {
        ...env,
        SD_PLUGIN_PROJECT: project,
        SD_PLUGIN_NODE: process.execPath,
        SD_FIXTURE_DIAGNOSTICS: diagnostics,
        PATH: "/opt/fixture/bin:" + env.PATH,
        ...(preferred && { SD_CODEX_LOCAL: "/opt/fixture/bin/codex" }),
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
      if (!process.env.SD_PROJECT_CASE) {
        await expect(
          page.getByRole("alert").filter({ hasText: "Войдите в Codex через ChatGPT" }),
        ).toBeVisible();
        expect((await page.evaluate(() => window.ide.snapshot())).chats).toEqual([]);
        await desktop.close();
        expect(await exit).toEqual([0, null]);
        continue;
      }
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
      await expect(page.getByText("В конфигурации SSH нет алиасов серверов.")).toHaveCount(0);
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
      const second = await page.locator("#messages").getAttribute("data-chat-id");
      if ((await sidebar.getAttribute("aria-expanded")) === "false") await sidebar.click();
      const row = page.locator(`#chats [data-chat-id="${second}"]`);
      await row.hover();
      await row.getByRole("button", { name: "Закрыть чат", exact: true }).click();
      const drawerClose = page.getByRole("button", { name: "Закрыть список чатов" });
      if (await drawerClose.isVisible()) await drawerClose.click();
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
          const confirm = page.getByRole("dialog", { name: "Закрыть приложение?" });
          await expect(confirm).toContainText("черновики (1)");
          await confirm.getByRole("button", { name: "Закрыть приложение" }).click();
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
}

if (process.env.SD_PROJECT_CASE)
  test("checks project diagnostics from source and package", async ({ profile }) => {
    test.setTimeout(60000);
    const packaged = process.env.SD_PROJECT_CASE !== "source";
    const base = dirname(profile);
    if (packaged) {
      const other = join(base, "repeat/profile");
      await mkdir(other, { recursive: true, mode: 0o700 });
      await checkPackage(other);
    }
    const project = join(base, "fixture");
    const workspace = join(project, "workspace");
    const env = await privateDesktopEnv(profile);
    const home = env.HOME!;
    const codex = join(home, packaged ? "custom" : ".codex");
    const cli = "/opt/fixture/bin/codex";
    const options = {
      executablePath: packaged
        ? join(packagePath, "start")
        : join(process.env.ELECTRON_OVERRIDE_DIST_PATH!, "electron"),
      args: packaged ? [] : [join(process.env.SD_OUT!, "dist/main/index.cjs")],
      cwd: packaged ? base : project,
      env: {
        ...env,
        SD_PLUGIN_PROJECT: project,
        SD_PLUGIN_NODE: process.execPath,
        ...(packaged && { CODEX_HOME: codex }),
        PATH: "/opt/fixture/bin:" + env.PATH,
      },
    };
    function rejected(reason: RegExp) {
      const result = spawnSync(options.executablePath, ["--no-sandbox", ...options.args], {
        cwd: options.cwd,
        env: { ...options.env, SD_CODEX_LOCAL: cli },
        encoding: "utf8",
        timeout: 8000,
        killSignal: "SIGKILL",
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(reason);
    }
    const manifest = JSON.parse(
      await readFile(
        packaged
          ? join(packagePath, "hostname.json")
          : "src/main/stock-plugins/hostname/plugin.json",
        "utf8",
      ),
    );
    for (const dir of [
      codex,
      join(home, ".ssh"),
      join(project, "scripts"),
      join(project, ".git"),
      join(workspace, ".codex"),
      join(project, "plugins/hostname"),
    ])
      await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(join(project, "scripts/start-isolated.mjs"), "");
    await writeFile(
      join(project, "plugins/hostname/plugin.json"),
      JSON.stringify({ ...manifest, name: "Parent" }),
    );
    await writeFile(join(home, ".ssh/config"), "Host probe\n  HostName probe.invalid\n");
    const trust = [project, workspace]
      .map((path) => '[projects."' + path + '"]\ntrust_level="trusted"')
      .join("\n");
    await writeFile(join(codex, "config.toml"), trust);
    const plugins = join(workspace, "plugins");
    const externalId = "fixture.hostname";
    const bundle = join(plugins, externalId);
    const { allowedArgs: _allowedArgs, ...fixedHostname } = manifest;
    const write = (name: string) =>
      writeFile(
        join(bundle, "plugin.json"),
        JSON.stringify({ ...fixedHostname, id: externalId, name }),
      );
    for (const configured of [true, false]) {
      await writeFile(
        join(workspace, ".codex/config.toml"),
        (configured ? 'model="alternate"\nmodel_reasoning_effort="high"\n' : "") + diagnosticToml(),
      );
      const desktop = await _electron.launch({
        ...options,
        chromiumSandbox: false,
        env: {
          ...options.env,
          ...(packaged && configured && { SD_CODEX_LOCAL: cli }),
          SD_CODEX_MODEL: configured ? "fixture" : "alternate",
        },
      });
      try {
        const page = await desktop.firstWindow({ timeout: 8000 });
        expect(await desktop.evaluate(({ app }) => app.isPackaged)).toBe(packaged);
        const sidebar = page.getByRole("button", { name: "Список чатов", exact: true });
        if ((await sidebar.getAttribute("aria-expanded")) === "false") await sidebar.click();
        if (configured) {
          const local = join(workspace, ".codex/local.toml");
          await writeFile(local, 'private_field="secret-marker"\nmodel=false');
          await page.locator("button.new-chat").click();
          await expect(
            page
              .getByRole("alert")
              .filter({ hasText: "workspace/.codex/local.toml — проверьте model" })
              .first(),
          ).toBeVisible();
          await expect(page.locator("body")).not.toContainText(/private_field|secret-marker/);
          expect((await page.evaluate(() => window.ide.snapshot())).chats).toEqual([]);
          await rm(local);
          await writeFile(join(codex, "config.toml"), "");
          await page.locator("button.new-chat").click({ timeout: 5000 });
          await expect(
            page.getByRole("alert").filter({ hasText: workspace }).first(),
          ).toBeVisible();
          await writeFile(join(codex, "config.toml"), trust);
        }
        await page.locator("button.new-chat").click({ timeout: 5000 });
        const input = page.getByRole("textbox", { name: "Сообщение" });
        await expect(input).toBeVisible();
        const indicator = page.locator(".thread-header").getByRole("button", {
          name: /^Самодиагностика чата · /,
        });
        const dialog = page.getByRole("dialog", { name: "Самодиагностика чата" });
        const passed = "Самодиагностика чата · Проверка пройдена";
        const failed = "Самодиагностика чата · Проверка не пройдена";
        await expect(indicator).toHaveAccessibleName(passed);
        await expect(indicator).toHaveAttribute("title", passed);
        await expect(dialog).toHaveCount(0);
        await indicator.press("Enter");
        await expect(dialog.getByRole("status")).toHaveText("Проверка пройдена");
        await expect(dialog).toContainText(workspace);
        await expect(dialog.getByRole("button", { name: "Повторить проверку" })).toBeEnabled();
        await dialog.getByRole("button", { name: "Закрыть" }).click();
        await expect(indicator).toBeFocused();
        await indicator.press("Space");
        await expect(dialog).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(indicator).toBeFocused();

        async function retry() {
          await indicator.click();
          await dialog.getByRole("button", { name: /^Повторить (попытку|проверку)$/ }).click();
        }

        async function refusal(reason: string) {
          await expect(dialog.getByRole("alert")).toContainText(reason);
          await expect(page.locator("body")).not.toContainText(
            /private_name|secret-marker|user@example.test/,
          );
          await expect(indicator).toHaveAccessibleName(failed);
          await expect(dialog.getByRole("status")).toHaveText("Проверка не пройдена");
          await expect(dialog.getByRole("button", { name: "Повторить попытку" })).toBeEnabled();
          await page.keyboard.press("Escape");
        }
        const expected = configured
          ? { id: "alternate", effort: "high" }
          : { id: "fixture", effort: "medium" };
        await expect
          .poll(async () => (await page.evaluate(() => window.ide.snapshot())).chats[0]?.model)
          .toMatchObject(expected);
        await expect(
          page.getByRole("button", {
            name: "Модель чата: " + expected.id + ", " + expected.effort,
          }),
        ).toBeVisible();
        const inspect = (id: string, previous?: string) =>
          desktop.evaluate(
            (_electron, [id, revision]) =>
              (
                globalThis as unknown as {
                  inspectPlugin(
                    id: string,
                    previous?: string,
                  ):
                    | {
                        name: string;
                        revision: string;
                        current: boolean;
                      }
                    | undefined;
                }
              ).inspectPlugin(id, revision),
            [id, previous] as const,
          );
        const stock = await inspect("hostname");
        expect(stock).toMatchObject({ name: "Hostname", current: true });
        const inspectExternal = () => inspect(externalId);
        if (configured) {
          await mkdir(bundle, { recursive: true });
          const collision = join(plugins, "hostname");
          await mkdir(collision);
          await writeFile(
            join(collision, "plugin.json"),
            JSON.stringify({ ...manifest, name: "Workspace replacement" }),
          );
          await write("Diagnostic");
          await expect.poll(inspectExternal).toMatchObject({ name: "Diagnostic" });
          expect(await inspect("hostname")).toEqual(stock);
          const first = (await inspectExternal())!;
          await write("Updated");
          await expect.poll(inspectExternal).toMatchObject({ name: "Updated" });
          expect(first.current).toBe(true);
          const updated = await inspect(externalId, first.revision);
          expect(updated).toMatchObject({ current: false });
          expect(updated?.revision).not.toBe(first.revision);
          await rm(plugins, { recursive: true });
          await expect.poll(inspectExternal).toBeUndefined();
          expect(await inspect("hostname")).toEqual(stock);
        }
        await page.getByRole("button", { name: "Серверы", exact: true }).click();
        await page.getByRole("checkbox", { name: "probe", exact: true }).check();
        await page.getByRole("button", { name: "Применить", exact: true }).click();

        if (configured) {
          await mkdir(bundle, { recursive: true });
          await write("Original");
          await expect.poll(inspectExternal).toMatchObject({ name: "Original" });
          const saved = join(project, "original");
          await rename(workspace, saved);
          await writeFile(workspace, "ordinary file");
          await retry();
          await refusal("Рабочая папка «" + workspace + "»");
          await expect(page.getByRole("button", { name: "Отправить", exact: true })).toBeDisabled();
          await rm(workspace);
          await rename(saved, workspace);
          const local = join(workspace, ".codex/local.toml");
          await writeFile(local, '[mcp_servers.private_name]\nargs="secret-marker"');
          await retry();
          await refusal("workspace/.codex/local.toml — проверьте mcp_servers");
          await expect(page.locator("body")).not.toContainText(/private_name|secret-marker/);
          await rm(local);
          await retry();
          await expect(indicator).toHaveAccessibleName(passed);
          await page.keyboard.press("Escape");
          await rename(workspace, saved);
          await mkdir(bundle, { recursive: true });
          await mkdir(join(workspace, ".codex"));
          await writeFile(join(workspace, ".codex/config.toml"), "");
          await write("Replacement");
          await expect.poll(inspectExternal).toBeUndefined();
          expect(await inspect("hostname")).toEqual(stock);
          await input.fill("workspace changed");
          await retry();
          await refusal("Рабочая папка «" + workspace + "»");
          await input.press("Enter");
          await expect(input).toHaveValue("workspace changed");
          await expect(access(join(profile, "selection"))).rejects.toMatchObject({
            code: "ENOENT",
          });
          await rm(workspace, { recursive: true });
          await rename(saved, workspace);
          await rm(plugins, { recursive: true });
        }
        for (const [marker, reason] of [
          ["trust", workspace],
          ["readonly", "Отправка заблокирована"],
          ["incomplete", "Отправка заблокирована"],
          ["native", "доступность песочницы"],
          ["signed-out", "Войдите в Codex через ChatGPT"],
          ["free", "поддерживаемая подписка ChatGPT"],
        ] as const) {
          const draft = "test draft " + marker;
          await input.fill(draft);
          const flag = join(profile, marker);
          if (marker === "trust") await writeFile(join(codex, "config.toml"), "");
          else if (marker === "readonly") await chmod(workspace, 0o500);
          else await writeFile(flag, "");
          await retry();
          await refusal(reason);
          await input.press("Enter");
          await expect(page.getByRole("button", { name: "Отправить", exact: true })).toBeDisabled();
          await expect(page.locator("body")).not.toContainText("user@example.test");
          await expect(input).toHaveValue(draft);
          if (marker === "trust") await writeFile(join(codex, "config.toml"), trust);
          else if (marker === "readonly") await chmod(workspace, 0o700);
          else await rm(flag);
          if (marker === "native") {
            expect(await readFile(join(profile, "refusal"), "utf8")).toMatch(
              /sandbox|namespace|bwrap/i,
            );
            await rm(join(profile, "refusal"));
          }
          await expect(access(join(profile, "selection"))).rejects.toMatchObject({
            code: "ENOENT",
          });
        }
        await retry();
        await expect(indicator).toHaveAccessibleName(passed);
        await page.keyboard.press("Escape");
        await expect(input).toHaveValue("test draft free");
        const checks = () => readFile(join(profile, "checks"), "utf8");
        const chatId = await page.evaluate(async () => (await window.ide.snapshot()).chats[0]!.id);
        const initial = await checks();
        await writeFile(join(workspace, ".codex/local.toml"), 'model_reasoning_effort="medium"');
        await expect.poll(checks).toBe(initial + "x");
        await expect(indicator).toHaveAccessibleName(passed);
        await page.evaluate(
          async ({ chatId, expected }) => {
            await window.ide.setModel(
              chatId,
              expected.id === "fixture" ? "alternate" : "fixture",
              expected.id === "fixture" ? "high" : "medium",
            );
            await window.ide.setModel(chatId, expected.id, expected.effort);
          },
          { chatId, expected },
        );
        const before = await checks();
        expect(before).toBe(initial + "x");
        await retry();
        await expect.poll(checks).toBe(before + "x");
        await expect(indicator).toHaveAccessibleName(passed);
        await page.keyboard.press("Escape");
        await expect(access(join(profile, "selection"))).rejects.toMatchObject({ code: "ENOENT" });
        await input.press("Enter");
        await expect(input).toHaveValue("");
        expect(await checks()).toBe(before + "x");
        expect((await readdir(workspace)).filter((name) => name.startsWith(".sd-check-"))).toEqual(
          [],
        );
        expect(JSON.parse(await readFile(join(profile, "selection"), "utf8"))).toEqual([
          expected.id,
          expected.effort,
        ]);
        await rm(join(profile, "selection"));
        await writeFile(join(profile, "hold"), "");
        const another = await page.evaluate(() => window.ide.openChat("Отмена проверки"));
        await expect.poll(checks).toBe(before + "xx");
        await expect
          .poll(async () =>
            page.evaluate(
              async (id) =>
                (await window.ide.snapshot()).chats.find((c) => c.id === id)?.agent?.check?.status,
              another,
            ),
          )
          .toBe("pending");
        await page.evaluate(
          async (id) =>
            window.ide.setServers(id, ["probe"], (await window.ide.snapshot()).revision),
          another,
        );
        await expect(
          page.evaluate((id) => window.ide.sendMessage(id, "blocked"), another),
        ).rejects.toThrow();
        await expect(access(join(profile, "selection"))).rejects.toMatchObject({ code: "ENOENT" });
        const sockets = await readFile(join(profile, "probe-sockets"), "utf8");
        await page.evaluate((id) => window.ide.closeChat(id), another);
        await expect
          .poll(async () =>
            (await readdir(workspace)).filter((name) => name.startsWith(".sd-check-")),
          )
          .toEqual([]);
        await expect(access(sockets)).rejects.toMatchObject({ code: "ENOENT" });
        await rm(join(profile, "hold"));
        await rm(join(workspace, ".codex/local.toml"));
      } finally {
        await desktop.close();
      }
    }
    await rename(workspace, join(project, "saved"));
    rejected(/Missing or invalid Codex workspace/);
    await symlink(project, workspace);
    rejected(/Missing or invalid Codex workspace/);
  });
