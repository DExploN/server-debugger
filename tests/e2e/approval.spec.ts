import { expect } from "@playwright/test";
import type {} from "../../src/renderer/platform/ide";
import { launchDesktop, test } from "./desktop-fixture";

const riskText =
  "Не удалось проверить все действия скрипта. Он может изменить данные или обратиться к ресурсам, закрытым для этого чата. Подтверждение разрешит один запуск.";

test("legacy hostname alias editions require a fresh approval through the window", async ({
  profile,
}) => {
  for (const restart of [false, true]) {
    const desktop = await launchDesktop(profile);
    try {
      const page = await desktop.firstWindow();
      await desktop.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0]?.setContentSize(1200, 900);
      });
      const [a, b] = await page.evaluate(async () => {
        const a = await window.ide.openChat("Edition A");
        const b = await window.ide.openChat("Edition B");
        await window.ide.setServers(a, ["stage"]);
        await window.ide.setServers(b, ["prod"]);
        return [a, b];
      });
      const run = (id: string, call: string, server: string) =>
        desktop.evaluate(
          (_, { id, call, server }) =>
            desktopTest.approval().run(id, call, undefined, undefined, server),
          { id, call: restart ? `${call}-after-restart` : call, server },
        );
      const replace = (description: string) =>
        desktop.evaluate((_, value) => desktopTest.approval().replaceHostname(value), description);
      const prompt = page.getByRole("region", { name: "Чтение по шаблону" });
      expect(await run(a, "hostname-stock", "stage")).toBe("ok");
      expect(await run(a, "hostname-unselected", "prod")).toBe("denied");
      await expect(prompt).toHaveCount(0);
      await replace("Local diagnostic edition");
      if (!restart) {
        await page.getByRole("button", { name: "Edition A", exact: true }).click();
        const pending = run(a, "hostname-pending", "stage");
        await expect(prompt).toBeVisible();
        await replace("New diagnostic description");
        expect(await pending).toBe("denied");
        await expect(prompt).toHaveCount(0);
        await replace("Local diagnostic edition");
        const approval = run(a, "hostname-local", "stage");
        await expect(prompt).toBeVisible();
        await page.getByRole("button", { name: "Разрешить шаблон чтения", exact: true }).click();
        expect(await approval).toBe("denied");
      }
      expect(await run(a, "hostname-granted-a", "stage")).toBe("ok");
      expect(await run(b, "hostname-granted-b", "prod")).toBe("ok");
      await expect(prompt).toHaveCount(0);
      expect((await desktop.evaluate(() => desktopTest.approval().report())).executedTexts).toEqual(
        Array<string>(3).fill("/usr/bin/hostname"),
      );
    } finally {
      await desktop.close();
    }
  }
});

test("container access and template consent are independent through the desktop bridge", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  const [a, b] = await page.evaluate(async () => {
    const ids = [await window.ide.openChat("A"), await window.ide.openChat("B")];
    for (const id of ids) await window.ide.setServers(id, ["stage"]);
    return ids;
  });
  const start = (id: string | undefined, call: string) =>
    desktop.evaluate((_, { id, call }) => desktopTest.approval().start(id ?? "", call), {
      id,
      call,
    });
  const report = () => desktop.evaluate(() => desktopTest.approval().report());
  const settled = (call: string) => expect.poll(async () => (await report()).settled[call]);
  const access = page.getByRole("region", { name: "Разрешить доступ к контейнеру?" });
  const template = page.getByRole("region", { name: "Чтение по шаблону" });
  const button = (name: string) => page.getByRole("button", { name, exact: true });

  await start(a, "logs-a1");
  await expect(access).toContainText("nginx");
  await expect(access).toContainText("1".repeat(64));
  const wrongKind = await page.evaluate(async (id) => {
    const { chats } = await window.ide.snapshot();
    const requestId = chats.find((chat) => chat.id === id)?.containerRequests[0]?.requestId ?? "";
    try {
      await window.ide.decideTemplate(requestId, true);
      return "accepted";
    } catch (error) {
      return (error as Error).message;
    }
  }, a);
  expect(wrongKind).toBe("DENIED");
  expect(await report()).toMatchObject({ grantCount: 0, reads: [] });
  await button("Разрешить доступ").click();
  await expect(access).toHaveCount(0);
  await expect(template).toContainText("logs --since=2m --tail=50 -- " + "1".repeat(64));
  expect(await report()).toMatchObject({ grantCount: 0, reads: [] });

  await desktop.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1200, 900);
  });
  await page.getByTitle("B", { exact: true }).click();
  await expect(template).toHaveCount(0);
  await start(b, "logs-b1");
  await expect(access).toBeVisible();
  await button("Отклонить").click();
  await settled("logs-b1").toBe("denied");
  await start(b, "logs-b2");
  await settled("logs-b2").toBe("denied");
  await expect(access).toHaveCount(0);
  expect(await report()).toMatchObject({ grantCount: 0, reads: [] });

  await page.getByTitle("A", { exact: true }).click();
  await expect(template).toBeVisible();
  await button("Выполнить один раз").click();
  await settled("logs-a1").toBe("ok");
  expect(await report()).toMatchObject({ grantCount: 0, reads: ["1".repeat(64)] });
  await start(a, "logs-a2");
  await expect(template).toBeVisible();
  await expect(access).toHaveCount(0);
  await expect(template).toContainText("Параметр target (обязательный, длина от 1 до 128)");
  await expect(template).toContainText("Параметр container (обязательный, длина от 1 до 128)");
  await start(a, "logs-peer");
  await expect(template).toHaveCount(2);
  const competingTemplate = await page.evaluate(async (chatId) => {
    const views = (await window.ide.snapshot()).chats.find(({ id }) => id === chatId)?.prompts;
    const last = views?.at(-1);
    return last?.kind === "template" ? last.templateId : "";
  }, a);
  await button("Разрешить шаблон чтения").first().click();
  await settled("logs-a2").toBe("denied");
  await settled("logs-peer").toBe("denied");
  await expect(template).toHaveCount(0);
  expect(
    await page.evaluate(
      (id) =>
        window.ide.decideTemplate(id, true).then(
          () => "accepted",
          (error: Error) => error.message,
        ),
      competingTemplate,
    ),
  ).toBe("DENIED");
  expect(await report()).toMatchObject({ grantCount: 1, reads: ["1".repeat(64)] });
  await start(a, "logs-a3");
  await settled("logs-a3").toBe("ok");
  await expect(template).toHaveCount(0);

  await start(a, "restart-a");
  const command = page.getByRole("region", { name: "Согласование команды" });
  await expect(command).toContainText("docker compose");
  await expect(command.getByLabel("Проверенная команда")).toHaveText(
    "/usr/bin/docker --host=unix:///var/run/docker.sock container restart -- " + "1".repeat(64),
  );
  await button("Отмена").click();
  await settled("restart-a").toBe("denied");

  await desktop.evaluate(() => desktopTest.approval().replace());
  await start(a, "logs-a-new-id");
  await expect(access).toContainText("2".repeat(64));
  await button("Разрешить доступ").click();
  await settled("logs-a-new-id").toBe("ok");
  const result = await report();
  expect(result).toMatchObject({
    reads: ["1".repeat(64), "1".repeat(64), "2".repeat(64)],
    restarts: [],
  });
  expect(JSON.stringify(result.journal)).not.toContain("fixture private logs");
});

test("edits, form replies, revocation and unknown outcomes through the desktop bridge", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  const chat = await page.evaluate(async () => {
    const id = await window.ide.openChat("Проверка");
    await window.ide.setServers(id, ["stage", "prod"]);
    return id;
  });
  const start = (call: string, command: string, serverId = "stage", details = command) =>
    desktop.evaluate(
      (_, { chat, call, command, serverId, details }) =>
        desktopTest
          .approval()
          .start(chat, call, command, undefined, serverId, "1", false, undefined, details),
      { chat, call, command, serverId, details },
    );
  const report = () => desktop.evaluate(() => desktopTest.approval().report());
  const settled = (call: string) => expect.poll(async () => (await report()).settled[call]);
  const card = page.getByRole("region", { name: "Согласование команды" });
  const text = card.getByRole("textbox", { name: "Команда" });
  const button = (name: string) => card.getByRole("button", { name, exact: true });
  const id = () =>
    page.evaluate(async () => (await window.ide.snapshot()).chats[0]?.prompts?.[0]?.id ?? "");
  const originalDetails = "hostname выводит имя узла. printf выводит литерал fixture.";
  await start("text-edit", "hostname; printf fixture", "stage", originalDetails);
  await expect(card.getByLabel("Пояснения к командам")).toHaveText(originalDetails);
  await expect(card.getByRole("alert")).toHaveText(riskText);
  const obsolete = await id();
  await expect(button("Создать плагин")).toHaveCount(0);
  await text.fill("whoami");
  await card.getByLabel("Сервер исполнения").selectOption("test-prod");
  await expect(button("Выполнить")).toHaveCount(0);
  await button("Проверить редакцию").click();
  await settled("text-edit").toBe("denied");
  await expect(card).toHaveCount(0);
  expect(
    await page.evaluate(
      (id) =>
        window.ide.replyPrompt(id, { kind: "allow" }).then(
          () => false,
          () => true,
        ),
      obsolete,
    ),
  ).toBe(true);
  expect(await report()).toMatchObject({
    executedTexts: [],
    toolReplies: {
      "text-edit": {
        success: false,
        contentItems: [
          {
            text: JSON.stringify({
              status: "denied",
              code: "EXPLANATION_REQUIRED",
              revision: { command: "whoami", target: "test-prod" },
            }),
          },
        ],
      },
    },
  });
  const revisedDetails = "whoami выводит имя пользователя SSH на новом сервере.";
  await start("text-revised", "whoami", "prod", revisedDetails);
  await expect(card.getByText("Сервер: test-prod")).toBeVisible();
  await expect(card.getByLabel("Пояснения к командам")).toHaveText(revisedDetails);
  await expect(card.getByRole("alert")).toHaveText(riskText);
  await expect(text).toHaveValue("whoami");
  await button("Выполнить").evaluate((node: HTMLButtonElement) => {
    node.click();
    node.click();
  });
  await settled("text-revised").toBe("ok");
  expect(await report()).toMatchObject({
    executedTexts: ["whoami"],
    journal: [{ text: "whoami" }],
  });

  await start("text-denied", "psql");
  await expect(card).toBeVisible();
  await expect(
    page.evaluate(
      (id) => window.ide.replyPrompt(id, { kind: "decline", reason: "fixture" }),
      await id(),
    ),
  ).rejects.toThrow();
  await card.getByRole("button", { name: "Отмена", exact: true }).click();
  await settled("text-denied").toBe("denied");
  await expect(card).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Сообщение" })).toBeFocused();

  await start("text-escape", "hostname");
  await text.press("Escape");
  await settled("text-escape").toBe("denied");

  await start("text-revoked", "hostname");
  await expect(card).toBeVisible();
  const revoked = await id();
  await page.evaluate(async (id) => {
    await window.ide.setServers(id, []);
    await window.ide.setServers(id, ["stage"]);
  }, chat);
  expect(
    await page.evaluate(
      (id) =>
        window.ide.replyPrompt(id, { kind: "allow" }).then(
          () => false,
          () => true,
        ),
      revoked,
    ),
  ).toBe(true);
  await settled("text-revoked").toBe("denied");
  expect((await report()).executedTexts).toEqual(["whoami"]);

  const compose = "docker compose -p shop restart nginx";
  await start("text-compose-direct", compose);
  await settled("text-compose-direct").toBe("denied");
  await expect(card).toHaveCount(0);

  await start("text-compose-edit", "hostname");
  await text.fill(compose);
  await button("Проверить редакцию").click();
  await settled("text-compose-edit").toBe("denied");
  await expect(card).toHaveCount(0);
  await start("text-compose-resubmitted", compose);
  await settled("text-compose-resubmitted").toBe("denied");
  await expect(card).toHaveCount(0);
  expect((await report()).executedTexts).toEqual(["whoami"]);

  const input = "printf fixture-private-input";
  await desktop.evaluate(
    (_, { chat, input }) => desktopTest.approval().start(chat, "text-stdin", "hostname", input),
    { chat, input },
  );
  await expect(card.getByLabel("Стандартный ввод")).toHaveText(input);
  const reading = "sh -s" + " ".repeat(5000);
  await text.fill(reading);
  await expect(text).toHaveValue(reading);
  await button("Проверить редакцию").click();
  await settled("text-stdin").toBe("denied");
  await expect(card).toHaveCount(0);
  await desktop.evaluate(
    (_, { chat, input, reading }) =>
      desktopTest.approval().start(chat, "text-stdin-revised", reading, input),
    { chat, input, reading },
  );
  await expect(text).toHaveValue(reading);
  await expect(card.getByLabel("Стандартный ввод")).toHaveText(input);
  await button("Выполнить").click();
  await settled("text-stdin-revised").toBe("ok");
  const completed = await report();
  expect(completed.executedTexts.at(-1)).toBe(reading);
  expect(completed.executedInputs.at(-1)).toBe(input);
  expect(JSON.stringify(completed.journal)).not.toContain(input);

  await start("text-unknown", "echo fixture-unreachable");
  await button("Выполнить").click();
  await settled("text-unknown").toBe("unknown");
  const terminal = page.getByRole("region", { name: "Терминал", exact: true });
  await terminal.getByRole("button", { name: /stage/ }).click();
  const operation = terminal.getByRole("article").filter({ hasText: "echo fixture-unreachable" });
  await operation.locator("time").focus();
  await expect(operation.getByRole("tooltip")).toContainText("Исход неизвестен");
  await expect(page.getByRole("button", { name: /повтор/i })).toHaveCount(0);
  expect(JSON.stringify((await report()).journal)).not.toMatch(
    /fixture private stdout|fixture-unreachable/,
  );

  await desktop.evaluate((_, id) => desktopTest.approval().form(id, "form"), chat);
  const form = page.getByRole("region", { name: "Параметры проверки" });
  await expect(form).toBeVisible();
  const formId = await id();
  expect(
    await page.evaluate(
      (id) =>
        window.ide.replyFields(id, { values: { path: "/fixture" } }).then(
          () => false,
          () => true,
        ),
      formId,
    ),
  ).toBe(true);
  await expect(form.getByRole("textbox")).toHaveCount(1);
  await form.getByRole("textbox", { name: /Образец/ }).fill("тест");
  await form.getByRole("button", { name: "Отправить" }).click();
  await settled("form").toBe("form");

  await desktop.evaluate((_, id) => desktopTest.approval().start(id, "logs-revision"), chat);
  await page.getByRole("button", { name: "Разрешить доступ", exact: true }).click();
  await expect(page.getByRole("region", { name: "Чтение по шаблону" })).toBeVisible();
  const templateId = await page.evaluate(async () => {
    const prompt = (await window.ide.snapshot()).chats[0]?.prompts?.[0];
    return prompt?.kind === "template" ? prompt.templateId : "";
  });
  await desktop.evaluate(() => desktopTest.approval().removeTool());
  await settled("logs-revision").toBe("denied");
  expect(
    await page.evaluate(
      (id) =>
        window.ide.decideTemplate(id, true).then(
          () => false,
          () => true,
        ),
      templateId,
    ),
  ).toBe(true);
  expect(await report()).toMatchObject({ grantCount: 0, reads: [] });
});

test("SSH client names follow the same review as other unknown commands", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  const chat = await page.evaluate(async () => {
    const id = await window.ide.openChat("Commands");
    await window.ide.setServers(id, ["stage"]);
    return id;
  });
  const card = page.getByRole("region", { name: "Согласование команды" });
  const report = () => desktop.evaluate(() => desktopTest.approval().report());
  for (const command of ["fixture-report", "psql", "true | /usr/bin/psql"]) {
    await desktop.evaluate(
      (_, { chat, command }) => {
        desktopTest.approval().start(chat, `text-${command}`, command);
      },
      { chat, command },
    );
    await expect(card.getByRole("textbox", { name: "Команда" })).toHaveValue(command);
    await expect(card.getByRole("alert")).toBeVisible();
    const before = (await report()).executedTexts;
    const button = command === "psql" ? "Отмена" : "Выполнить";
    await card.getByRole("button", { name: button, exact: true }).click();
    await expect
      .poll(async () => (await report()).executedTexts)
      .toEqual(command === "psql" ? before : [...before, command]);
    await expect(card).toHaveCount(0);
  }
  await desktop.evaluate((_, chat) => {
    desktopTest.approval().start(chat, "text-forbidden-target", "psql", undefined, "prod");
  }, chat);
  await expect.poll(async () => (await report()).settled["text-forbidden-target"]).toBe("denied");
  expect((await report()).executedTexts).toEqual(["fixture-report", "true | /usr/bin/psql"]);
});
