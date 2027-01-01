import { execFile } from "node:child_process";
import { readFile, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect } from "@playwright/test";
import type {} from "../../src/renderer/platform/ide";
import { prod, stage } from "../fixtures/session";
import { disposeDesktop, launchDesktop, privateDesktopEnv, test } from "./desktop-fixture";

test("creates and switches models by chat, then restores the selection on reload", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  async function resizeWindow(width: number, height: number) {
    await desktop.evaluate(
      ({ BrowserWindow }, { width, height }) => {
        BrowserWindow.getAllWindows()[0]?.setContentSize(width, height);
      },
      { width, height },
    );
    await expect
      .poll(() => page.evaluate(() => [innerWidth, innerHeight]))
      .toEqual([width, height]);
  }
  await resizeWindow(1200, 900);
  const newChat = page.locator("button.new-chat");
  const sidebar = page.getByRole("button", { name: "Список чатов", exact: true });
  async function openNewChat() {
    if ((await sidebar.getAttribute("aria-expanded")) === "false") await sidebar.click();
    await newChat.click();
  }
  const snapshot = () => page.evaluate(() => window.ide.snapshot());
  await desktop.evaluate(() => desktopTest.holdModelRetry());
  await openNewChat();
  await expect(page.locator("#sidebar").getByRole("alert")).toContainText(
    "Каталог моделей недоступен или пуст.",
  );
  expect((await snapshot()).chats).toEqual([]);
  await desktop.evaluate(() => desktopTest.releaseModelRetry());
  await openNewChat();
  const fixture = page.getByRole("button", { name: "Модель чата: Fixture, medium", exact: true });
  await expect(fixture).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Новый чат" })).toHaveCount(0);
  const [chat] = (await snapshot()).chats;
  if (!chat) throw new Error("Missing first chat");
  expect(chat.serverIds).toEqual([]);
  await page.evaluate(({ id, server }) => window.ide.setServers(id, [server]), {
    id: chat.id,
    server: stage.id,
  });
  const draft = page.getByRole("textbox", { name: "Сообщение" });
  const terminalToggle = page.getByRole("button", { name: "Терминал", exact: true });
  const terminal = page.getByRole("region", { name: "Терминал", exact: true });
  async function focusedDraftLayout() {
    await draft.focus();
    const layout = await draft.evaluate((field) => {
      const rect = field.getBoundingClientRect();
      const actions = document.querySelector(".compose-actions")!;
      const outline = getComputedStyle(field);
      const outlineWidth = parseFloat(outline.outlineWidth);
      const outlineBottom = rect.bottom + outlineWidth + parseFloat(outline.outlineOffset);
      return {
        focusVisible:
          field.matches(":focus-visible") && outline.outlineStyle === "solid" && outlineWidth > 0,
        gap: actions.getBoundingClientRect().top - rect.bottom,
        clearance:
          Math.min(
            actions.querySelector(".model-trigger")!.getBoundingClientRect().top,
            actions.querySelector(".send")!.getBoundingClientRect().top,
          ) - outlineBottom,
        height: rect.height,
        width: rect.width,
        scrolling: field.scrollHeight > field.clientHeight,
      };
    });
    expect(layout.focusVisible).toBe(true);
    expect(layout.clearance).toBeGreaterThan(0);
    expect(layout.gap).toBe(10);
    return layout;
  }
  await expect(terminal).toBeVisible();
  expect(await focusedDraftLayout()).toMatchObject({ height: 42, scrolling: false });
  await draft.fill("Черновик первого чата");
  await draft.press("Shift+Enter");
  await expect(draft).toHaveValue("Черновик первого чата\n");
  const message = "Черновик первого чата\nВторая строка\nТретья строка";
  await draft.fill(message);
  const multiline = await focusedDraftLayout();
  expect(multiline.height).toBeGreaterThan(42);
  expect(multiline.height).toBeLessThan(110);
  expect(multiline.scrolling).toBe(false);
  await desktop.evaluate(() => desktopTest.holdModelRetry());
  await fixture.press("Enter");
  const retry = page.getByRole("button", { name: "Повторить загрузку" });
  await expect(retry).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(retry).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(fixture).toBeFocused();
  await expect(page.getByText("Загружается список моделей…")).toBeVisible();
  await desktop.evaluate(() => desktopTest.releaseModelRetry());

  const models = page.getByRole("combobox", { name: "Модель", exact: true });
  const effort = page.getByRole("slider", { name: "Усилие", exact: true });
  await expect(models).toHaveValue("fixture");
  await page.keyboard.press("Tab");
  await expect(models).toBeFocused();
  await models.press("End");
  await expect(models).toHaveValue("astra");
  await expect(effort).toHaveAttribute("aria-valuetext", "xhigh");
  await page.keyboard.press("Tab");
  await expect(effort).toBeFocused();
  await effort.press("ArrowLeft");
  const astra = page.getByRole("button", { name: "Модель чата: Astra, high", exact: true });
  await expect(astra).toBeVisible();
  await expect(effort).toHaveAttribute("aria-valuetext", "high");
  await effort.press("Escape");
  await expect(astra).toBeFocused();
  await expect(effort).toHaveCount(0);
  await expect(draft).toHaveValue(message);
  await expect
    .poll(async () => (await snapshot()).chats[0])
    .toMatchObject({
      serverIds: [stage.id],
      model: { id: "astra", effort: "high" },
    });

  await draft.fill(message.repeat(8));
  const tall = await focusedDraftLayout();
  expect(tall).toMatchObject({ height: 110, scrolling: true });
  await page.getByRole("separator", { name: "Ширина терминала" }).press("End");
  expect((await focusedDraftLayout()).width).toBeLessThan(tall.width);
  await terminalToggle.click();
  await expect(terminal).toBeHidden();
  expect((await focusedDraftLayout()).width).toBeGreaterThan(tall.width);
  await resizeWindow(800, 550);
  await terminalToggle.click();
  await expect(terminal).toBeFocused();
  expect(await focusedDraftLayout()).toMatchObject({ height: 110, scrolling: true });
  await draft.fill("");
  expect(await focusedDraftLayout()).toMatchObject({ height: 36, scrolling: false });
  await draft.fill(message);
  await resizeWindow(1200, 900);
  await expect(newChat).toBeVisible();

  await openNewChat();
  await expect(fixture).toBeVisible();
  if ((await sidebar.getAttribute("aria-expanded")) === "false") await sidebar.click();
  const original = page.locator(`#chats [data-chat-id="${chat.id}"] .sidebar-item`);
  await original.click();
  await expect(astra).toBeVisible();
  await expect(draft).toHaveValue(message);
  await page.reload();
  await original.click();
  await expect(astra).toBeVisible();
  expect((await snapshot()).chats.map(({ model }) => [model?.id, model?.effort])).toEqual([
    ["astra", "high"],
    ["fixture", "medium"],
  ]);
  await draft.fill(message);
  await expect(page.getByRole("button", { name: "Отправить", exact: true })).toBeEnabled();
  await draft.press("Enter");
  await expect(page.locator(".chat-message.user")).toHaveText(message);
  await expect(draft).toHaveValue("");
});

test("formats all three chat examples and keeps wide blocks accessible in the desktop window", async ({
  desktop,
}, testInfo) => {
  const page = await desktop.firstWindow();
  await desktop.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1520, 1100);
  });
  const script = "#!/bin/sh\ndate +%H:%M:%S";
  const processes = [
    " PID  PPID  USER    STAT  %CPU  %MEM   ELAPSED  COMMAND",
    "   1     0  tester  Ss     0.0   0.0  04:42:03  docker-init",
    "   7     1  tester  S      0.0   0.0  04:42:03  sleep",
    "  14     1  tester  Ss     0.0   0.0  04:42:02  sshd",
    "  60    14  tester  Ss     0.0   0.0     00:00  sshd",
    "  62    60  tester  S      0.0   0.0     00:00  sshd",
    "  63    62  tester  Rs     0.0   0.0     00:00  ps",
  ].join("\n");
  const replies = [
    "Первый файл в списке — `/home/tester/hello.sh`. Команда `cat /home/tester/hello.sh | head -n 10` вывела обе строки файла:\n\n```sh\n" +
      script +
      "\n```",
    "Снимок процессов на `sd-local`, отсортированный по PID:\n\n```text\n" + processes + "\n```",
    [
      "Сравнение процессов `sd-local` по последнему снимку:\n",
      "| Процесс | PID | Время работы | Состояние | Роль |",
      "| --- | ---: | ---: | --- | --- |",
      "| `docker-init` | 1 | 4:42:03 | Ожидает | Главный процесс контейнера |",
      "| `sleep` | 7 | 4:42:03 | Ожидает | Пауза по таймеру |",
      "| `sshd` | 14 | 4:42:02 | Ожидает | Основной процесс SSH-сервера |",
      "| `sshd` | 60, 62 | 0:00 | Ожидают | Дочерние процессы SSH-сеанса |",
      "| `ps` | 63 | 0:00 | Выполняется | Собирает этот снимок процессов |",
    ].join("\n"),
  ];
  const chatId = await page.evaluate(async (server) => {
    const id = await window.ide.openChat("Диагностика sd-local");
    await window.ide.setServers(id, [server]);
    return id;
  }, stage.id);
  await desktop.evaluate((_, { chatId, replies }) => desktopTest.replyOnce(chatId, replies), {
    chatId,
    replies,
  });
  const draft = page.getByRole("textbox", { name: "Сообщение" });
  await draft.fill("Покажи файл, снимок процессов и таблицу сравнения.");
  await draft.press("Enter");

  const thread = page.locator("#thread");
  const assistant = thread.locator(".assistant");
  await expect(assistant).toHaveCount(3);
  await expect(assistant.first().locator("p code")).toHaveText([
    "/home/tester/hello.sh",
    "cat /home/tester/hello.sh | head -n 10",
  ]);
  const code = thread.locator("pre");
  expect(await code.allTextContents()).toEqual([script, processes]);
  await expect(code.first().locator(".hljs-meta")).toHaveText("#!/bin/sh");
  await expect(code.nth(1).locator("span")).toHaveCount(0);
  const table = thread.getByRole("table");
  await expect(table.getByRole("columnheader")).toHaveCount(5);
  await expect(table.locator("tbody tr")).toHaveCount(5);
  await expect(table.locator("tbody td code")).toHaveCount(5);
  await expect(table.getByRole("columnheader", { name: "PID" })).toHaveCSS("text-align", "right");
  await expect(table.getByRole("columnheader", { name: "Время работы" })).toHaveCSS(
    "text-align",
    "right",
  );
  await expect(assistant.first()).toBeInViewport();
  await expect(table.getByText("Собирает этот снимок процессов")).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath("chat-formatting.png") });

  await desktop.evaluate(({ clipboard }) => clipboard.clear());
  const copy = assistant.first().getByRole("button", { name: "Копировать" });
  await copy.press("Enter");
  await expect(assistant.first().getByRole("status")).toHaveText("Скопировано");
  expect(await desktop.evaluate(({ clipboard }) => clipboard.readText())).toBe(script);

  await desktop.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1200, 900);
  });
  await expect.poll(() => page.evaluate(() => innerWidth)).toBe(1200);
  await page.getByRole("separator", { name: "Ширина терминала" }).press("End");
  const scrollRegion = thread.getByRole("region", { name: "Таблица ответа" });
  await expect
    .poll(() => scrollRegion.evaluate((el) => el.scrollWidth - el.clientWidth))
    .toBeGreaterThan(0);
  await expect
    .poll(() => code.nth(1).evaluate((el) => el.scrollWidth - el.clientWidth))
    .toBeGreaterThan(0);
  await scrollRegion.focus();
  await expect(scrollRegion).toBeFocused();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => scrollRegion.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
  await scrollRegion.evaluate((el) => {
    el.scrollLeft = el.scrollWidth;
  });
  await expect(table.getByText("Собирает этот снимок процессов")).toBeInViewport();

  expect(await thread.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
  await expect(draft).toBeInViewport();
  await draft.fill("Следующий вопрос");
  await expect(draft).toHaveValue("Следующий вопрос");
});

test("preserves access requests in one document and revokes them on reload", async ({
  desktop,
  profile,
}) => {
  const page = await desktop.firstWindow();
  const bridge = await page.evaluate(() => {
    const ide = window.ide;
    return {
      methods: Object.keys(ide).sort(),
      require: typeof Reflect.get(window, "require"),
    };
  });
  await expect(page.getByRole("button", { name: "Плагины", exact: true })).toHaveCount(0);
  expect(bridge).toEqual({
    methods: [
      "applyServers",
      "cancelModels",
      "checkChat",
      "closeChat",
      "decideClose",
      "decideContainer",
      "decideTemplate",
      "exportTerminal",
      "interrupt",
      "listChats",
      "listModels",
      "onChange",
      "onTerminalChange",
      "openChat",
      "queueCommand",
      "readTerminal",
      "renameChat",
      "replyFields",
      "replyPrompt",
      "resume",
      "sendMessage",
      "setModel",
      "setServers",
      "snapshot",
      "terminalServers",
    ],
    require: "undefined",
  });
  expect(
    await page.evaluate(async () => {
      const invoke = Reflect.get(window.ide, "invoke") as (channel: string) => Promise<unknown>;
      try {
        await invoke("session:unknown:v1");
        return false;
      } catch (error) {
        return error instanceof TypeError;
      }
    }),
  ).toBe(true);

  const file = join(profile, "outside-renderer.txt");
  await writeFile(file, "test-only file");
  await expect(
    page.evaluate(async (url) => (await fetch(url)).text(), pathToFileURL(file).href),
  ).rejects.toThrow(/Failed to fetch/);
  const id = await page.evaluate(() => window.ide.openChat("Diagnostics"));
  const chat = {
    id,
    title: "Diagnostics",
    model: {
      id: "fixture",
      displayName: "Fixture",
      isDefault: false,
      levels: ["low", "medium", "high"],
      recommended: "low",
      effort: "medium",
    },
    serverIds: [],
    containerRequests: [],
  };
  expect((await page.evaluate(() => window.ide.snapshot())).chats).toEqual([chat]);

  await page.evaluate(({ id, serverId }) => window.ide.setServers(id, [serverId]), {
    id,
    serverId: stage.id,
  });
  const assigned = { ...chat, serverIds: [stage.id] };
  const before = await page.evaluate(() => window.ide.snapshot());
  expect(before.chats).toEqual([assigned]);
  await page.evaluate(
    async ({ id, ids }) => {
      await window.ide.setServers(id, ids).catch(() => {});
    },
    { id, ids: [prod.id, "outside-registry"] },
  );
  expect(await page.evaluate(() => window.ide.snapshot())).toEqual(before);

  const containerId = "nginx-instance-1";
  const [decision] = await Promise.all([
    desktop.evaluate(
      (_, { id, serverId, containerId }) => desktopTest.requestContainer(id, serverId, containerId),
      { id, serverId: stage.id, containerId },
    ),
    (async () => {
      const snapshot = () => page.evaluate(() => window.ide.snapshot());
      await expect.poll(async () => (await snapshot()).chats[0]?.containerRequests).toHaveLength(1);
      await expect(page.locator(".chat-dot")).toHaveCSS("background-color", "rgb(221, 138, 30)");
      const pending = await snapshot();
      const request = pending.chats[0]?.containerRequests[0];
      if (!request) throw new Error("Missing container request");
      expect(pending.chats).toEqual([
        {
          ...assigned,
          containerRequests: [{ requestId: request.requestId, serverId: stage.id, containerId }],
        },
      ]);

      await page.evaluate(() => {
        location.hash = "another-view";
      });
      await expect(page).toHaveURL("app://ide/index.html#another-view");
      expect(await snapshot()).toEqual(pending);
      await page.reload();
      expect((await snapshot()).chats).toEqual([assigned]);
      await expect(
        page.evaluate(
          (requestId) => window.ide.decideContainer(requestId, true),
          request.requestId,
        ),
      ).rejects.toThrow("Unable to handle the session command");
    })(),
  ]);
  expect(decision).toBe(false);
  const [next] = await Promise.all([
    desktop.evaluate(
      (_, { id, serverId, containerId }) => desktopTest.requestContainer(id, serverId, containerId),
      { id, serverId: stage.id, containerId },
    ),
    page.getByRole("button", { name: "Разрешить доступ", exact: true }).click(),
  ]);
  expect(next).toBe(true);
  expect((await page.evaluate(() => window.ide.snapshot())).chats).toEqual([assigned]);

  await page.evaluate((chatId) => window.ide.sendMessage(chatId, "first"), id);
  const requestId = (await page.evaluate(() => window.ide.snapshot())).chats[0]!.queue!.requestId;
  const enqueue = () =>
    page.evaluate(
      ({ id, requestId }) =>
        window.ide.queueCommand(id, { kind: "enqueue", requestId, text: "second" }),
      { id, requestId },
    );
  const receipt = await enqueue();
  expect(receipt).toEqual({ messageId: expect.any(String) });
  await page.reload();
  expect(await enqueue()).toEqual(receipt);
  const history = (await page.evaluate(() => window.ide.snapshot())).chats[0]!.agent!.turns;
  expect(history.map((turn) => turn.messages.map((message) => message.text))).toEqual([
    ["first"],
    ["second"],
  ]);

  await page.evaluate((chatId) => window.ide.closeChat(chatId), id);
  expect((await page.evaluate(() => window.ide.snapshot())).chats).toEqual([]);
});

test("imported SSH aliases survive a read error and lose selection when removed", async ({
  profile,
}) => {
  const ssh = join(dirname(profile), "home", ".ssh");
  await mkdir(ssh, { recursive: true });
  const config = join(ssh, "config");
  const included = join(ssh, "targets");
  const declarations =
    "Host Stage\n  HostName first.test\nHost Prod\n  HostName independent.test\n";
  await writeFile(config, "Include targets\n");
  await writeFile(included, declarations);
  const desktop = await launchDesktop(profile, "desktop-main", { SD_DESKTOP_TEST_IMPORT: "1" });
  try {
    const page = await desktop.firstWindow();
    const read = () => page.evaluate(() => window.ide.snapshot());
    const refresh = () => desktop.evaluate(() => desktopTest.refreshTargets());
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await expect.poll(async () => (await read()).targetImport?.status).toBe("ready");
    const id = await page.evaluate(() => window.ide.openChat("Imported"));
    const draft = page.getByRole("textbox", { name: "Сообщение" });
    await draft.fill("Синтетическая диагностика");
    await button("Серверы").click();
    const stage = page.getByRole("checkbox", { name: "Stage", exact: true });
    await expect(stage).not.toBeChecked();
    await stage.check();
    await button("Применить").click();
    await button("Отправить").click();
    await expect
      .poll(() => desktop.evaluate((_, chat) => desktopTest.diagnosticAliases(chat), id))
      .toEqual(["Stage"]);
    await expect(draft).toHaveValue("");
    await draft.fill("Сохранить черновик");

    const old = await read();
    await writeFile(included, declarations.replace("first.test", "second.test"));
    await refresh();
    const moved = await read();
    expect(moved.targetImport?.revision).toBeGreaterThan(old.targetImport?.revision ?? 0);
    expect(moved.chats[0]?.serverIds).toEqual(["stage"]);
    expect(moved.chats[0]?.agent?.availability).toBe("connected");

    const access = page.getByRole("region", { name: "Разрешить доступ к контейнеру?" });
    const pending = desktop.evaluate(
      (_, chat) => desktopTest.requestContainer(chat, "stage", "nginx"),
      id,
    );
    await expect(access).toBeVisible();
    const request = (await read()).chats[0]?.containerRequests[0]?.requestId ?? "";
    const agent = moved.chats[0]?.agent;
    expect(agent?.turns).toHaveLength(1);
    await writeFile(included, 'Host "broken\n');
    await refresh();
    await expect(access).toHaveCount(0);
    expect(await pending).toBe(false);
    await expect(button("Отправить")).toBeDisabled();
    expect((await read()).chats[0]?.agent).toEqual(agent);
    await expect(
      page.evaluate((id) => window.ide.decideContainer(id, true), request),
    ).rejects.toThrow();
    await writeFile(included, declarations);
    await refresh();
    expect((await read()).chats[0]).toMatchObject({ serverIds: ["stage"], agent });
    await expect(button("Отправить")).toBeEnabled();

    await button("Серверы").click();
    const prod = page.getByRole("checkbox", { name: "Prod", exact: true });
    await prod.check();
    await button("Применить").click();
    await expect(draft).toHaveValue("Сохранить черновик");
    await button("Отправить").click();
    await expect
      .poll(() => desktop.evaluate((_, chat) => desktopTest.diagnosticAliases(chat), id))
      .toEqual(["Stage", "Prod"]);
    await expect.poll(async () => (await read()).chats[0]?.agent?.turns.length).toBe(2);
    expect((await read()).chats[0]?.agent?.turns[0]).toEqual(agent?.turns[0]);
    await draft.fill("Сохранить черновик");

    await writeFile(included, 'Host "broken\n');
    await refresh();
    await expect(button("Отправить")).toBeDisabled();
    await button("Серверы").click();
    await expect(stage).toBeChecked();
    await expect(prod).toBeChecked();
    await stage.uncheck();
    await prod.uncheck();
    await button("Применить").click();
    await expect.poll(async () => (await read()).chats[0]?.serverIds).toEqual([]);
    await expect(page.getByText("Синтетическая диагностика", { exact: true })).toBeVisible();

    await writeFile(included, declarations);
    await refresh();
    await button("Серверы").click();
    await stage.check();
    await button("Применить").click();
    const beforeRemoval = await read();
    expect(beforeRemoval.chats[0]?.serverIds).toEqual(["stage"]);
    await rm(config);
    await refresh();
    const removed = await read();
    expect(removed.targetImport).toMatchObject({ status: "ready", servers: [] });
    expect(removed.chats[0]?.serverIds).toEqual([]);
    await button("Серверы").click();
    await expect(page.getByRole("checkbox")).toHaveCount(0);
    await writeFile(config, "Include targets\n");
    await refresh();
    await expect(
      page.getByText("Настройки изменились. Закройте окно и откройте «Серверы» заново."),
    ).toBeVisible();
    await expect(
      page.evaluate(({ chatId, revision }) => window.ide.setServers(chatId, ["stage"], revision), {
        chatId: id,
        revision: beforeRemoval.revision,
      }),
    ).rejects.toThrow();
    expect((await read()).chats[0]?.serverIds).toEqual([]);
    await expect(draft).toHaveValue("Сохранить черновик");
    await expect(
      page.evaluate((chat) => window.ide.sendMessage(chat, "Нет целей"), id),
    ).rejects.toThrow();
  } finally {
    await disposeDesktop(desktop);
  }
});

test("start:isolated sends a private cache location to Electron before startup", async ({
  profile,
}) => {
  const root = dirname(profile);
  const electronDir = join(root, "electron");
  const output = join(root, "out");
  await mkdir(electronDir);
  await mkdir(output);
  await writeFile(
    join(electronDir, "electron"),
    '#!/bin/sh\nprintf "ELECTRON_CACHE=%s\\nELECTRON_MESA=%s\\nELECTRON_ENTRY=%s\\n" "$XDG_CACHE_HOME" "$MESA_SHADER_CACHE_DIR" "$1"\n',
    { mode: 0o700 },
  );
  const env = await privateDesktopEnv(profile);
  const { stdout } = await promisify(execFile)("pnpm", ["start:isolated"], {
    env: {
      ...env,
      MESA_SHADER_CACHE_DIR: env.XDG_CACHE_HOME,
      ELECTRON_OVERRIDE_DIST_PATH: electronDir,
      SD_OUT: output,
    },
  });
  const cache = /^ELECTRON_CACHE=(.*)$/m.exec(stdout)?.[1];
  expect(stdout).toContain(`ELECTRON_ENTRY=${join(output, "dist/main/index.cjs")}`);
  if (!cache) throw new Error("Electron received no XDG_CACHE_HOME");
  expect(isAbsolute(cache)).toBe(true);
  expect(relative(profile, cache)).not.toMatch(/^(?:\.\.(?:\/|$)|\/)/);
  expect(stdout).toContain(`ELECTRON_MESA=${cache}\n`);
});

test("refuses start:isolated without a profile before launching Electron", async ({ profile }) => {
  const electronDir = join(profile, "electron");
  const home = join(dirname(profile), "home");
  await mkdir(electronDir);
  await writeFile(
    join(electronDir, "electron"),
    '#!/bin/sh\n: > "$HOME/electron-started"\nexit 97\n',
    {
      mode: 0o700,
    },
  );

  const env = {
    ...(await privateDesktopEnv(profile)),
    ELECTRON_OVERRIDE_DIST_PATH: electronDir,
  };
  Reflect.deleteProperty(env, "SD_PROFILE");
  await expect(promisify(execFile)("pnpm", ["start:isolated"], { env })).rejects.toMatchObject({
    code: expect.any(Number),
    stderr: expect.stringContaining("SD_PROFILE"),
  });
  expect(await readdir(home)).not.toContain("electron-started");
});

test("names, exports and closes chats by identity", async ({ desktop, profile }) => {
  const page = await desktop.firstWindow();
  await desktop.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.setContentSize(1220, 850),
  );
  const rows = page.locator("#chats .chat-row");
  const row = (id: string) => page.locator(`#chats [data-chat-id="${id}"]`);
  const draft = page.getByRole("textbox", { name: "Сообщение" });
  const thread = page.locator("#messages");
  const snapshot = () => page.evaluate(() => window.ide.snapshot());
  async function create() {
    const before = await rows.count();
    await page.locator(".new-chat").click();
    await expect(rows).toHaveCount(before + 1);
    const id = (await rows.first().getAttribute("data-chat-id"))!;
    await expect(thread).toHaveAttribute("data-chat-id", id);
    await page.evaluate((id) => window.ide.setServers(id, ["stage"]), id);
    return id;
  }
  async function rename(name: string) {
    const dialog = page.getByRole("dialog", { name: "Переименовать чат" });
    await dialog.getByRole("textbox").fill(name);
    await dialog.getByRole("button", { name: "Сохранить" }).click();
    await expect(dialog).toHaveCount(0);
  }
  async function close(id: string) {
    await row(id).hover();
    await row(id).getByRole("button", { name: "Закрыть чат" }).click();
  }
  const a = await create();
  await page.locator("#title").dblclick();
  await rename("Проверка");
  await page.evaluate((id) => window.ide.sendMessage(id, "другое название"), a);
  await expect(page.locator("#title")).toHaveText("Проверка");
  await draft.fill("черновик A");
  const b = await create();
  const prefix = "Тест " + "😀".repeat(45);
  await page.evaluate(({ b, prefix }) => window.ide.sendMessage(b, prefix + " секрет"), {
    b,
    prefix,
  });
  await expect(page.locator("#title")).toHaveText(prefix);
  await expect(row(b).locator(".clip")).toHaveText(prefix);
  const c = await create();
  await desktop.evaluate((_, b) => desktopTest.terminal(b, "stage"), b);
  const path = join(profile, "chat.txt");
  await desktop.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1, checkboxChecked: false });
    dialog.showSaveDialog = (_win: unknown, options?: Electron.SaveDialogOptions) => {
      if (!/^stage_\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d\.txt$/.test(options?.defaultPath ?? ""))
        throw new Error("Invalid filename");
      const save = Promise.withResolvers<{ canceled: boolean; filePath: string }>();
      Reflect.set(globalThis, "saveChat", save.resolve);
      return save.promise;
    };
  });
  const address = { chatId: b, serverId: "stage", sessionId: (await snapshot()).sessionId };
  const exporting = page.evaluate((address) => window.ide.exportTerminal(address), address);
  await expect.poll(() => desktop.evaluate(() => Reflect.has(globalThis, "saveChat"))).toBe(true);
  await row(b).locator(".sidebar-item").dblclick();
  await rename("Проверка");
  await desktop.evaluate((_, filePath) => {
    const save = Reflect.get(globalThis, "saveChat") as (value: {
      filePath: string;
      canceled: boolean;
    }) => void;
    save({ filePath, canceled: false });
  }, path);
  await exporting;
  expect(await readFile(path, "utf8")).toContain("\nChat: " + prefix + "\n");
  expect(
    await rows.evaluateAll((elements) => elements.map((el) => el.getAttribute("data-chat-id"))),
  ).toEqual([c, b, a]);
  await page.getByRole("button", { name: "Поиск" }).click();
  await page.getByRole("searchbox").fill("провер");
  const found = page.locator(".search-results button");
  await expect(found).toHaveText(["Проверка", "Проверка"]);
  await found.first().click();
  await expect(thread).toHaveAttribute("data-chat-id", b);
  await close(a);
  const confirm = page.getByRole("dialog", { name: "Закрыть чат «Проверка»?" });
  await expect(confirm).toContainText("черновики (1)");
  await confirm.getByText("Отмена").click();
  await expect(thread).toHaveAttribute("data-chat-id", b);
  await close(b);
  await expect(thread).toHaveAttribute("data-chat-id", a);
  await expect(draft).toHaveValue("черновик A");
  await close(a);
  await confirm.getByRole("button", { name: "Закрыть чат" }).click();
  await expect(thread).toHaveAttribute("data-chat-id", c);
  const d = await create();
  await close(c);
  await expect(row(c)).toHaveCount(0);
  await expect(thread).toHaveAttribute("data-chat-id", d);
  await close(d);
  await expect(rows).toHaveCount(0);
  await expect(page.locator(".new-chat")).toBeEnabled();
  expect((await snapshot()).chats).toEqual([]);
});

test("guards queues through cancel, reload and application quit", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  await desktop.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.setContentSize(1220, 850),
  );
  const snapshot = () => page.evaluate(() => window.ide.snapshot());
  const dialog = page.getByRole("dialog");
  const quit = () => desktop.evaluate(({ app }) => app.quit());
  const closeWindow = () =>
    desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  const start = async (name: string) => {
    const id = await page.evaluate((name) => window.ide.openChat(name), name);
    await desktop.evaluate((_, id) => desktopTest.holdTurn(id), id);
    await page.evaluate(async (id) => {
      await window.ide.setServers(id, ["stage"]);
      await window.ide.sendMessage(id, "start");
    }, id);
    return id;
  };
  const finish = (id: string) => desktop.evaluate((_, id) => desktopTest.finishTurn(id), id);
  const queue = async (id: string) =>
    (await snapshot()).chats.find((chat) => chat.id === id)!.queue!;
  const enqueue = async (id: string) => {
    const { requestId } = await queue(id);
    await page.evaluate(
      ({ id, requestId }) =>
        window.ide.queueCommand(id, { kind: "enqueue", requestId, text: "next" }),
      { id, requestId },
    );
    await expect.poll(async () => (await queue(id)).awaitingEnd).toBe(true);
  };
  const close = async (id: string) => {
    const row = page.locator(`#chats [data-chat-id="${id}"]`);
    await row.hover();
    await row.locator(".close-chat").click();
    await expect(dialog).toHaveCount(1);
  };
  const count = (id: string) => page.locator(`.chat-row[data-chat-id="${id}"] .chat-count`);
  const a = await start("А");
  await close(a);
  await expect(dialog).toContainText("агенты будут остановлены (1)");
  await dialog.getByText("Отмена").click();
  await enqueue(a);
  const b = await start("Б");
  await enqueue(b);
  await expect(count(b)).toHaveText("1");
  await expect(page.locator("#messages")).toHaveAttribute("data-chat-id", a);
  await close(a);
  expect((await queue(a)).closing).toBe(true);
  await finish(a);
  await finish(b);
  await expect.poll(async () => (await queue(b)).entries).toHaveLength(0);
  await expect(count(b)).toHaveCount(0);
  expect((await queue(a)).entries).toHaveLength(1);
  await dialog.getByText("Отмена").click();
  await expect.poll(async () => (await queue(a)).entries).toHaveLength(0);

  const c = await start("В");
  await page.locator(`#chats [data-chat-id="${c}"] .sidebar-item`).click();
  const draft = page.getByRole("textbox", { name: "Сообщение" });
  await draft.fill("next");
  await draft.press("Enter");
  await expect.poll(async () => (await queue(c)).awaitingEnd).toBe(true);
  await expect(draft).toHaveValue("");
  await desktop.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.setContentSize(800, 550),
  );
  await expect(page.locator("#terminal")).toBeVisible();
  const stop = page.getByRole("button", { name: "Остановить агента" });
  await expect(stop).toBeInViewport();
  const edit = page.getByRole("button", { name: "Изменить сообщение" });
  await expect(edit).toBeInViewport();
  await edit.click();
  const editor = page.getByRole("textbox", { name: "Правка сообщения" });
  await expect(editor).toBeFocused();
  await editor.press("Escape");
  await expect(draft).toBeFocused();
  await expect(stop).toBeEnabled();
  await stop.click();
  await expect(page.getByRole("button", { name: "Продолжить" })).toBeDisabled();
  await desktop.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.setContentSize(1220, 850),
  );
  await finish(c);
  await expect(count(c)).toHaveText("Ⅱ 1");
  await close(c);
  await expect(dialog).toContainText("из очереди (1)");
  await expect(dialog).not.toContainText("агенты");
  const old = (await snapshot()).closeRequest!.id;
  await page.reload();
  await expect.poll(async () => (await queue(c)).closing).toBe(false);
  expect((await queue(c)).manual).toBe(true);
  const d = await start("Г");
  await enqueue(d);
  await page.getByRole("textbox", { name: "Сообщение" }).fill("текст");
  await closeWindow();
  await expect(dialog).toHaveAccessibleName("Закрыть приложение?");
  const current = (await snapshot()).closeRequest!.id;
  await quit();
  await closeWindow();
  await expect(page.evaluate((old) => window.ide.decideClose(old, true), old)).rejects.toThrow();
  expect((await snapshot()).closeRequest!.id).toBe(current);
  await expect(dialog).toContainText("агенты будут остановлены (1)");
  await expect(dialog).toContainText("из очереди (2)");
  await expect(dialog).toContainText("черновики (1)");
  await finish(d);
  await dialog.getByText("Отмена").click();
  await expect.poll(async () => (await queue(d)).entries).toHaveLength(0);
  expect(await queue(c)).toMatchObject({
    closing: false,
    manual: true,
    entries: [{ text: "next" }],
  });
  await page.locator(`#chats [data-chat-id="${c}"] .sidebar-item`).click();
  await draft.fill("ещё");
  await page.getByRole("button", { name: "Отправить", exact: true }).click();
  await expect(page.locator(".chat-message.user")).toHaveText(["start", "next", "ещё"]);
  await expect(page.getByRole("region", { name: "Очередь" })).toHaveCount(0);
  const e = await start("Д");
  await desktop.evaluate((_, id) => desktopTest.ownResource(id, "active"), e);
  await quit();
  await expect(dialog).toHaveAccessibleName("Закрыть приложение?");
  await expect(dialog).toContainText("агенты будут остановлены (1)");
  await dialog.getByRole("button", { name: "Закрыть приложение" }).click();
  await desktop.evaluate(() => desktopTest.waitForClosedSession());
  expect(await desktop.evaluate(() => desktopTest.resources())).toEqual({
    live: [],
    released: ["active"],
  });
  expect(desktop.windows()).toHaveLength(0);
});

test("keeps chat reading positions and marks replies read only at the focused end", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  await desktop.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0]!.setContentSize(1200, 800),
  );
  const a = await page.evaluate(async () => {
    const id = await window.ide.openChat("A");
    await window.ide.setServers(id, ["stage", "prod"]);
    return id;
  });
  const row = page.locator(`.chat-row[data-chat-id="${a}"]`);
  const dot = row.locator(".chat-dot");
  const thread = page.locator("#thread");
  const jump = page.getByRole("button", { name: "↓ Новые сообщения" });
  const gap = () => thread.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  const scrollUp = () =>
    thread.evaluate(async (el) => {
      const scrolled = new Promise<void>((resolve) =>
        el.addEventListener("scroll", () => resolve(), { once: true }),
      );
      el.scrollTop = 150;
      await scrolled;
    });
  const start = async () => {
    await desktop.evaluate((_, id) => desktopTest.holdTurn(id), a);
    await page.locator("#draft").fill("Задача");
    await page.locator("#draft").press("Enter");
    await expect(dot).toHaveAttribute("title", "Агент работает");
    await expect(page.locator("#draft")).toHaveValue("");
  };
  await start();
  await expect(dot).toHaveCSS("background-color", "rgb(52, 106, 231)");
  await expect(dot).toHaveCSS("animation-name", "chat-pulse");
  await desktop.evaluate((_, id) => desktopTest.appendReply(id, "Строка\n\n".repeat(80)), a);
  await expect.poll(() => thread.evaluate((el) => el.scrollTop)).toBeGreaterThan(500);
  await expect.poll(gap).toBeLessThanOrEqual(1);
  await page.locator("#draft").fill("много строк\n".repeat(8));
  await expect.poll(gap).toBeLessThanOrEqual(1);
  await page.locator("#draft").fill("");
  await scrollUp();
  await expect(jump).toBeHidden();
  await desktop.evaluate((_, id) => desktopTest.appendReply(id, "Продолжение"), a);
  await expect(jump).toBeInViewport();
  await expect.poll(() => thread.evaluate((el) => el.scrollTop)).toBe(150);
  await jump.click();
  await expect(jump).toBeHidden();
  await scrollUp();
  const b = await page.evaluate(() => window.ide.openChat("Б"));
  const other = page.locator(`.chat-row[data-chat-id="${b}"] .sidebar-item`);
  await other.click();
  await desktop.evaluate((_, id) => {
    desktopTest.appendReply(id, "Ответ в фоне");
    desktopTest.finishTurn(id);
  }, a);
  await expect(dot).toHaveAttribute("title", "Непрочитанный ответ");
  await expect(dot).toHaveCSS("background-color", "rgb(32, 150, 91)");
  await expect(other).toHaveAttribute("aria-current", "true");
  await expect(page.locator(".chat-row .clip")).toHaveText(["Б", "A"]);
  await row.locator(".sidebar-item").click();
  await expect(jump).toBeInViewport();
  await expect.poll(() => thread.evaluate((el) => el.scrollTop)).toBe(150);
  await desktop.evaluate((_, id) => desktopTest.terminal(id, "stage"), a);
  await expect(page.locator("#terminal nav button").first()).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await desktop.evaluate((_, id) => desktopTest.terminal(id, "prod"), a);
  const output = page.getByRole("img", { name: "Новый вывод" });
  await expect(output).toBeVisible();
  await expect(dot).toHaveAttribute("title", "Непрочитанный ответ");
  await jump.click();
  await expect.poll(gap).toBeLessThanOrEqual(1);
  await expect(dot).toHaveAttribute("title", "Свободен");
  await expect(output).toBeVisible();
  await output.click();
  await expect(output).toBeHidden();

  await scrollUp();
  await start();
  await expect.poll(gap).toBeLessThanOrEqual(1);
  // Playwright keeps document.hasFocus() true even when Electron hides the window.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: false });
  await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.hide());
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(false);
  expect(
    await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isVisible()),
  ).toBe(false);
  await desktop.evaluate((_, id) => {
    desktopTest.appendReply(id, "Пока окно скрыто");
    desktopTest.finishTurn(id);
  }, a);
  await expect(dot).toHaveAttribute("title", "Непрочитанный ответ");
  await desktop.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!;
    win.show();
    win.focus();
  });
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true);
  await expect(dot).toHaveAttribute("title", "Свободен");
  await start();
  await page.getByRole("button", { name: "Серверы", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await desktop.evaluate((_, id) => {
    desktopTest.appendReply(id, "Ответ за диалогом");
    desktopTest.finishTurn(id);
  }, a);
  await expect(dot).toHaveAttribute("title", "Непрочитанный ответ");
  await page.keyboard.press("Escape");
  await expect(dot).toHaveAttribute("title", "Свободен");
  await start();
  await desktop.evaluate((_, id) => desktopTest.finishTurn(id, "failed"), a);
  await expect(dot).toHaveCSS("background-color", "rgb(210, 59, 57)");
});

test("mockup uses the workbench for independent queues, reload and draft confirmation", async ({
  desktop,
  profile,
}) => {
  await promisify(execFile)("pnpm", ["exec", "vite", "build", "--mode", "mockup"], {
    env: { ...process.env, SD_OUT: profile },
  });
  const html = await readFile("mockups/chat.html", "utf8");
  const file = join(profile, "chat.html");
  await writeFile(
    file,
    html
      .replace("../.local/mockup/", "./mockup/")
      .replace("../src/", pathToFileURL("src").href + "/"),
  );
  const opened = desktop.waitForEvent("window");
  await desktop.evaluate(async ({ BrowserWindow }, path) => {
    const window = new BrowserWindow({
      width: 1300,
      height: 900,
      webPreferences: { partition: "mockup" },
    });
    await window.loadFile(path);
  }, file);
  const page = await opened;
  const queue = page.getByRole("region", { name: "Очередь" });
  const events = page.getByRole("button", { name: "Сценарии макета" });
  const draft = page.getByRole("textbox", { name: "Сообщение", exact: true });
  await expect(queue).toContainText("В очереди · 3");
  await expect(page.locator(".terminal-dispatch").first()).toHaveText("hostname");
  await queue.getByLabel("Изменить сообщение").first().click();
  await events.click();
  await page.getByText("Подтвердить доставку").click();
  await expect(queue).toContainText("В очереди · 2");
  await expect(page.locator("#messages")).toContainText("Проверь логи nginx");
  await events.click();
  await page.getByText("Задержать подтверждение").click();
  await page.getByLabel("Правка сообщения").fill("Сверить интервал");
  await page.getByLabel("Сохранить правку").click();
  await page.locator("#chats").getByText("Диагностика Redis").click();
  await expect(queue.getByText("Отправить повторно")).toBeVisible();
  await draft.fill("Черновик Redis");
  await page.reload();
  await expect(draft).toHaveValue("Черновик Redis");
  await expect(queue.getByText("Отправить повторно")).toBeVisible();
  await page.setViewportSize({ width: 390, height: 720 });
  await events.click();
  await page.getByText("Закрыть приложение", { exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("черновики (1)");
  await dialog.getByText("Отмена").click();
  await expect(draft).toHaveValue("Черновик Redis");
  await page.getByRole("button", { name: "Список чатов", exact: true }).click();
  await page.locator("#chats").getByText("Ошибка 502 на /api/orders").click();
  await expect(queue).toContainText("Сверить интервал");
  await events.click();
  await page.getByText("Потерять соединение").click();
  await expect(queue.getByText("Отправить повторно")).toHaveCount(2);
  await expect(draft).toHaveValue("");
});

test("confirms exit in main after renderer loss without a new document", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  const id = await page.evaluate(() => window.ide.openChat("Потеря окна"));
  await desktop.evaluate((_, id) => desktopTest.holdTurn(id), id);
  await page.evaluate(async (id) => {
    await window.ide.setServers(id, ["stage"]);
    await window.ide.sendMessage(id, "start");
    const { requestId } = (await window.ide.snapshot()).chats[0]!.queue!;
    await window.ide.queueCommand(id, { kind: "enqueue", requestId, text: "next" });
  }, id);
  await desktop.evaluate((_, id) => desktopTest.ownResource(id, "active"), id);
  await page.getByRole("textbox", { name: "Сообщение" }).fill("черновик");
  await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  await expect(page.getByRole("dialog")).toContainText("черновики (1)");
  const result = await desktop.evaluate(async ({ BrowserWindow, dialog, app }) => {
    const win = BrowserWindow.getAllWindows()[0]!;
    const gone = new Promise<void>((resolve) =>
      win.webContents.once("render-process-gone", () => resolve()),
    );
    win.webContents.forcefullyCrashRenderer();
    await gone;
    const prompts: string[] = [];
    const cancel = Promise.withResolvers<void>();
    dialog.showMessageBox = async (_win: unknown, options?: Electron.MessageBoxOptions) => {
      prompts.push(options?.detail ?? "");
      if (prompts.length === 1) await cancel.promise;
      return { response: prompts.length === 1 ? 0 : 1, checkboxChecked: false };
    };
    win.close();
    app.quit();
    cancel.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const cancelled =
      !win.isDestroyed() &&
      win.webContents.isCrashed() &&
      desktopTest.resources().live.length === 1;
    if (cancelled) app.quit();
    return { cancelled, prompts };
  });
  expect(result.cancelled).toBe(true);
  expect(result.prompts).toHaveLength(2);
  for (const detail of result.prompts) {
    expect(detail).toContain("агенты будут остановлены (1)");
    expect(detail).toContain("из очереди (1)");
    expect(detail).toContain("черновики");
  }
  await desktop.evaluate(() => desktopTest.waitForClosedSession());
  expect(await desktop.evaluate(() => desktopTest.resources())).toEqual({
    live: [],
    released: ["active"],
  });
  expect(desktop.windows()).toHaveLength(0);
});
