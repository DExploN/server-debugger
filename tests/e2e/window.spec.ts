import { execFile } from "node:child_process";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect } from "@playwright/test";
import type { SessionView } from "../../src/contracts/session";
import type {} from "../../src/renderer/platform/ide";
import { prod, stage } from "../fixtures/session";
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
  expect(bridge).toEqual({
    methods: ["closeChat", "decideContainer", "onChange", "openChat", "setServers", "snapshot"],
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
});

test("delivers session changes and releases subscriptions and resources on window close", async ({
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

  const chatIds = await page.evaluate(() =>
    Promise.all([window.ide.openChat("A"), window.ide.openChat("B")]),
  );
  await desktop.evaluate((_, [a, b]) => {
    desktopTest.ownResource(a, "resource A");
    desktopTest.ownResource(b, "resource B");
  }, chatIds);
  expect(await desktop.evaluate(() => desktopTest.resources())).toEqual({
    live: ["resource A", "resource B"],
    released: [],
  });

  await desktop.evaluate(async ({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) throw new Error("Missing IDE window");
    const closed = new Promise<void>((resolve) => win.once("closed", resolve));
    win.close();
    await closed;
    await desktopTest.waitForClosedSession();
  });
  expect(await desktop.evaluate(() => desktopTest.listenerCount())).toBe(0);
  expect(await desktop.evaluate(() => desktopTest.resources())).toEqual({
    live: [],
    released: ["resource A", "resource B"],
  });
});

test("updates chat access through the bridge and preserves it across view changes", async ({
  desktop,
}) => {
  const page = await desktop.firstWindow();
  const id = await page.evaluate(() => window.ide.openChat("Diagnostics"));
  const chat = { id, title: "Diagnostics", serverIds: [], containerRequests: [] };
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
      await page.reload();
      expect(await snapshot()).toEqual(pending);
      await page.evaluate(
        (requestId) => window.ide.decideContainer(requestId, true),
        request.requestId,
      );
    })(),
  ]);
  expect(decision).toBe(true);
  expect((await page.evaluate(() => window.ide.snapshot())).chats).toEqual([assigned]);

  await page.evaluate((chatId) => window.ide.closeChat(chatId), id);
  expect((await page.evaluate(() => window.ide.snapshot())).chats).toEqual([]);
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
  let firstSessionId: string;
  try {
    const page = await desktop.firstWindow();
    await expect(page).toHaveURL("app://ide/index.html");
    await expect(page.getByRole("heading", { name: "Server Debugger" })).toBeVisible();
    const snapshot = await page.evaluate(() => window.ide.snapshot());
    expect(snapshot).toEqual({ sessionId: expect.any(String), revision: 0, chats: [] });
    firstSessionId = snapshot.sessionId;
    expect(firstSessionId).not.toBe("");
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

  const secondProfile = join(dirname(profile), "second-profile");
  await mkdir(secondProfile, { mode: 0o700 });
  const restarted = await launchDesktop(secondProfile, "index");
  try {
    const page = await restarted.firstWindow();
    const snapshot = await page.evaluate(() => window.ide.snapshot());
    expect(snapshot).toEqual({ sessionId: expect.any(String), revision: 0, chats: [] });
    expect(snapshot.sessionId).not.toBe(firstSessionId);
  } finally {
    await restarted.close();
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
