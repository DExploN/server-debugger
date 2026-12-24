import { expect, type Locator, type Page, type TestInfo } from "@playwright/test";
import type {} from "../../src/renderer/platform/ide";
import { mockupWindow, test } from "./desktop-fixture";
import { compareGeometry, evidenceFor, resizeWindow, type Viewport } from "./reference";

test.use({ trace: "off", screenshot: "off", video: "off" });

const question =
  "На prod-web снова 502 при оформлении заказа. Посмотри, что происходит с /api/orders.";
const diagnosis =
  "В логах nginx вижу upstream timed out — сервис заказов не отвечает вовремя. Проверю, нет ли блокировок в PostgreSQL.";
const log = "POST /api/orders  502\nupstream timed out while reading response header";
const title = "502 на /api/orders";
const clock = new Date("2026-12-24T12:00:00Z");
const viewports = [
  { width: 1440, height: 900 },
  { width: 1100, height: 760 },
  { width: 800, height: 700 },
];

function errors(page: Page) {
  const values: string[] = [];
  page.on("pageerror", ({ message }) => values.push(message));
  return values;
}

async function openIncident(page: Page) {
  return page.evaluate(async (title) => {
    const chatId = await window.ide.openChat(title);
    await window.ide.setServers(chatId, ["prod", "stage"]);
    const connection = await window.ide.connectDb({
      chatId,
      serverId: "prod",
      engine: "postgres",
      database: "shop-db",
      username: "visual-fixture",
      password: "visual-fixture",
    });
    return { chatId, connection };
  }, title);
}

async function centered(block: Locator, ...controls: Locator[]) {
  await block.evaluate((node) => node.scrollIntoView({ block: "center", inline: "nearest" }));
  for (const control of controls) {
    await expect(control).toBeVisible();
    await expect
      .poll(() =>
        control.evaluate((node) => {
          const { x, y, width, height } = node.getBoundingClientRect();
          const hit = document.elementFromPoint(x + width / 2, y + height / 2);
          return !!hit && node.contains(hit);
        }),
      )
      .toBe(true);
    await expect(control).toBeInViewport({ ratio: 1 });
  }
}

type Shared = {
  selectors: [string, string];
  anchor: "style" | "height" | "size" | "width";
  style?: boolean;
};

async function capturePair(
  state: string,
  viewport: Viewport,
  reference: Page,
  page: Page,
  info: TestInfo,
  selectors: [string, string],
  shared: Record<string, Shared> = {},
  panelAnchor: Shared["anchor"] = "width",
) {
  await Promise.all([reference.mouse.move(1, 1), page.mouse.move(1, 1)]);
  const evidence = await Promise.all(
    [reference, page].map((target, index) =>
      evidenceFor(target, {
        panel: { selector: selectors[index]!, anchor: panelAnchor },
        ...Object.fromEntries(
          Object.entries(shared).map(([name, { selectors, anchor, style }]) => [
            name,
            { selector: selectors[index]!, style: style ?? true, anchor },
          ]),
        ),
      })(state, viewport),
    ),
  );
  const [left, right] = evidence;
  if (!left || !right) throw new Error("Incomplete screen evidence");
  for (const [label, item] of [
    ["reference", left],
    ["desktop", right],
  ] as const) {
    await info.attach(`${state}-${label}`, { body: item.screenshot, contentType: "image/png" });
    const { screenshot: _screenshot, ...metrics } = item;
    await info.attach(`${state}-${label}-metrics`, {
      body: JSON.stringify(metrics),
      contentType: "application/json",
    });
  }
  expect(
    compareGeometry(left, right),
    `${state} ${JSON.stringify([left.geometry, right.geometry].map((items) => items.map(({ label, box }) => ({ label, box }))))}`,
  ).toBeLessThanOrEqual(2);
}

for (const viewport of viewports) {
  test(`compare the same visible state at ${viewport.width}×${viewport.height}`, async ({
    desktop,
  }, info) => {
    const page = await desktop.firstWindow();
    const reference = await mockupWindow(desktop);
    const unhandled = [errors(page), errors(reference)];
    await Promise.all([page.clock.setFixedTime(clock), reference.clock.setFixedTime(clock)]);
    await Promise.all([
      resizeWindow(desktop, page, viewport),
      resizeWindow(desktop, reference, viewport),
    ]);
    await desktop.evaluate((_, ms) => desktopTest.setClock(ms), clock.valueOf());
    await reference.reload();
    await expect(reference.locator("#title")).toHaveText(title);
    const { chatId, connection } = await openIncident(page);
    await desktop.evaluate(
      (_, { chatId, at, question, diagnosis, log, connection }) => {
        desktopTest.showDiagnostics(
          [
            {
              version: 1,
              session: "local",
              seq: 1,
              chatId,
              chat: "502 на /api/orders",
              target: "prod",
              type: "SSH",
              status: "ok",
              at,
              completedAt: at,
              stdout: log,
              truncated: false,
            },
          ],
          {
            chatId,
            availability: "connected",
            partial: false,
            turns: [
              {
                id: "visual",
                status: "completed",
                messages: [
                  { id: "question", role: "user", text: question, complete: true },
                  { id: "diagnosis", role: "assistant", text: diagnosis, complete: true },
                ],
              },
            ],
          },
        );
        desktopTest.sql().enableShareFixtures();
        desktopTest.sql().start(chatId, connection, "design-locks", "postgres-locks");
      },
      { chatId, at: clock.toISOString(), question, diagnosis, log, connection },
    );
    await expect(page.getByRole("region", { name: "Проверка блокировок" })).toBeVisible();
    await expect(page.locator("#title")).toHaveText(title);

    const narrow = viewport.width === 800;
    const mock = evidenceFor(reference, {
      ...(narrow ? {} : { sidebar: { selector: "#sidebar", style: true } }),
      header: { selector: "#diagnostics > header", style: true },
      messages: { selector: "#messages", anchor: "width", style: true },
      console: { selector: ".journal" },
      send: { selector: "#send", anchor: "size" },
    });
    const actual = evidenceFor(page, {
      ...(narrow ? {} : { sidebar: { selector: "#sidebar", style: true } }),
      header: { selector: ".thread-header", style: true },
      messages: { selector: "#messages", anchor: "width", style: true },
      console: { selector: ".journal" },
      send: { selector: ".send", anchor: "size" },
    });
    const baseline = await mock("502", viewport);
    await reference.locator(".journal").evaluate((node) => {
      node.style.transform = "translateX(12px)";
    });
    const shifted = await mock("502 · контроль", viewport);
    expect(compareGeometry(baseline, shifted)).toBeCloseTo(12, 3);
    await reference.locator(".journal").evaluate((node) => {
      node.style.removeProperty("transform");
    });
    const evidence = await actual("502", viewport);
    await info.attach("reference", { body: baseline.screenshot, contentType: "image/png" });
    await info.attach("desktop", { body: evidence.screenshot, contentType: "image/png" });
    expect(
      compareGeometry(baseline, evidence),
      JSON.stringify([baseline.geometry, evidence.geometry]),
    ).toBeLessThanOrEqual(2);
    for (const name of ["Серверы", "Консоль", "SQL-запрос", "@result", "Отправить"]) {
      const control = page.getByRole("button", { name, exact: true });
      await control.evaluate((element) =>
        element.scrollIntoView({ block: "center", inline: "nearest" }),
      );
      await expect(control).toBeInViewport({ ratio: 1 });
    }
    await reference.locator(".tools summary").click();
    await page.locator(".chat-action summary").click();
    const referenceLog = reference.locator(".tools pre");
    const productLog = page.getByLabel("Стандартный вывод");
    await expect(referenceLog).toContainText(log);
    await expect(productLog).toHaveText(log);
    await centered(referenceLog, referenceLog);
    await centered(productLog, productLog);
    await capturePair(
      "expanded-log",
      viewport,
      reference,
      page,
      info,
      ["#diagnostics", "#diagnostics"],
      {
        output: { selectors: [".tools pre", ".chat-action pre"], anchor: "style" },
      },
    );

    for (const target of [reference, page]) {
      await target.getByRole("button", { name: "Проверить запрос", exact: true }).click();
    }
    const modal = page.getByRole("dialog");
    const mockModal = reference.getByRole("dialog");
    await expect(modal.getByLabel("SQL-запрос", { exact: true })).toHaveValue(
      await reference.locator("#sql").inputValue(),
    );
    for (const [dialog, sql] of [
      [mockModal, reference.locator("#sql")],
      [modal, modal.getByRole("textbox", { name: "SQL-запрос" })],
    ] as const) {
      await centered(
        dialog.getByRole("button", { name: "Выполнить", exact: true }),
        dialog.getByRole("button", { name: "Выполнить", exact: true }),
      );
      await expect(sql).toBeInViewport({ ratio: 1 });
    }
    await capturePair("sql-review", viewport, reference, page, info, ["dialog", "dialog"], {
      editor: { selectors: ["#sql", '.sql-form [aria-label="SQL-запрос"]'], anchor: "size" },
      primary: { selectors: ["#review .primary", ".sql-form .primary-action"], anchor: "size" },
    });
    for (const dialog of [mockModal, modal]) {
      await expect(dialog.getByRole("radio", { name: /Показать только мне/ })).toBeChecked();
      await dialog.getByRole("button", { name: "Выполнить", exact: true }).click();
    }
    const picker = page.getByRole("region", { name: "Выбор ячеек" });
    await expect(picker.locator("tbody > tr")).toHaveCount(6);
    await expect(mockModal.locator("tbody > tr")).toHaveCount(6);
    await expect(page.getByRole("textbox", { name: "Сообщение" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "@result", exact: true })).toBeFocused();
    await mockModal.getByRole("checkbox", { name: "Строка 4271" }).check();
    await picker.getByRole("checkbox", { name: "Строка 1", exact: true }).check();
    for (const area of [mockModal, picker]) {
      await centered(
        area.locator("table"),
        area.locator("tbody tr").first(),
        area.getByRole("button", { name: /Предпросмотр/ }),
      );
    }
    await expect(picker.locator("td")).toHaveText(await mockModal.locator("td").allTextContents());
    await capturePair(
      "cells",
      viewport,
      reference,
      page,
      info,
      [".table", ".result-table"],
      {
        rows: { selectors: ["#data tbody", "[data-result-id] tbody"], anchor: "height" },
        search: {
          selectors: ["#filter", "[data-result-id] input[type=search]"],
          anchor: "height",
          style: false,
        },
      },
      "style",
    );
    for (const area of [mockModal, picker]) {
      const last = area.locator("tbody tr").last();
      await centered(last, last, area.getByRole("button", { name: /Предпросмотр/ }));
    }
    if (narrow) {
      await capturePair(
        "cells-tail",
        viewport,
        reference,
        page,
        info,
        [".table", ".result-table"],
        {
          lastRow: {
            selectors: ["#data tbody tr:last-child", "[data-result-id] tbody tr:last-child"],
            anchor: "height",
          },
        },
        "style",
      );
    }
    await mockModal.getByRole("button", { name: /Предпросмотр/ }).click();
    await picker.getByRole("button", { name: "Предпросмотр" }).click();
    for (const dialog of [mockModal, modal]) {
      const send = dialog.getByRole("button", { name: "Отправить в чат" });
      await centered(dialog.locator("table"), dialog.locator("table"), send);
    }
    await capturePair("preview", viewport, reference, page, info, ["dialog", "dialog"], {
      table: { selectors: ["dialog table", "dialog table"], anchor: "size" },
      primary: {
        selectors: ["#share", ".result-preview-actions .primary-action"],
        anchor: "height",
      },
      note: { selectors: ["#note", "dialog .result-note textarea"], anchor: "size" },
    });
    await expect(modal.locator("tbody td")).toHaveText(
      await mockModal.locator("tbody td").allTextContents(),
    );
    await modal.getByRole("button", { name: "Изменить выбор" }).click();
    await mockModal.getByRole("button", { name: "Закрыть", exact: true }).click();

    for (const target of [reference, page]) {
      await target.getByRole("button", { name: "Консоль", exact: true }).click();
    }
    await capturePair("console", viewport, reference, page, info, ["dialog", "dialog"], {
      log: { selectors: ["#terminal", ".console-log"], anchor: "height" },
    });
    await modal.getByRole("button", { name: "Закрыть", exact: true }).click();
    await mockModal.getByRole("button", { name: "Закрыть", exact: true }).click();
    await expect(page.getByRole("button", { name: "Консоль", exact: true })).toBeFocused();

    const mockSend = async (text: string) => {
      await reference.getByRole("textbox", { name: "Сообщение" }).fill(text);
      await reference.getByRole("button", { name: "Отправить", exact: true }).click();
    };
    await mockSend("Выполни hostname на prod-web");
    await desktop.evaluate(
      (_, id) => desktopTest.approval().start(id, "text-design", "hostname", undefined, "prod"),
      chatId,
    );
    const command = page.getByRole("region", { name: "Согласование команды" });
    await expect(command.getByRole("textbox", { name: "Команда" })).toHaveValue(
      await reference.locator("#command").inputValue(),
    );
    await expect(command).toContainText("Сервер: prod");
    await centered(
      command,
      command.getByRole("textbox", { name: "Команда" }),
      command.getByRole("button", { name: "Выполнить", exact: true }),
      command.getByRole("button", { name: "Отмена", exact: true }),
      command.getByRole("button", { name: "Создать плагин", exact: true }),
    );
    await centered(
      mockModal,
      reference.locator("#command"),
      reference.locator("#commandForm .primary"),
    );
    await reference.locator("#command").click();
    await reference.keyboard.press("Tab");
    await expect(mockModal.getByRole("button", { name: "Создать плагин" })).toBeFocused();
    await command.getByRole("textbox", { name: "Команда" }).click();
    await page.keyboard.press("Tab");
    await expect(command.getByRole("button", { name: "Отмена" })).toBeFocused();
    await capturePair(
      "ssh-review",
      viewport,
      reference,
      page,
      info,
      ["#commandForm", 'section:has(> h3:text-is("Согласование команды"))'],
      {
        command: {
          selectors: ["#command", 'section:has(> h3:text-is("Согласование команды")) textarea'],
          anchor: "height",
        },
        primary: {
          selectors: [
            "#commandForm .primary",
            'section:has(> h3:text-is("Согласование команды")) .primary-action',
          ],
          anchor: "size",
        },
      },
      "style",
    );
    await page.keyboard.press("Enter");
    await expect(page.getByRole("textbox", { name: "Сообщение" })).toBeFocused();
    await mockModal.getByRole("button", { name: "Отмена", exact: true }).click();

    await mockSend("Сравни конфиги nginx");
    await desktop.evaluate(
      (_, id) => desktopTest.comparison().offer(id, "design-comparison"),
      chatId,
    );
    const comparison = page.getByRole("region", { name: "Сравнение конфигураций nginx" });
    await expect(comparison.getByLabel("Источник")).toHaveValue("prod");
    await expect(comparison.getByLabel("Назначение")).toHaveValue("stage");
    await reference.getByRole("button", { name: "Сравнить", exact: true }).click();
    await comparison.getByRole("button", { name: "Сравнить", exact: true }).click();
    for (const server of ["test-prod", "test-stage"]) {
      const read = page.getByRole("region", { name: "Чтение файла через SFTP" });
      await expect(read).toContainText(server);
      await read.getByRole("button", { name: "Прочитать" }).click();
    }
    await reference.getByRole("button", { name: /Копировать prod-web/ }).click();
    await comparison.getByRole("button", { name: /Копировать test-prod/ }).click();
    const referenceDiff = mockModal.locator("pre");
    const productDiff = modal.getByLabel("Различия");
    await expect(productDiff).toHaveText(await referenceDiff.innerText());
    await centered(modal, productDiff, modal.getByRole("button", { name: /Перезаписать/ }));
    await centered(
      mockModal,
      referenceDiff,
      mockModal.getByRole("button", { name: /Перезаписать/ }),
    );
    await capturePair("comparison", viewport, reference, page, info, ["dialog", "dialog"], {
      diff: {
        selectors: ["dialog pre", 'dialog [aria-label="Различия"]'],
        anchor: "width",
        style: false,
      },
      primary: { selectors: ["#write", "dialog .primary-action"], anchor: "height" },
    });
    await modal.getByRole("button", { name: "Отмена", exact: true }).click();
    await mockModal.getByRole("button", { name: "Отмена", exact: true }).click();

    if (narrow) {
      for (const target of [reference, page]) {
        await target.getByRole("button", { name: "Список чатов", exact: true }).click();
      }
    }
    for (const target of [reference, page]) {
      await target.getByRole("button", { name: "Плагины", exact: true }).click();
    }
    if (narrow) {
      await reference.keyboard.press("Escape");
      await expect(reference.locator("#sidebar")).toBeHidden();
      await expect(page.locator("#sidebar")).toBeHidden();
    }
    const cards = [
      reference.locator("#toolsList article").filter({ hasText: "Журнал nginx" }),
      page
        .getByRole("listitem")
        .filter({ has: page.getByRole("heading", { name: "Журнал nginx", exact: true }) }),
    ];
    for (const card of cards)
      await centered(card, card.getByRole("button", { name: "Редактировать" }));
    await capturePair("catalog", viewport, reference, page, info, ["#catalog", ".plugin-catalog"], {
      card: {
        selectors: [
          "#toolsList article:has-text('Журнал nginx')",
          ".plugin-cards li:has-text('Журнал nginx')",
        ],
        anchor: "style",
      },
    });
    for (const card of cards) await card.getByRole("button", { name: "Редактировать" }).click();
    for (const target of [reference, page]) {
      const name = target.getByRole("textbox", { name: "Название", exact: true });
      const purpose = target.getByRole("textbox", { name: "Назначение", exact: true });
      await name.fill("Журнал nginx");
      await purpose.fill("Проверка заказа 502");
      await centered(purpose, name, purpose);
    }
    await capturePair(
      "studio",
      viewport,
      reference,
      page,
      info,
      ["#spec", ".plugin-studio > .approval-card"],
      {
        name: { selectors: ["#toolName", '.plugin-studio input[name="name"]'], anchor: "height" },
        purpose: {
          selectors: ["#purpose", '.plugin-studio textarea[name="purpose"]'],
          anchor: "height",
        },
      },
      "style",
    );
    for (const target of [reference, page]) {
      const save = target.getByRole("button", { name: "Сохранить в каталог", exact: true });
      await centered(save, save);
    }
    await capturePair(
      "studio-publish",
      viewport,
      reference,
      page,
      info,
      ["#spec", ".plugin-studio > .approval-card"],
      {
        primary: {
          selectors: ["#spec .primary", ".plugin-studio form > .primary-action"],
          anchor: "height",
        },
      },
      "style",
    );
    await page.getByRole("button", { name: "К чату", exact: true }).click();
    await desktop.evaluate((_, chatId) => {
      desktopTest.showDiagnostics(
        Array.from({ length: 40 }, (_, index) => ({
          version: 1,
          session: "local",
          seq: index + 1,
          chatId,
          chat: "502 на /api/orders",
          target: "prod",
          type: "SSH",
          status: "ok",
          at: "2026-12-24T12:00:00.000Z",
          completedAt: "2026-12-24T12:00:00.000Z",
          truncated: false,
        })),
      );
    }, chatId);
    await expect(page.locator(".chat-action")).toHaveCount(40);
    const thread = page.locator("#thread");
    const [width, scrollWidth, height, scrollHeight] = await thread.evaluate(
      (node) => [node.clientWidth, node.scrollWidth, node.clientHeight, node.scrollHeight] as const,
    );
    expect(scrollHeight).toBeGreaterThan(height);
    expect(scrollWidth).toBe(width);
    expect(unhandled.flat()).toEqual([]);
  });
}

test("long controls fit and retain keyboard focus at 200 percent", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  await resizeWindow(desktop, page, { width: 1100, height: 760 });
  await openIncident(page);
  await desktop.evaluate(() => desktopTest.showDiagnostics([]));
  await page.evaluate(() => window.ide.openChat("Проверка".repeat(24)));
  await page
    .locator("#chats")
    .getByRole("button", { name: "Проверка".repeat(24), exact: true })
    .click();
  await resizeWindow(desktop, page, { width: 800, height: 700 }, 2);
  const console = page.getByRole("button", { name: "Консоль", exact: true });
  await expect(console).toBeInViewport({ ratio: 1 });
  await console.press("Enter");
  const dialog = page.getByRole("dialog");
  const search = dialog.getByRole("searchbox");
  await expect(search).toBeFocused();
  await search.fill("длинное значение".repeat(100));
  await expect(search).toBeInViewport({ ratio: 1 });
  await expect(dialog).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(400);
  await page.keyboard.press("Escape");
  await expect(console).toBeFocused();
});
