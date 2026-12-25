import { execFile } from "node:child_process";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { expect } from "@playwright/test";
import type {} from "../../src/renderer/platform/ide";
import { prod, stage } from "../fixtures/session";
import { privateDesktopEnv, test } from "./desktop-fixture";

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
  expect(bridge).toEqual({
    methods: [
      "auditEntries",
      "changePair",
      "closeChat",
      "compareFiles",
      "decideContainer",
      "decideTemplate",
      "developPrompt",
      "editPlugin",
      "exportLog",
      "interrupt",
      "listChats",
      "listPlugins",
      "loadArchive",
      "onChange",
      "openChat",
      "publishDraft",
      "readContainerLog",
      "readDraft",
      "replyFields",
      "replyPrompt",
      "requestChange",
      "requestCopy",
      "resume",
      "sendMessage",
      "setServers",
      "snapshot",
      "startDevelopment",
      "updateDraft",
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

  await page.evaluate((chatId) => window.ide.closeChat(chatId), id);
  expect((await page.evaluate(() => window.ide.snapshot())).chats).toEqual([]);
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
