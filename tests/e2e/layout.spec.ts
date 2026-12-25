import { expect } from "@playwright/test";
import type {} from "../../src/renderer/platform/ide";
import { test } from "./desktop-fixture";

test("physical KeyK opens search and holding Escape closes only the top layer", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  await desktop.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(800, 550);
  });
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
