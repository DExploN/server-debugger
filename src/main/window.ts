import { app, BrowserWindow, protocol, session } from "electron";
import { realpathSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { env } from "node:process";

const origin = "app://ide";
const documentUrl = `${origin}/index.html`;
const rendererDir = join(__dirname, "../renderer");
const preload = join(__dirname, "../preload/index.cjs");
const csp =
  "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; " +
  "object-src 'none'; frame-ancestors 'none'; form-action 'none'";

let prepared = false;
let installed = false;

function isDesktopDocument(url: string): boolean {
  return url === documentUrl || url.startsWith(documentUrl + "#");
}

export function prepareDesktop(): void {
  if (app.isReady()) throw new Error("prepareDesktop must run before Electron is ready");
  if (prepared) return;

  const configured = env.SD_PROFILE;
  if (!configured || !isAbsolute(configured)) {
    throw new Error("SD_PROFILE must name an absolute, existing private directory");
  }
  const profile = realpathSync(configured);
  const info = statSync(profile);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) {
    throw new Error("SD_PROFILE must be a directory owned by the current user with mode 0700");
  }

  app.setPath("appData", profile);
  app.setPath("userData", profile);
  app.setPath("sessionData", profile);
  app.setPath("cache", profile);
  app.setPath("crashDumps", profile);
  app.setAppLogsPath(profile);
  app.commandLine.appendSwitch("disk-cache-dir", profile);
  protocol.registerSchemesAsPrivileged([
    { scheme: "app", privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ]);
  prepared = true;
}

function installDesktopSession(): void {
  const graph: unknown = JSON.parse(readFileSync(join(rendererDir, "graph.json"), "utf8"));
  if (
    typeof graph !== "object" ||
    graph === null ||
    !("chunks" in graph) ||
    !Array.isArray(graph.chunks) ||
    !("styles" in graph) ||
    !Array.isArray(graph.styles)
  ) {
    throw new Error("Invalid renderer build graph");
  }

  const resources = new Map([
    [documentUrl, { file: "index.html", type: "text/html; charset=utf-8" }],
  ]);
  for (const chunk of graph.chunks as unknown[]) {
    if (
      typeof chunk !== "object" ||
      chunk === null ||
      !("file" in chunk) ||
      typeof chunk.file !== "string" ||
      !/^assets\/[\w-]+\.m?js$/.test(chunk.file)
    ) {
      throw new Error("Invalid resource in renderer build graph");
    }
    resources.set(`${origin}/${chunk.file}`, {
      file: chunk.file,
      type: "text/javascript; charset=utf-8",
    });
  }

  for (const file of graph.styles as unknown[]) {
    if (typeof file !== "string" || !/^assets\/[\w-]+\.css$/.test(file)) {
      throw new Error("Invalid stylesheet in renderer build graph");
    }
    resources.set(`${origin}/${file}`, { file, type: "text/css; charset=utf-8" });
  }

  const desktopSession = session.defaultSession;
  desktopSession.protocol.handle("app", async (request) => {
    const resource = resources.get(isDesktopDocument(request.url) ? documentUrl : request.url);
    if (!resource || request.method !== "GET") return new Response(null, { status: 404 });

    const content = await readFile(join(rendererDir, resource.file));
    return new Response(content, {
      headers: {
        "Content-Type": resource.type,
        "Content-Security-Policy": csp,
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
  desktopSession.webRequest.onBeforeRequest((request, respond) => {
    const type = resources.get(request.url)?.type;
    const allowed =
      request.resourceType === "mainFrame"
        ? isDesktopDocument(request.url)
        : (request.resourceType === "script" && type === "text/javascript; charset=utf-8") ||
          (request.resourceType === "stylesheet" && type === "text/css; charset=utf-8");
    respond({ cancel: !allowed });
  });
  desktopSession.setPermissionCheckHandler(() => false);
  desktopSession.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  desktopSession.setDevicePermissionHandler(() => false);
  desktopSession.on("will-download", (event) => event.preventDefault());
}

export function guardQuit(win: BrowserWindow) {
  function beforeQuit(event: Electron.Event) {
    event.preventDefault();
    if (!win.isDestroyed()) win.close();
  }
  app.on("before-quit", beforeQuit);
  return () => app.off("before-quit", beforeQuit);
}

export function openWindow(): BrowserWindow {
  if (!prepared || !app.isReady()) {
    throw new Error("Call prepareDesktop before ready and openWindow after ready");
  }
  if (!installed) {
    installDesktopSession();
    installed = true;
  }

  const win = new BrowserWindow({
    webPreferences: {
      preload,
      sandbox: true,
      contextIsolation: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webviewTag: false,
    },
  });
  const loadURL = win.loadURL.bind(win);
  win.loadURL = (url, options) => {
    if (!isDesktopDocument(url)) {
      return Promise.reject(new Error("Unexpected desktop document URL"));
    }
    return loadURL(url, options);
  };
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-frame-navigate", (event) => {
    if (!event.isMainFrame || !isDesktopDocument(event.url)) event.preventDefault();
  });
  win.webContents.on("will-redirect", (event) => event.preventDefault());
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());
  return win;
}
