import { access, readFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { _electron, test as base } from "@playwright/test";
import type { ElectronApplication, Page, TestInfo } from "@playwright/test";

export type TestProfileDir = string;

async function requireDesktopContainer(): Promise<void> {
  if (process.env.SD_E2E_CONTAINER !== "1") {
    throw new Error("Run Electron E2E tests in the isolated desktop container");
  }
  await access("/.dockerenv");
}

export async function privateDesktopEnv(profile: TestProfileDir): Promise<Record<string, string>> {
  const home = join(dirname(profile), "home");
  const cache = join(home, "cache");
  const runtime = join(home, "runtime");
  await mkdir(cache, { recursive: true, mode: 0o700 });
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  return {
    ...(process.env.PATH && { PATH: process.env.PATH }),
    ...(process.env.DISPLAY && { DISPLAY: process.env.DISPLAY }),
    ...(process.env.XAUTHORITY && { XAUTHORITY: process.env.XAUTHORITY }),
    HOME: home,
    XDG_CACHE_HOME: cache,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_STATE_HOME: join(home, "state"),
    XDG_RUNTIME_DIR: runtime,
    SD_PROFILE: profile,
  };
}

export async function launchDesktop(
  profile: TestProfileDir,
  entry = "desktop-main",
): Promise<ElectronApplication> {
  await requireDesktopContainer();
  const electronDir = process.env.ELECTRON_OVERRIDE_DIST_PATH;
  if (!electronDir)
    throw new Error("Set ELECTRON_OVERRIDE_DIST_PATH to the test Electron distribution");

  const env = await privateDesktopEnv(profile);
  const cache = join(profile, "cache");
  await mkdir(cache, { mode: 0o700 });
  return _electron.launch({
    executablePath: resolve(electronDir, "electron"),
    chromiumSandbox: false,
    args: [resolve(process.env.SD_OUT ?? ".", "dist", "main", `${entry}.cjs`)],
    env: { ...env, XDG_CACHE_HOME: cache, MESA_SHADER_CACHE_DIR: cache },
  });
}

async function measureFixture<T>(info: TestInfo, name: string, work: () => Promise<T>): Promise<T> {
  const started = performance.now();
  try {
    return await work();
  } finally {
    if (process.env.SD_TEST_CHECK === "1") {
      info.annotations.push({
        type: `fixture: ${name}`,
        description: String(performance.now() - started),
      });
    }
  }
}

export const test = base.extend<{ profile: TestProfileDir; desktop: ElectronApplication }>({
  // oxlint-disable-next-line eslint/no-empty-pattern -- Playwright requires a destructured fixture parameter.
  profile: async ({}, provide, info) => {
    await requireDesktopContainer();
    const root = await mkdtemp(join(tmpdir(), "server-debugger-e2e-"));
    const profile = join(root, "profile");
    try {
      await measureFixture(info, "create profile", () => mkdir(profile, { mode: 0o700 }));
      await provide(profile);
    } finally {
      await measureFixture(info, "remove profile", () =>
        rm(root, { recursive: true, force: true }),
      );
    }
  },
  desktop: async ({ profile }, provide, info) => {
    const desktop = await measureFixture(info, "launch Electron", () => launchDesktop(profile));
    try {
      await provide(desktop);
    } finally {
      await measureFixture(info, "close Electron", () => desktop.close());
    }
  },
});

export async function mockupWindow(desktop: ElectronApplication): Promise<Page> {
  const files = await Promise.all(
    ["index.html", "chat.html", "audit.js"].map(async (name) => ({
      name,
      body: await readFile(join("mockups", name), "utf8"),
    })),
  );
  const opened = desktop.waitForEvent("window");
  await desktop.evaluate(async ({ BrowserWindow, session }, files) => {
    const reference = session.fromPartition("visual-reference");
    const documents = new Map(files.map(({ name, body }) => [`app://reference/${name}`, body]));
    reference.webRequest.onBeforeRequest(({ url }, reply) =>
      reply({ cancel: !documents.has(url) }),
    );
    reference.protocol.handle("app", (request) => {
      const body = documents.get(request.url);
      return new Response(body, {
        status: body === undefined ? 404 : 200,
        headers: {
          "Content-Type": request.url.endsWith(".js")
            ? "text/javascript; charset=utf-8"
            : "text/html; charset=utf-8",
          "Content-Security-Policy":
            "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
        },
      });
    });
    reference.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
    const win = new BrowserWindow({
      show: true,
      webPreferences: {
        session: reference,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    await win.loadURL("app://reference/index.html");
  }, files);
  const page = await opened;
  await page.waitForURL("app://reference/chat.html");
  return page;
}
