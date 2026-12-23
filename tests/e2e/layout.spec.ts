import { resolve } from "node:path";
import { build } from "vite";
import { expect } from "@playwright/test";
import type { ElectronApplication, Page } from "@playwright/test";
import type {} from "../../src/renderer/platform/ide";
import { test } from "./desktop-fixture";

async function resize(desktop: ElectronApplication, page: Page, width: number, height: number) {
  await desktop.evaluate(
    ({ BrowserWindow }, [width, height]) => {
      const window = BrowserWindow.getAllWindows()[0];
      if (!window) throw new Error("Missing IDE window");
      window.setContentSize(width, height);
    },
    [width, height] as const,
  );
  await expect.poll(() => page.evaluate(() => [innerWidth, innerHeight])).toEqual([width, height]);
}

function contrast(foreground: string, background: string) {
  function luminance(rgb: string) {
    const [r = 0, g = 0, b = 0] = (rgb.match(/\d+/g) ?? []).map((channel) => {
      const value = Number(channel) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return r * 0.2126 + g * 0.7152 + b * 0.0722;
  }
  const colors = [luminance(foreground), luminance(background)];
  return (Math.max(...colors) + 0.05) / (Math.min(...colors) + 0.05);
}

test("keeps the mockup dimensions, readable text and local assets at each boundary", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  const externalRequests: string[] = [];
  page.on("request", (request) => {
    if (!request.url().startsWith("app://ide/")) externalRequests.push(request.url());
  });
  await page.waitForLoadState("load");
  await page.reload();
  const title = "Заголовок".repeat(24);
  await page.evaluate((title) => window.ide.openChat(title), title);
  await expect(page.getByRole("heading", { name: title })).toBeVisible();
  const sidebar = page.locator("#sidebar");
  const messages = page.locator("#messages");
  const header = page.locator(".thread-header");

  for (const [width, height, side, thread, content, headerHeight, draftHeight] of [
    [1440, 900, 274, 1166, 760, 64, 42],
    [1101, 761, 232, 869, 760, 64, 42],
    [1100, 760, 232, 868, 820, 55, 36],
    [801, 760, 232, 569, 521, 55, 36],
    [800, 761, 0, 800, 772, 64, 42],
  ] as const) {
    await resize(desktop, page, width, height);
    await expect.poll(async () => Math.round((await sidebar.boundingBox())?.width ?? 0)).toBe(side);
    expect((await page.locator("#thread").boundingBox())?.width).toBe(thread);
    expect((await messages.boundingBox())?.width).toBe(content);
    expect((await header.boundingBox())?.height).toBe(headerHeight);
    await expect(page.locator("#draft")).toHaveCSS("min-height", `${draftHeight}px`);

    const [overflow, truncated, clearOfConsole] = await page.evaluate(() => {
      const title = document.getElementById("title");
      const consoleButton = document.querySelector(".journal");
      if (!title || !consoleButton) throw new Error("Incomplete header");
      return [
        document.documentElement.scrollWidth - innerWidth,
        title.scrollWidth > title.clientWidth,
        title.getBoundingClientRect().right < consoleButton.getBoundingClientRect().left,
      ];
    });
    expect([overflow, truncated, clearOfConsole]).toEqual([0, true, true]);
  }

  await resize(desktop, page, 1440, 900);
  await expect(sidebar).toBeVisible();
  const [ink, background, muted, sidebarBackground] = await page.evaluate(() => {
    const keyboardHint = document.querySelector("#sidebar kbd");
    const sidebar = document.getElementById("sidebar");
    if (!keyboardHint || !sidebar) throw new Error("Missing sidebar");
    return [
      getComputedStyle(document.body).color,
      getComputedStyle(document.body).backgroundColor,
      getComputedStyle(keyboardHint).color,
      getComputedStyle(sidebar).backgroundColor,
    ] as const;
  });
  expect(contrast(ink, background)).toBeGreaterThanOrEqual(4.5);
  expect(contrast(muted, sidebarBackground)).toBeGreaterThanOrEqual(4.5);
  expect(externalRequests).toEqual([]);
});

test("keyboard shell and modal focus", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  await resize(desktop, page, 1440, 900);
  const search = page.getByRole("button", { name: "Поиск", exact: true });
  await search.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Поиск по чатам" });
  const query = dialog.getByRole("searchbox", { name: "Название чата" });
  const close = dialog.getByRole("button", { name: "Закрыть" });
  await expect(dialog.getByText("Нет совпадений")).toBeVisible();
  await expect(dialog).toHaveCSS("width", "688px");
  await expect(dialog).toHaveCSS("border-radius", "19px");
  await expect(query).toBeFocused();

  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(query).toBeFocused();
  await query.fill("сохранить");
  await page.keyboard.press("Control+k");
  await expect(query).toHaveValue("сохранить");

  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(search).toBeFocused();
});

test("the narrow drawer closes before focus returns to the header", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  await resize(desktop, page, 800, 760);
  const sidebar = page.locator("#sidebar");
  const toggle = page.getByRole("button", { name: "Список чатов", exact: true });
  await expect(sidebar).toBeHidden();
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(sidebar).toBeVisible();
  await expect(page.getByRole("button", { name: "Закрыть список чатов" })).toBeFocused();
  await page.evaluate(() => window.ide.openChat("Сетевой журнал"));
  const search = page.getByRole("button", { name: "Поиск", exact: true });
  await search.click();
  const dialog = page.getByRole("dialog");
  const query = dialog.getByRole("searchbox");
  await query.fill("журн");
  await dialog.getByRole("button", { name: "Сетевой журнал" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(sidebar).toBeHidden();
  await expect(toggle).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(sidebar).toBeHidden();
  await expect(toggle).toBeFocused();
});

test("search restores a visible control when resizing hides the opener", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  await resize(desktop, page, 801, 760);
  const search = page.getByRole("button", { name: "Поиск", exact: true });
  await search.click();
  await expect(page.getByRole("searchbox")).toBeFocused();
  await resize(desktop, page, 800, 760);
  await expect(page.locator("#sidebar")).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Список чатов", exact: true })).toBeFocused();
});

test("Shift+Tab keeps the focused search result clear of the dialog header", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  await resize(desktop, page, 1100, 550);
  await page.evaluate(async () => {
    for (let index = 1; index <= 40; index++) await window.ide.openChat(`Чат ${index}`);
  });
  await page.getByRole("button", { name: "Поиск", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("button", { name: "Чат 40", exact: true })).toBeAttached();
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("button", { name: "Закрыть" })).toBeFocused();
  for (let index = 40; index >= 27; index--) {
    await page.keyboard.press("Shift+Tab");
    const result = dialog.getByRole("button", { name: `Чат ${index}`, exact: true });
    await expect(result).toBeFocused();
    expect(
      await result.evaluate((element) => {
        const { x, y, width, height } = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      }),
    ).toBe(true);
  }
});

test("closing the upper React dialog restores focus inside the lower dialog", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  const output = await build({
    configFile: false,
    define: { "process.env.NODE_ENV": JSON.stringify("production") },
    build: {
      write: false,
      lib: {
        entry: resolve("tests/fixtures/dialog-stack.tsx"),
        name: "DialogStackTest",
        formats: ["iife"],
      },
    },
    oxc: { jsx: { runtime: "automatic" } },
  });
  if (!Array.isArray(output)) throw new Error("Expected bundled dialog fixture");
  const script = output[0]?.output.find((entry) => entry.type === "chunk");
  if (!script || script.type !== "chunk") throw new Error("Missing bundled dialog fixture");
  await page.evaluate(script.code);

  const lower = page.getByRole("dialog", { name: "Нижний диалог" });
  const upper = page.getByRole("dialog", { name: "Верхний диалог" });
  const opener = lower.getByRole("button", { name: "Открыть верхний" });
  await opener.click();
  await upper.getByRole("button", { name: "Удалить инициатор" }).click();
  await expect(page.getByText("Открыть верхний")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(upper).toHaveCount(0);
  await expect(lower.getByRole("textbox", { name: "Нижнее поле" })).toBeFocused();
});

test("a disappearing chat result returns focus to the search field", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  await resize(desktop, page, 1100, 550);
  const id = await page.evaluate(() => window.ide.openChat("Исчезающий чат"));
  await page.getByRole("button", { name: "Поиск", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const result = dialog.getByRole("button", { name: "Исчезающий чат" });
  await result.focus();
  await page.evaluate((id) => window.ide.closeChat(id), id);
  await expect(result).toHaveCount(0);
  await expect(dialog.getByRole("searchbox")).toBeFocused();
});

test("resizing moves focus from disappearing sidebar controls to the toggle", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  await resize(desktop, page, 801, 550);
  const toggle = page.getByRole("button", { name: "Список чатов", exact: true });
  await page.getByRole("button", { name: "Поиск", exact: true }).focus();
  await resize(desktop, page, 800, 550);
  await expect(toggle).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Закрыть список чатов" })).toBeFocused();
  await resize(desktop, page, 801, 550);
  await expect(toggle).toBeFocused();
});

test("physical KeyK opens search and holding Escape closes only the top layer", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  await resize(desktop, page, 800, 550);
  const toggle = page.getByRole("button", { name: "Список чатов", exact: true });
  await toggle.click();
  const sidebar = page.locator("#sidebar");
  await expect(sidebar).toBeVisible();
  const dialog = page.getByRole("dialog");
  const dispatchKey = (altKey: boolean) =>
    page.evaluate((altKey) => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "л",
          code: "KeyK",
          ctrlKey: true,
          altKey,
          bubbles: true,
          cancelable: true,
        }),
      );
    }, altKey);
  await dispatchKey(true);
  await expect(dialog).toHaveCount(0);
  await dispatchKey(false);
  await expect(dialog.getByRole("searchbox")).toBeFocused();
  await page.keyboard.down("Escape");
  await expect(dialog).toHaveCount(0);
  await page.keyboard.down("Escape");
  await page.keyboard.up("Escape");
  await expect(sidebar).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sidebar).toBeHidden();
  await expect(toggle).toBeFocused();
});

test("search uses 95vw on narrow windows and Send stays round", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  for (const width of [500, 320]) {
    await resize(desktop, page, width, 550);
    const send = page.getByRole("button", { name: "Отправить" });
    await expect(send).toHaveCSS("width", "34px");
    await expect(send).toHaveCSS("height", "34px");
    await expect(send).toHaveCSS("border-radius", "50%");
    await page.keyboard.press("Control+k");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toHaveCSS("width", `${0.95 * width}px`);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  }
});

for (const width of [1100, 800]) {
  test(`removing a focused sidebar chat restores focus at ${width}px`, async ({ desktop }) => {
    const page = await desktop.firstWindow();
    await resize(desktop, page, width, 550);
    if (width === 800) {
      await page.getByRole("button", { name: "Список чатов", exact: true }).click();
    }
    const id = await page.evaluate(() => window.ide.openChat("Закрываемый чат"));
    const chat = page.locator("#chats").getByRole("button", { name: "Закрываемый чат" });
    await chat.focus();
    await expect(chat).toBeFocused();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await page.evaluate((id) => window.ide.closeChat(id), id);
    await expect(chat).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Поиск", exact: true })).toBeFocused();
  });
}
