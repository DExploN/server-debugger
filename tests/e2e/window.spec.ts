import { execFile } from "node:child_process";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect } from "@playwright/test";
import type { SessionView } from "../../src/contracts/session";
import type {} from "../../src/renderer/platform/ide";
import { launchDesktop, privateDesktopEnv, test } from "./desktop-fixture";

const initial: SessionView = { sessionId: "local", revision: 0, chats: [] };

test("exposes only the session bridge and blocks reading a file outside the document", async ({
  desktop,
  profile,
}) => {
  const page = await desktop.firstWindow();
  await expect(page).toHaveURL("app://ide/index.html");
  await expect(page.getByRole("heading", { name: "Server Debugger" })).toBeVisible();
  expect(await page.evaluate(() => window.ide.snapshot())).toEqual(initial);

  const bridge = await page.evaluate(() => {
    const ide = window.ide;
    return {
      methods: Object.keys(ide).sort(),
      require: typeof Reflect.get(window, "require"),
    };
  });
  expect(bridge).toEqual({ methods: ["onChange", "snapshot"], require: "undefined" });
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
});

test("delivers session changes and releases the subscription when the window closes", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  await page.evaluate(() => {
    window.ide.onChange(() => {
      document.documentElement.dataset.sessionChanged = "true";
    });
  });

  await expect.poll(() => desktop.evaluate(() => desktopTest.listenerCount())).toBe(1);
  await desktop.evaluate(() => desktopTest.emitChange());
  await expect(page.locator("html")).toHaveAttribute("data-session-changed", "true");

  await desktop.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.close();
  });
  await expect.poll(() => desktop.evaluate(() => desktopTest.listenerCount())).toBe(0);
});

test("discards a snapshot held across reload and reads from the new document", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  await desktop.evaluate(() => desktopTest.waitForFirstRead());
  expect(await page.evaluate(() => window.ide.snapshot())).toEqual(initial);
  await desktop.evaluate(() => desktopTest.holdNextRead());
  const pending = page
    .evaluate(() => window.ide.snapshot())
    .then(
      (snapshot) => ({ snapshot }),
      (error: unknown) => ({ error }),
    );

  try {
    await desktop.evaluate(() => desktopTest.waitForHeldRead());
    await page.reload();
    expect(await pending).toEqual({
      error: expect.objectContaining({
        message: expect.stringMatching(/Execution context was destroyed/),
      }),
    });
    expect(await page.evaluate(() => window.ide.snapshot())).toEqual(initial);
  } finally {
    await desktop.evaluate(() => desktopTest.releaseRead());
  }
  expect(await page.evaluate(() => window.ide.snapshot())).toEqual(initial);
});

test("starts the built product with an isolated profile", async ({ profile }) => {
  const desktop = await launchDesktop(profile, "index");
  try {
    const page = await desktop.firstWindow();
    await expect(page).toHaveURL("app://ide/index.html");
    await expect(page.getByRole("heading", { name: "Server Debugger" })).toBeVisible();
    expect(await page.evaluate(() => window.ide.snapshot())).toEqual(initial);
    expect(await desktop.evaluate(({ app }) => app.getPath("userData"))).toBe(profile);
    const cache = await desktop.evaluate(({ app }) => {
      // Electron supports this path at runtime, but its app.getPath types omit it.
      const desktopApp = app as typeof app & { getPath(name: "cache"): string };
      return desktopApp.getPath("cache");
    });
    expect.soft(isAbsolute(cache)).toBe(true);
    expect.soft(relative(profile, cache)).not.toMatch(/^(?:\.\.(?:\/|$)|\/)/);
  } finally {
    await desktop.close();
  }
  expect(await readdir(join(dirname(profile), "home", "cache"))).toEqual([]);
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
