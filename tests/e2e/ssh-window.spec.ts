import { diagnosticToml } from "../fixtures/codex/diagnostic.js";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { _electron, expect } from "@playwright/test";
import type {} from "../../src/renderer/platform/ide";
import { declineReasonMaxLength } from "../../src/contracts/approval";
import { createSession } from "../../src/application/session";
import { openAudit } from "../../src/host/audit/jsonl";
import { fakeProvider } from "../fixtures/codex/provider";
import { sshCommands } from "../fixtures/ssh-trace.mjs";
import { windowFixture } from "../fixtures/ssh-window.mjs";
import { privateDesktopEnv, test } from "./desktop-fixture";

const { envPath, readMarker, effectPath, effects } = windowFixture;
const purpose = "Проверить согласование на синтетическом стенде";
const details = "Проверка карточки команды и стандартного ввода";
const feedbackMarker = "fixture-operator-feedback";
const declineReason = `  ${feedbackMarker}\nТолько запущенные контейнеры  `;
const revokedDraft = "fixture-withdrawn-draft";

type AdvertisedTool = { name: string; tools?: { name: string }[] };
type ToolRequest = {
  input: { type: string; role?: string; output?: unknown; tools?: AdvertisedTool[] }[];
  tools?: AdvertisedTool[];
  client_metadata: { thread_id: string };
};

function makeScript() {
  let next:
    | ((request: ToolRequest) => ReturnType<typeof call> | ReturnType<typeof reply>)
    | undefined;
  const failures: unknown[] = [];
  let namespace: string | undefined;
  let threadId: string | undefined;
  const call = (name: string, args: object) => ({
    name,
    arguments: JSON.stringify(args),
    namespace,
  });
  const reply = (text: string) => ({
    role: "assistant" as const,
    content: [{ type: "output_text" as const, text }],
  });
  function payload(request: ToolRequest) {
    const output = request.input.findLast(({ type }) => type === "function_call_output")?.output;
    return JSON.parse(
      typeof output === "string" ? output : (output as { text: string }[])[0]!.text,
    ) as {
      id?: string;
      status?: string;
      code?: string;
      reason?: string;
      revision?: unknown;
      output?: unknown;
    };
  }
  return {
    failures,
    respond(this: void, request: unknown) {
      try {
        assert(next, "Unexpected provider request");
        const input = request as ToolRequest;
        assert(input.client_metadata.thread_id, "Expected a diagnostic thread");
        threadId ??= input.client_metadata.thread_id;
        assert.equal(input.client_metadata.thread_id, threadId);
        return next(input);
      } catch (error) {
        failures.push(error);
        return reply("Сбой сценария провайдера");
      }
    },
    turn(
      prompt: string,
      toolId: string,
      args: object,
      finish: (
        value: ReturnType<typeof payload>,
      ) => string | { args: object; finish: (value: ReturnType<typeof payload>) => string },
      steer = false,
    ) {
      next = (request) => {
        assert(
          request.input.some(
            (item) => item.role === "user" && JSON.stringify(item).includes(prompt),
          ),
          "Unexpected operator prompt",
        );
        if (steer) assert.equal(payload(request).status, "denied");
        const tools = request.tools ?? request.input.flatMap((item) => item.tools ?? []);
        const declared = tools.find(
          ({ name, tools }) =>
            name === "execute_tool" || tools?.some(({ name }) => name === "execute_tool"),
        );
        assert(declared, "Missing diagnostic tools");
        if (toolId === "ssh-exec")
          assert.match(
            JSON.stringify(request),
            /submit docker exec CONTAINER_ID php -v through ssh-exec/,
          );
        if (toolId === "ps" || toolId === "docker-ps") {
          assert.match(JSON.stringify(request), /Current sudo permissions by SSH alias/);
          assert.match(JSON.stringify(request), /Prefer ordinary checked reads/);
          assert.match(JSON.stringify(request), /Only use the newly verified full Id/);
        }
        namespace = declared.tools && declared.name;
        next = (description) => {
          const { id, revision } = payload(description);
          assert(
            id === toolId && typeof revision === "string" && revision,
            "Expected the current tool revision",
          );
          next = (result) => {
            next = undefined;
            const outcome = finish(payload(result));
            if (typeof outcome === "string") return reply(outcome);
            next = (retry) => {
              next = undefined;
              return reply(outcome.finish(payload(retry)));
            };
            return call("execute_tool", { toolId, revision, args: outcome.args });
          };
          return call("execute_tool", { toolId, revision, args });
        };
        return call("describe_tool", { toolId });
      };
    },
  };
}

test("one packaged chat reads, agrees SSH effects and shows the server journal", async ({
  profile,
}) => {
  test.setTimeout(75_000);
  expect(process.env.SD_SSH_WINDOW).toBe("1");
  const env = await privateDesktopEnv(profile);
  const home = env.HOME!;
  const ssh = join(home, ".ssh");
  await cp("/home/node/.ssh", ssh, { recursive: true });
  const config = join(ssh, "config");
  const sshConfig = (await readFile(config, "utf8")).replaceAll("/home/node/.ssh", ssh);
  const codexHome = join(home, ".codex");
  await mkdir(codexHome, { mode: 0o700 });
  await writeFile(
    join(codexHome, "auth.json"),
    JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "synthetic-window" }),
    { mode: 0o600 },
  );
  const binary = "/opt/fixture/bin/codex";
  const root = dirname(profile);
  const workspace = join(root, "workspace");
  await mkdir(join(workspace, ".codex"), { recursive: true });
  await writeFile(join(workspace, ".codex/config.toml"), diagnosticToml());
  await writeFile(
    join(codexHome, "config.toml"),
    '[projects."' + workspace + '"]\ntrust_level="trusted"',
  );
  const version = process.env.SD_SSH_WINDOW_CODEX_VERSION;
  assert(version, "The integration controller must select a Codex version");
  expect(version).toMatch(/^\d+\.\d+\.\d+/);
  expect(execFileSync(binary, ["--version"], { encoding: "utf8" }).trim()).toBe(
    `codex-cli ${version}`,
  );
  const script = makeScript();
  const target = { id: "test-stage", alias: "test-stage" };
  const oldSession = createSession([target], "prior-ssh-window");
  const oldScope = oldSession.scope(oldSession.openChat("Прежний чат"));
  const oldAudit = await openAudit(profile, {
    sessionId: oldScope.sessionId,
    now: () => 0,
    maxValueBytes: 256,
    describe: () => ({ chat: "Прежний чат", target: target.alias }),
  });
  const oldIntent = await oldAudit.prepare({
    scope: oldScope,
    callId: "prior-call",
    utilityVersion: "1",
    delivery: "private",
    effect: "unknown",
    action: {
      kind: "ssh",
      targetIds: [target.id],
      resources: [],
      command: { kind: "text", text: "previous synthetic command" },
    },
  });
  expect(oldIntent.resourceKeys).toBeNull();
  oldAudit.sent(oldIntent);
  await oldAudit.finish(oldIntent, { status: "unknown" });
  const journal = join(profile, "logs");
  const fixturePartition = join(oldScope.sessionId, oldScope.chatId, `${target.id}.jsonl`);
  const fixtureLog = await readFile(join(journal, fixturePartition), "utf8");
  expect(fixtureLog).toContain('"status":"unknown"');

  const provider = await fakeProvider(script.respond);
  const packagePath = "/output/package";
  const trace = join(dirname(profile), "ssh-window.trace");
  const launcher = join(dirname(profile), "trace-start");
  await writeFile(
    launcher,
    `#!/bin/sh\nexec /usr/bin/strace -D -f -xx -s 131072 -e trace=execve -o "${trace}" -- "${packagePath}/start" "$@"\n`,
    { mode: 0o700 },
  );
  const launch = () =>
    _electron.launch({
      executablePath: launcher,
      chromiumSandbox: false,
      env: {
        ...env,
        SD_PLUGIN_PROJECT: root,
        SD_CODEX_LOCAL: binary,
        CODEX_HOME: codexHome,
        CODEX_VERSION: version,
      },
    });
  try {
    await writeFile(join(profile, "provider-url"), provider.baseUrl, { mode: 0o600 });
    await test.step("server settings apply across chats and survive a restart", async () => {
      const aliases = Array.from(
        { length: 20 },
        (_, i) => `Host zz-${i}\n  HostName fixture.invalid\n`,
      );
      await writeFile(config, [sshConfig, ...aliases].join("\n"));
      const desktop = await launch();
      try {
        const page = await desktop.firstWindow();
        await page.setViewportSize({ width: 330, height: 500 });
        const snapshot = () => page.evaluate(() => window.ide.snapshot());
        await expect.poll(async () => (await snapshot()).targetImport?.status).toBe("ready");
        await page.evaluate(async () => {
          await window.ide.openChat("Первый чат");
          await window.ide.openChat("Второй чат");
        });
        const sidebar = page.getByRole("button", { name: "Список чатов", exact: true });
        async function openChat(name: string) {
          if ((await sidebar.getAttribute("aria-expanded")) === "false") await sidebar.click();
          await page.locator("#chats").getByTitle(name, { exact: true }).click();
        }
        const opener = page.getByRole("button", { name: "Серверы", exact: true });
        const dialog = page.getByRole("dialog", { name: "Серверы" });
        const stage = dialog.getByRole("checkbox", { name: "test-stage", exact: true });
        const system = dialog.getByRole("checkbox", { name: "test-stage, sudo · Система" });
        const docker = dialog.getByRole("checkbox", { name: "test-stage, sudo · Docker" });
        const systemHint = dialog.getByText("для системной диагностики во всех чатах", {
          exact: false,
        });
        const dockerHint = dialog.getByText("Может измениться Docker-контекст.", { exact: false });
        const apply = dialog.getByRole("button", { name: "Применить" });
        await openChat("Первый чат");
        await opener.click();
        await stage.check();
        await apply.click();
        await expect(dialog).toHaveCount(0);
        await openChat("Второй чат");
        for (const close of ["Отмена", "Escape", "Закрыть"]) {
          await opener.click();
          await expect(stage).not.toBeChecked();
          await expect(system).not.toBeChecked();
          await expect(docker).not.toBeChecked();
          await system.hover();
          await expect(systemHint).toBeVisible();
          await expect(systemHint).toBeInViewport();
          await system.focus();
          await page.keyboard.press("Tab");
          await expect(docker).toBeFocused();
          await expect(dockerHint).toBeVisible();
          await expect(dockerHint).toBeInViewport();
          await page.keyboard.press("Space");
          await expect(docker).toBeChecked();
          if (close === "Escape") await page.keyboard.press("Escape");
          else await dialog.getByRole("button", { name: close, exact: true }).click();
          await expect(opener).toBeFocused();
        }
        await opener.click();
        await docker.check();
        await apply.click();
        await expect(dialog).toHaveCount(0);
        expect((await snapshot()).chats.map(({ serverIds }) => serverIds)).toEqual([
          ["test-stage"],
          [],
        ]);

        await openChat("Первый чат");
        await opener.click();
        await expect(stage).toBeChecked();
        await expect(docker).toBeChecked();
        await stage.uncheck();
        await apply.click();
        await expect(dialog).toHaveCount(0);
        await opener.click();
        await expect(stage).not.toBeChecked();
        await expect(docker).toBeChecked();
        await dialog.getByRole("button", { name: "Отмена" }).click();
      } finally {
        await desktop.close();
        await writeFile(config, sshConfig);
      }
      expect(sshCommands(await readFile(trace, "utf8"))).toEqual([]);
      expect(script.failures).toEqual([]);
    });
    const desktop = await launch();
    const child = desktop.process();
    const authMarkers = ["synthetic-window", "BEGIN OPENSSH PRIVATE KEY"];
    const markers = [
      ".env",
      readMarker,
      "synthetic first",
      "synthetic second",
      ...Object.values(effects),
      effectPath,
      purpose,
      details,
      feedbackMarker,
      revokedDraft,
      ...authMarkers,
    ];
    function privateValuesAreAbsent(text: string) {
      for (const marker of markers)
        expect(text.includes(marker), "Private value persisted").toBe(false);
    }
    try {
      expect(
        await desktop.evaluate(({ app }) => [app.isPackaged, app.getAppPath(), process.execPath]),
      ).toEqual([true, join(packagePath, "resources/app"), join(packagePath, "server-debugger")]);
      const page = await desktop.firstWindow();
      const snapshot = () => page.evaluate(() => window.ide.snapshot());
      await expect
        .poll(async () => (await snapshot()).targetImport?.servers.map(({ id }) => id))
        .toEqual(["test-prod", "test-stage"]);
      const sidebar = page.getByRole("button", { name: "Список чатов", exact: true });
      if ((await sidebar.getAttribute("aria-expanded")) === "false") await sidebar.click();
      await page.locator("button.new-chat").click();
      await expect.poll(async () => (await snapshot()).chats.length).toBe(1);
      const initial = await snapshot();
      const [chat] = initial.chats;
      assert(chat);
      const serverDialog = page.getByRole("button", { name: "Серверы", exact: true });
      await serverDialog.click();
      const restored = page.getByRole("dialog", { name: "Серверы" });
      await expect(
        restored.getByRole("checkbox", { name: "test-stage", exact: true }),
      ).not.toBeChecked();
      await expect(
        restored.getByRole("checkbox", { name: "test-stage, sudo · Система" }),
      ).not.toBeChecked();
      await expect(
        restored.getByRole("checkbox", { name: "test-stage, sudo · Docker" }),
      ).toBeChecked();
      await restored.getByRole("button", { name: "Отмена" }).click();
      expect(sshCommands(await readFile(trace, "utf8"))).toEqual([]);
      async function select(alias: string, value: boolean) {
        await serverDialog.click();
        await page.getByRole("checkbox", { name: alias, exact: true }).setChecked(value);
        await page.getByRole("button", { name: "Применить", exact: true }).click();
      }
      async function send(prompt: string) {
        await page.getByRole("textbox", { name: "Сообщение" }).fill(prompt);
        await page.getByRole("button", { name: "Отправить", exact: true }).click();
      }
      async function answer(text: string) {
        await expect(page.locator("#messages .assistant").filter({ hasText: text })).toHaveText(
          text,
        );
      }
      const approve = page.getByRole("button", { name: "Выполнить один раз", exact: true });
      const reasons = page.locator(".approval-reasons");
      async function read(
        prompt: string,
        tool: string,
        target: string,
        path: string,
        marker: string,
      ) {
        script.turn(
          prompt,
          tool,
          { target, args: tool === "ls" ? ["-1A", path] : [path] },
          (result) => {
            assert.equal(result.status, "ok");
            assert(
              JSON.stringify(result).includes(marker),
              "Missing marker in diagnostic tool result",
            );
            return `Ответ ${tool} ${marker}`;
          },
        );
        await send(prompt);
        if (path === envPath) {
          await expect(reasons).toContainText("Почему нужно подтверждение");
          await expect(reasons).toContainText(".env");
          await expect(reasons).toContainText("cat");
          await expect(
            page.getByText("Результат получит агент. Он может содержать секреты."),
          ).toBeVisible();
          await expect(page.getByLabel("Проверенная команда")).toHaveText(
            `exec cat -- '${envPath}'`,
          );
          await expect(page.locator(".approval-card textarea, .approval-card select")).toHaveCount(
            0,
          );
          expect(sshCommands(await readFile(trace, "utf8"))).toHaveLength(1);
          await approve.press("Escape");
          const field = page.getByRole("textbox", { name: "Причина отказа (необязательно)" });
          await expect(field).toBeFocused();
          await field.press("Escape");
          await expect(page.getByRole("button", { name: "Отмена", exact: true })).toBeFocused();
          await approve.click();
        }
        await answer(`Ответ ${tool} ${marker}`);
        await expect(approve).toHaveCount(0);
      }
      await select("test-prod", true);
      await read("Найди файл", "ls", "test-prod", dirname(envPath), ".env");
      await read("Прочитай файл", "cat", "test-prod", envPath, readMarker);

      const terminal = page.getByRole("region", { name: "Терминал", exact: true });
      const tab = (server: string) => terminal.getByRole("button", { name: new RegExp(server) });
      const blocks = terminal.getByRole("article");
      const commands = terminal.locator(".terminal-dispatch");
      await expect(tab("test-prod")).toHaveAttribute("aria-pressed", "true");
      await expect(blocks).toHaveCount(2);
      await expect(commands.nth(0)).toHaveText(`exec ls '-1A' -- '${dirname(envPath)}'`);
      await expect(blocks.nth(0).getByLabel("Стандартный вывод")).toContainText(".env");
      await expect(blocks.nth(1).getByLabel("Стандартный вывод")).toContainText(readMarker);
      script.turn(
        "Проверь отсутствующую команду",
        "head",
        { target: "test-prod", args: ["-n", "1", envPath] },
        (result) => {
          assert.equal(result.status, "error");
          return "Команда head отсутствует";
        },
      );
      await send("Проверь отсутствующую команду");
      await expect(reasons).toContainText("head");
      await approve.click();
      await answer("Команда head отсутствует");
      await expect(blocks).toHaveCount(3);
      await expect(commands.nth(2)).toHaveText(`exec head '-n' '1' -- '${envPath}'`);
      await expect(blocks.nth(2).getByLabel("Поток ошибок")).toContainText("head: not found");
      await expect(blocks.nth(2).locator('[role="tooltip"]')).toContainText("Код завершения 127");

      await select("test-stage", true);
      expect((await snapshot()).chats.map(({ id, serverIds }) => ({ id, serverIds }))).toEqual([
        { id: chat.id, serverIds: ["test-prod", "test-stage"] },
      ]);
      await answer(`Ответ cat ${readMarker}`);

      const cancel = page.getByRole("button", { name: "Отмена", exact: true });
      const reasonInput = page.getByRole("textbox", { name: "Причина отказа (необязательно)" });
      const reject = page.getByRole("button", { name: "Отклонить команду", exact: true });
      async function declineWithoutReason() {
        await cancel.click();
        await expect(reasonInput).toHaveValue("");
        await reject.click();
      }
      const warning = page.locator("fieldset").filter({ has: approve }).getByRole("alert");
      const promptIds = new Set<string>();
      const pendingId = async () => {
        const pending = (await snapshot()).chats.find(({ id }) => id === chat.id)?.prompts;
        expect(pending).toHaveLength(1);
        const id = pending![0]!.id;
        expect(promptIds.has(id)).toBe(false);
        promptIds.add(id);
        return id;
      };
      async function proposal(
        prompt: string,
        target: string,
        command: string,
        outcome: "allow" | "deny" | "revoke" | "edit",
        stdin?: string,
        reason?: string,
        steer = false,
      ) {
        script.turn(
          prompt,
          "ssh-exec",
          { target, command, purpose, details, ...(stdin !== undefined && { stdin }) },
          (result) => {
            if (outcome === "revoke") assert.equal(result.code, "DENIED");
            else assert.equal(result.status, outcome === "allow" ? "ok" : "denied");
            if (outcome === "deny") assert.equal(result.code, "OPERATOR_DECLINED");
            if (outcome === "edit") {
              assert.equal(result.code, "EXPLANATION_REQUIRED");
              assert.deepEqual(result.revision, { command: revised, target: "test-prod" });
            }
            assert.equal(result.reason, reason);
            return `Решение ${prompt}`;
          },
          steer,
        );
        await send(prompt);
        await expect(approve).toBeVisible();
        await expect(reasons).toContainText("ssh-exec");
        await expect(page.getByText(purpose)).toBeVisible();
        await expect(page.getByLabel("Пояснения к командам")).toHaveText(details);
        await expect(page.getByRole("textbox", { name: "Команда", exact: true })).toHaveValue(
          command,
        );
        await expect(page.getByText(`Сервер: ${target}`, { exact: true })).toBeVisible();
        if (stdin !== undefined)
          expect(await page.getByLabel("Стандартный ввод").textContent()).toBe(stdin);
        return pendingId();
      }
      const command = page.getByRole("textbox", { name: "Команда", exact: true });
      const revised = "namei -l /home/deploy/.ssh/deploy.pem";
      await proposal("Проверка конфигурации", "test-prod", "nginx -t", "edit");
      await expect(reasons).not.toContainText(".pem");
      await command.fill(revised);
      await expect(approve).toHaveCount(0);
      await page.getByRole("button", { name: "Проверить редакцию" }).click();
      await answer("Решение Проверка конфигурации");
      for (const [text, risks] of [
        [revised, [".ssh", ".pem"]],
        ["sudo -n -k -- nginx -t", ["для системы выключен"]],
        ["sudo -n -k -- docker ps", ["для Docker выключен"]],
      ] as const) {
        await proposal(text, "test-prod", text, "deny");
        for (const risk of risks) await expect(reasons).toContainText(risk);
        await declineWithoutReason();
        await answer(`Решение ${text}`);
      }
      const listingPrompt = await proposal(
        "Список контейнеров",
        "test-stage",
        "docker ps -a",
        "deny",
        undefined,
        declineReason,
      );
      await expect(warning).toHaveCount(0);
      await cancel.dblclick();
      await expect(reasonInput).toBeVisible();
      await expect(approve).toHaveCount(0);
      await expect(command).toBeDisabled();
      await reasonInput.fill("Черновик");
      await reasonInput.press("Escape");
      await expect(cancel).toBeFocused();
      await expect(command).toHaveValue("docker ps -a");
      await command.press("Escape");
      await expect(reasonInput).toBeFocused();
      await expect(reasonInput).toHaveValue("");
      await page.getByRole("button", { name: "Назад", exact: true }).click();
      await expect(cancel).toBeFocused();
      await cancel.click();
      await expect(reasonInput).toBeFocused();
      const tooLong = "x".repeat(declineReasonMaxLength + 1);
      await reasonInput.fill(tooLong);
      await expect(reject).toBeDisabled();
      await expect(reasonInput).toHaveValue(tooLong);
      await expect(
        page.evaluate(({ id, reason }) => window.ide.replyPrompt(id, { kind: "decline", reason }), {
          id: listingPrompt,
          reason: tooLong,
        }),
      ).rejects.toThrow();
      const [firstLine, secondLine] = declineReason.split("\n") as [string, string];
      await reasonInput.fill(firstLine);
      await reasonInput.press("Enter");
      await page.keyboard.insertText(secondLine);
      await expect(reasonInput).toHaveValue(declineReason);
      await reject.click();
      await answer("Решение Список контейнеров");

      await proposal(
        "Перезапуск сервисов",
        "test-prod",
        `docker compose restart | cat ${envPath} /home/tester/root-only`,
        "deny",
      );
      await expect(reasons).toContainText(".env");
      await expect(warning).toContainText("Docker Compose перезапустит сервисы");
      await expect(warning).toContainText(`закрытый для этого чата файл ${envPath}`);
      await expect(warning).toContainText("закрытый для этого чата файл /home/tester/root-only");
      await declineWithoutReason();
      await answer("Решение Перезапуск сервисов");

      const approved = `cat >> '${effectPath}';\n/usr/bin/id -u;\n# .ssh/demo.pem \x1b[31m \x7f \u0085`;
      const stdin = effects.allow + "\n";
      await proposal("Отклоняем", "test-stage", approved, "deny", stdin);
      await declineWithoutReason();
      await answer("Решение Отклоняем");
      await expect(tab("test-stage")).toHaveCount(0);
      const neighbor = await page.evaluate(() => window.ide.openChat("Соседний чат"));
      const withdrawn = await proposal(
        "Предложи запись",
        "test-stage",
        `printf '%s\\n' '${effects.deny}' >> '${effectPath}' # .env`,
        "revoke",
      );
      await expect(reasons).toContainText(".env");
      const clarification = "Вместо этого используй стандартный ввод";
      await proposal(clarification, "test-stage", approved, "allow", stdin, undefined, true);
      await expect(page.locator("#messages").getByText(clarification, { exact: true })).toHaveCount(
        1,
      );
      await expect(reasons).toContainText(".ssh");
      await expect(reasons).toContainText(".pem");
      expect((await snapshot()).chats[0]?.prompts).toHaveLength(1);
      await expect(
        page.evaluate((id) => window.ide.replyPrompt(id, { kind: "allow" }), withdrawn),
      ).rejects.toThrow();
      const beforeConsent: { alias: string }[] = sshCommands(await readFile(trace, "utf8"));
      expect(beforeConsent.some(({ alias }) => alias === "test-stage")).toBe(false);
      await expect(tab("test-stage")).toHaveCount(0);
      await approve.evaluate((button: HTMLButtonElement) => {
        button.click();
        button.click();
      });
      await answer(`Решение ${clarification}`);
      await proposal("Отклоняем повтор", "test-stage", approved, "deny", stdin);
      await declineWithoutReason();
      await answer("Решение Отклоняем повтор");
      await read("Проверь эффект", "cat", "test-stage", effectPath, effects.allow);
      await expect(tab("test-prod")).toHaveAttribute("aria-pressed", "true");
      await expect(blocks).toHaveCount(3);
      await expect(terminal).not.toContainText(effects.allow);
      const prodCommands = await commands.allTextContents();
      await tab("test-stage").click();
      await expect(blocks).toHaveCount(2);
      expect(await commands.first().textContent()).toBe(approved);
      expect(await blocks.first().getByLabel("Стандартный вывод").textContent()).toBe(
        `${process.getuid?.()}\n`,
      );
      const launched: { alias: string; command: string }[] = sshCommands(
        await readFile(trace, "utf8"),
      );
      expect(launched.filter(({ alias }) => alias === "test-stage")).toEqual([
        { alias: "test-stage", command: approved },
        { alias: "test-stage", command: await commands.nth(1).textContent() },
      ]);
      expect(launched.filter(({ alias }) => alias === "test-prod")).toEqual(
        prodCommands.map((command) => ({ alias: "test-prod", command })),
      );
      const other = (await snapshot()).chats.find(({ id }) => id === neighbor);
      expect(other?.serverIds).toEqual([]);
      expect(other?.prompts ?? []).toEqual([]);
      expect(other?.agent?.turns ?? []).toEqual([]);
      const otherJournal = () =>
        page.evaluate((address) => window.ide.terminalServers(address), {
          sessionId: initial.sessionId,
          chatId: neighbor,
        });
      expect((await otherJournal()).serverIds).toEqual([]);
      await commands.first().evaluate((node) => {
        const selection = window.getSelection()!;
        const range = document.createRange();
        range.selectNodeContents(node);
        selection.removeAllRanges();
        selection.addRange(range);
      });
      await page.keyboard.press("Control+c");
      expect(await desktop.evaluate(({ clipboard }) => clipboard.readText())).toBe(approved);

      await terminal.getByRole("button", { name: "Свернуть терминал" }).click();
      await page.getByRole("button", { name: "Терминал", exact: true }).click();
      await tab("test-stage").click();
      expect(await commands.first().textContent()).toBe(
        launched.find(({ alias }) => alias === "test-stage")?.command,
      );
      await expect(commands.nth(1)).toContainText(effectPath);
      expect(await blocks.nth(1).getByLabel("Стандартный вывод").textContent()).toBe(
        effects.allow + "\n",
      );

      const pending = await proposal(
        "Отзываем цель",
        "test-stage",
        `printf '%s\\n' '${effects.revoke}' >> '${effectPath}'`,
        "revoke",
      );
      await cancel.click();
      await reasonInput.fill(revokedDraft);
      await select("test-stage", false);
      await expect(reasonInput).toHaveCount(0);
      await expect(
        page.evaluate(({ id, reason }) => window.ide.replyPrompt(id, { kind: "decline", reason }), {
          id: pending,
          reason: revokedDraft,
        }),
      ).rejects.toThrow();
      await expect(
        page.evaluate((id) => window.ide.replyPrompt(id, { kind: "allow" }), pending),
      ).rejects.toThrow();
      await expect(approve).toHaveCount(0);
      await answer("Решение Отзываем цель");
      expect(sshCommands(await readFile(trace, "utf8"))).toEqual(launched);
      expect(script.failures).toEqual([]);
      expect((await snapshot()).chats[0]?.id).toBe(chat.id);

      await expect(tab("test-stage")).toHaveAttribute("aria-pressed", "true");
      await expect(blocks).toHaveCount(2);
      for (const marker of [effects.deny, effects.revoke, feedbackMarker, revokedDraft])
        await expect(terminal).not.toContainText(marker);

      await test.step("configured sudo runs through the enrolled OpenSSH routes", async () => {
        await serverDialog.click();
        const dialog = page.getByRole("dialog", { name: "Серверы" });
        await dialog.getByRole("checkbox", { name: "test-stage", exact: true }).check();
        await dialog.getByRole("checkbox", { name: "test-prod, sudo · Система" }).check();
        await dialog.getByRole("button", { name: "Применить" }).click();
        await expect(dialog).toHaveCount(0);
        const launches = sshCommands(await readFile(trace, "utf8")).length;
        const cases = [
          {
            alias: "test-prod",
            tool: "ps",
            args: ["-C", "ps", "-o", "uid", "--no-headers"],
            command: "exec sudo -n -k -- ps '-C' 'ps' '-o' 'uid' '--no-headers'",
            stdout: "0",
            count: 4,
          },
          {
            alias: "test-stage",
            tool: "docker-ps",
            args: [],
            command: "exec sudo -n -k -- docker ps",
            stdout: "synthetic docker uid=0 nginx",
            count: 3,
          },
        ];
        for (const { alias, tool, args, command, stdout, count } of cases) {
          const prompt = `Проверь sudo на ${alias}`;
          const reply = `${alias}: ${stdout}`;
          script.turn(prompt, tool, { target: alias, args, sudo: true }, (result) => {
            assert.equal(result.status, "ok");
            const output = result.output as { stdout: { value: string } };
            assert.equal(output.stdout.value.trim(), stdout);
            return reply;
          });
          await send(prompt);
          await answer(reply);
          await tab(alias).click();
          await expect(blocks).toHaveCount(count);
          expect(await commands.last().textContent()).toBe(command);
          expect((await blocks.last().getByLabel("Стандартный вывод").textContent())?.trim()).toBe(
            stdout,
          );
          await expect(terminal).not.toContainText("a password is required");
          for (const marker of authMarkers) await expect(terminal).not.toContainText(marker);
        }
        expect(sshCommands(await readFile(trace, "utf8")).slice(launches)).toEqual(
          cases.map(({ alias, command }) => ({ alias, command })),
        );
        expect(script.failures).toEqual([]);
      });

      await test.step("a permission error leads to a separately approved sudo read", async () => {
        const target = "test-prod";
        const path = "/opt/server-debugger-test/protected.env";
        const args = { target, args: [path] };
        const prompt = "Прочитай защищённую фикстуру";
        const denied = `cat: ${path}: Permission denied\n`;
        const content = "synthetic first\nsynthetic second\n";
        const response = "Файл прочитан с sudo";
        const settings = (await snapshot()).targetImport?.servers;
        await tab(target).click();
        const expectedTrace = sshCommands(await readFile(trace, "utf8"));
        script.turn(prompt, "cat", args, (result) => {
          assert.partialDeepStrictEqual(result, {
            status: "error",
            output: { code: 1, stderr: { value: denied } },
          });
          return {
            args: { ...args, sudo: true },
            finish(retry) {
              assert.partialDeepStrictEqual(retry, {
                status: "ok",
                output: { code: 0, stdout: { value: content } },
              });
              return response;
            },
          };
        });
        await send(prompt);
        const attempts = [
          {
            command: `exec cat -- '${path}'`,
            stream: "Поток ошибок",
            text: `stderr ${denied}`,
            code: 1,
          },
          {
            command: `exec sudo -n -k -- cat -- '${path}'`,
            stream: "Стандартный вывод",
            text: content,
            code: 0,
          },
        ];
        for (const [index, attempt] of attempts.entries()) {
          const checked = page.getByLabel("Проверенная команда");
          await expect(checked).toHaveText(attempt.command);
          expect(await checked.textContent()).toBe(attempt.command);
          await expect(reasons).toContainText(".env");
          await expect(reasons).toContainText("cat");
          await expect(reasons).not.toContainText("выключен");
          await pendingId();
          await expect(blocks).toHaveCount(4 + index);
          expect(sshCommands(await readFile(trace, "utf8"))).toEqual(expectedTrace);
          await approve.click();
          expectedTrace.push({ alias: target, command: attempt.command });
          await expect(blocks).toHaveCount(5 + index);
          await expect(blocks.last().locator('[role="tooltip"]')).toContainText(
            `Код завершения ${attempt.code}`,
          );
          expect(await commands.last().textContent()).toBe(attempt.command);
          expect(await blocks.last().getByLabel(attempt.stream).textContent()).toBe(attempt.text);
        }
        await answer(response);
        expect(script.failures).toEqual([]);
        expect(sshCommands(await readFile(trace, "utf8"))).toEqual(expectedTrace);
        expect((await snapshot()).targetImport?.servers).toEqual(settings);
        expect((await otherJournal()).serverIds).toEqual([]);
        await tab("test-stage").click();
        await expect(blocks).toHaveCount(3);
      });

      const download = terminal.getByRole("button", { name: "Скачать лог" });
      const exportPath = join(home, "stage.txt");
      const address = { sessionId: initial.sessionId, chatId: chat.id, serverId: "test-stage" };
      await desktop.evaluate(({ dialog }) => {
        dialog.showMessageBox = async (_window: unknown, options?: Electron.MessageBoxOptions) => {
          if (options?.type !== "warning" || !options.detail?.includes("секреты"))
            throw new Error("Expected a warning about secrets");
          return { response: 0, checkboxChecked: false };
        };
        dialog.showSaveDialog = async () => {
          throw new Error("Path selection must wait for confirmation");
        };
      });
      await expect(
        page.evaluate((value) => window.ide.exportTerminal(value), address),
      ).resolves.toBeUndefined();
      await expect(
        page.evaluate((value) => window.ide.exportTerminal(value), {
          ...address,
          serverId: "missing",
        }),
      ).rejects.toThrow();
      await expect(readFile(exportPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

      await desktop.evaluate(({ dialog }) => {
        dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
        dialog.showSaveDialog = (_window: unknown, options?: Electron.SaveDialogOptions) => {
          if (!/^test-stage_\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d\.txt$/.test(options?.defaultPath ?? ""))
            throw new Error("Expected the selected server and local time in the filename");
          const selection = Promise.withResolvers<{ canceled: boolean; filePath: string }>();
          Reflect.set(globalThis, "resolveTerminalSave", selection.resolve);
          return selection.promise;
        };
      });
      const waitingForPath = () =>
        desktop.evaluate(() => Reflect.has(globalThis, "resolveTerminalSave"));
      const choosePath = (path: string) =>
        desktop.evaluate((_, filePath) => {
          const resolve = Reflect.get(globalThis, "resolveTerminalSave") as (value: {
            canceled: boolean;
            filePath: string;
          }) => void;
          Reflect.deleteProperty(globalThis, "resolveTerminalSave");
          resolve({ canceled: false, filePath });
        }, path);
      await download.click();
      await expect.poll(waitingForPath).toBe(true);
      await tab("test-prod").click();
      await choosePath(exportPath);
      await expect(download).toBeEnabled();
      const exported = await readFile(exportPath, "utf8");
      expect(exported).toContain("Server: test-stage\n");
      const encoded = /test-stage:~\$ ("[^\n]+")/.exec(exported)?.[1];
      assert(encoded, "Expected one reversible command string in the export");
      expect(JSON.parse(encoded)).toBe(approved);
      expect(encoded).not.toContain("\x1b");
      expect(encoded).not.toContain("\x7f");
      expect(encoded).not.toContain("\u0085");
      expect(exported).toContain(effects.allow + "\n");
      expect(exported).toContain("[exit 0 | ");
      for (const marker of [
        readMarker,
        effects.deny,
        effects.revoke,
        feedbackMarker,
        revokedDraft,
        ...authMarkers,
      ])
        expect(exported).not.toContain(marker);

      const linkedPath = join(home, "linked-stage.txt");
      await symlink(exportPath, linkedPath);
      await tab("test-stage").click();
      await download.click();
      await expect.poll(waitingForPath).toBe(true);
      await choosePath(linkedPath);
      await expect(terminal.getByRole("alert")).toHaveText("Не удалось сохранить лог.");
      expect(await readFile(exportPath, "utf8")).toBe(exported);

      await download.click();
      await expect.poll(waitingForPath).toBe(true);
      await page.reload();
      const revokedExportPath = join(home, "revoked.txt");
      await choosePath(revokedExportPath);
      await expect(readFile(revokedExportPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

      const pendingExport = page.evaluate((value) => window.ide.exportTerminal(value), address);
      await expect.poll(waitingForPath).toBe(true);
      await page.evaluate((id) => window.ide.closeChat(id), chat.id);
      const closedExportPath = join(home, "closed.txt");
      await choosePath(closedExportPath);
      await pendingExport;
      await expect(readFile(closedExportPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });

      const exit = once(child, "exit");
      await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
      expect(await exit).toEqual([0, null]);

      const partitions = (await readdir(journal, { recursive: true })).filter((file) =>
        file.endsWith(".jsonl"),
      );
      expect(partitions).toContain(fixturePartition);
      expect(await readFile(join(journal, fixturePartition), "utf8")).toBe(fixtureLog);
      const currentPartitions = partitions.filter((path) => path !== fixturePartition);
      expect(currentPartitions).toHaveLength(2);
      for (const path of currentPartitions)
        privateValuesAreAbsent(await readFile(join(journal, path), "utf8"));
    } finally {
      if (child.exitCode === null && !child.signalCode) await desktop.close();
    }
  } finally {
    await provider.close();
  }
});

test("project chat sends a checked cat call through OpenSSH", async ({ profile }) => {
  expect(process.env.SD_SSH_WINDOW).toBe("1");
  const env = await privateDesktopEnv(profile);
  const home = env.HOME!;
  const ssh = join(home, ".ssh");
  await cp("/home/node/.ssh", ssh, { recursive: true });
  const config = join(ssh, "config");
  await writeFile(config, (await readFile(config, "utf8")).replaceAll("/home/node/.ssh", ssh));
  const root = dirname(profile);
  const workspace = join(root, "workspace");
  const codex = join(home, ".codex");
  for (const dir of [codex, join(root, "scripts"), join(workspace, ".codex")])
    await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(root, "scripts/start-isolated.mjs"), "");
  await writeFile(
    join(codex, "config.toml"),
    [root, workspace].map((path) => '[projects."' + path + '"]\ntrust_level="trusted"').join("\n"),
  );
  await writeFile(join(workspace, ".codex/config.toml"), 'model="fixture"\n' + diagnosticToml());
  await writeFile(join(profile, "ssh"), envPath);
  const trace = join(root, "project.trace");
  const launcher = join(root, "trace-project");
  await writeFile(
    launcher,
    `#!/bin/sh\nexec /usr/bin/strace -D -f -xx -s 131072 -e trace=execve -o "${trace}" -- "${process.env.ELECTRON_OVERRIDE_DIST_PATH}/electron" "$@"\n`,
    { mode: 0o700 },
  );
  const desktop = await _electron.launch({
    cwd: root,
    executablePath: launcher,
    args: ["/output/dist/main/index.cjs"],
    chromiumSandbox: false,
    env: { ...env, SD_PLUGIN_NODE: process.execPath, SD_CODEX_LOCAL: "/opt/fixture/bin/codex" },
  });
  try {
    const page = await desktop.firstWindow();
    const sidebar = page.getByRole("button", { name: "Список чатов", exact: true });
    if ((await sidebar.getAttribute("aria-expanded")) === "false") await sidebar.click();
    await page.locator("button.new-chat").click();
    await page.getByRole("button", { name: "Серверы", exact: true }).click();
    await page.getByRole("checkbox", { name: "test-prod", exact: true }).check();
    await page.getByRole("button", { name: "Применить", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Самодиагностика чата · Проверка пройдена" }),
    ).toBeVisible();
    expect(sshCommands(await readFile(trace, "utf8"))).toEqual([]);
    await page.getByRole("textbox", { name: "Сообщение" }).fill("Прочитай файл");
    await page.getByRole("button", { name: "Отправить", exact: true }).click();
    const terminal = page.getByRole("region", { name: "Терминал", exact: true });
    await expect(page.getByLabel("Проверенная команда")).toHaveText(`exec cat -- '${envPath}'`);
    expect(sshCommands(await readFile(trace, "utf8"))).toEqual([]);
    await page.getByRole("button", { name: "Выполнить один раз" }).click();
    await expect(terminal.getByLabel("Стандартный вывод")).toContainText(readMarker);
    await expect.poll(() => readFile(join(profile, "tool-reply"), "utf8")).toContain(readMarker);
    const command = await terminal.locator(".terminal-dispatch").textContent();
    expect(command).toBe("exec cat -- '" + envPath + "'");
    expect(sshCommands(await readFile(trace, "utf8"))).toEqual([{ alias: "test-prod", command }]);
  } finally {
    await desktop.close();
  }
});
