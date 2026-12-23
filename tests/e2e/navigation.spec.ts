import { expect } from "@playwright/test";
import type {} from "../../src/renderer/platform/ide";
import { test } from "./desktop-fixture";

const initial = { sessionId: "local", revision: 0, chats: [] };

test("reloads the IDE with a fragment in its URL", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  await page.evaluate(() => {
    location.hash = "section";
  });
  await expect(page).toHaveURL("app://ide/index.html#section");
  expect(await page.evaluate(() => window.ide.snapshot())).toEqual(initial);

  await page.reload();
  await expect(page).toHaveURL("app://ide/index.html#section");
  await expect(page.getByRole("heading", { name: "Server Debugger" })).toBeVisible();
  expect(await page.evaluate(() => window.ide.snapshot())).toEqual(initial);
});

test("restores the surviving document after stopping two reloads", async ({ desktop }) => {
  const page = await desktop.firstWindow();
  await page.waitForLoadState("load");
  await page.evaluate(() => {
    document.documentElement.dataset.originalDocument = "true";
    window.ide.onChange(() => {
      document.documentElement.dataset.changed = "true";
    });
  });
  await expect.poll(() => desktop.evaluate(() => desktopTest.listenerCount())).toBe(1);

  await desktop.evaluate(async ({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0]?.webContents;
    if (!contents) throw new Error("Missing IDE window");
    const stopped = new Promise<void>((resolve) => contents.once("did-stop-loading", resolve));
    contents.reload();
    contents.reload();
    contents.stop();
    await stopped;
  });

  await expect(page.locator("html")).toHaveAttribute("data-original-document", "true");
  await expect.poll(() => desktop.evaluate(() => desktopTest.listenerCount())).toBe(1);
  expect(await page.evaluate(() => window.ide.snapshot())).toEqual(initial);

  await page.evaluate(() => {
    delete document.documentElement.dataset.changed;
  });
  await desktop.evaluate(() => desktopTest.emitChange());
  await expect(page.locator("html")).toHaveAttribute("data-changed", "true");
});

test("restores the session bridge when the same document returns to the trusted route", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  await page.evaluate(() => {
    window.ide.onChange(() => {
      document.documentElement.dataset.changed = "true";
    });
  });
  expect(await page.evaluate(() => window.ide.snapshot())).toEqual(initial);
  await expect.poll(() => desktop.evaluate(() => desktopTest.listenerCount())).toBe(1);

  await page.evaluate(() => {
    document.documentElement.dataset.originalDocument = "true";
    history.pushState(null, "", "/away");
  });
  await expect(page).toHaveURL("app://ide/away");
  await expect.poll(() => desktop.evaluate(() => desktopTest.listenerCount())).toBe(0);
  await expect(page.evaluate(() => window.ide.snapshot())).rejects.toThrow(
    "Unable to read the session snapshot",
  );

  await page.evaluate(() => {
    history.replaceState(null, "", "/index.html");
  });
  await expect(page).toHaveURL("app://ide/index.html");
  await expect(page.locator("html")).toHaveAttribute("data-original-document", "true");
  await expect.poll(() => desktop.evaluate(() => desktopTest.listenerCount())).toBe(1);
  expect(await page.evaluate(() => window.ide.snapshot())).toEqual(initial);
});
