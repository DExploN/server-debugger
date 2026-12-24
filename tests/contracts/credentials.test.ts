import { EventEmitter } from "node:events";
import type { IpcMainInvokeEvent, WebContents } from "electron";
import { expect, onTestFinished, test, vi } from "vitest";
import { DbExecutionFailure } from "../../src/application/db/driver";
import { sessionChannels } from "../../src/contracts/session";
import { registerIpc } from "../../src/main/ipc";
import { gate } from "../fixtures/gate";
import { leakSites } from "../fixtures/leaks";
import {
  destination,
  password,
  privateRow,
  secretRow,
  sqlFixture,
  username,
} from "../fixtures/sql";

const handlers = vi.hoisted(
  () => new Map<string, (event: IpcMainInvokeEvent, value: unknown) => unknown>(),
);
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: IpcMainInvokeEvent, value: unknown) => unknown) =>
      handlers.set(channel, fn),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

test("login reaches the bound adapter only after frame and destination checks", async () => {
  const opening = gate();
  const factory = vi.fn<import("../../src/host/db/credentials").DriverFactory>(() => ({
    execute: async () => ({ columns: [], rows: [] }),
  }));
  const f = await sqlFixture(factory, () => opening.wait());
  const url = "app://ide/index.html";
  const mainFrame = { url, parent: null, detached: false, isDestroyed: () => false };
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame,
    isDestroyed: () => false,
    getURL: () => url,
  });
  const dispose = registerIpc({
    webContents: webContents as unknown as WebContents,
    actions: f.session,
    readSession: () => f.session.snapshot(),
    onSessionChange: (callback) => f.session.onChange(callback),
    connectDb: f.connectDb,
  });
  onTestFinished(dispose);
  const invoke = (channel: string, data: object, senderFrame: unknown = mainFrame) =>
    handlers.get(channel)?.({ sender: webContents, senderFrame } as unknown as IpcMainInvokeEvent, {
      version: 1,
      ...data,
    });
  const offer = invoke(sessionChannels.bind, { attemptId: "attempt" }) as { pageToken: string };
  const { pageToken } = offer;
  expect(invoke(sessionChannels.confirm, { attemptId: "attempt", pageToken })).toEqual({
    ok: true,
  });
  const denied = { ok: false, code: "DENIED" };
  const login = (value: unknown) => invoke(sessionChannels.connectDb, { pageToken, login: value });
  expect(
    await invoke(
      sessionChannels.connectDb,
      { pageToken, login: f.login },
      { ...mainFrame, parent: mainFrame },
    ),
  ).toEqual(denied);
  for (const bad of [
    { ...f.login, port: 5432 },
    { ...f.login, service: "other" },
    { ...f.login, database: "other" },
    { ...f.login, engine: "mysql" },
    { ...f.login, serverId: "unknown" },
    { ...f.login, chatId: "unknown" },
  ])
    expect(await login(bad)).toEqual(denied);
  expect(f.openTunnel).not.toHaveBeenCalled();
  const pending = login(f.login);
  await opening.entered;
  expect(f.openTunnel).toHaveBeenCalledTimes(1);
  webContents.emit("render-process-gone");
  opening.release();
  expect(await pending).toEqual(denied);
  expect(f.close).toHaveBeenCalledTimes(1);
  expect(factory).not.toHaveBeenCalled();

  webContents.emit("did-frame-navigate", {}, url, 200, "OK", true);
  const next = invoke(sessionChannels.bind, { attemptId: "next" }) as { pageToken: string };
  expect(invoke(sessionChannels.confirm, { attemptId: "next", pageToken: next.pageToken })).toEqual(
    { ok: true },
  );
  const submitLogin = () =>
    invoke(sessionChannels.connectDb, { pageToken: next.pageToken, login: f.login });
  factory.mockImplementationOnce(() => {
    throw Object.assign(new Error(password), { code: "AUTH" });
  });
  const failed = await submitLogin();
  expect(leakSites({ failed }, [username, password])).toEqual([]);
  expect(failed).toEqual({ ok: false, code: "AUTH" });
  expect(f.close).toHaveBeenCalledTimes(2);

  const linked = await submitLogin();
  expect(factory).toHaveBeenCalledTimes(2);
  expect(
    leakSites(
      { adapterConnection: factory.mock.lastCall?.[0], adapterLogin: factory.mock.lastCall?.[1] },
      [username, password],
    ),
  ).toEqual(["adapterLogin"]);
  expect(
    leakSites({ linked, session: f.session.snapshot(), tunnelArgs: f.openTunnel.mock.calls }, [
      username,
      password,
    ]),
  ).toEqual([]);
  expect(linked).toEqual({ ok: true, value: "db:3" });
});

test("driver results and failures preserve disclosure modes and expose only fixed error codes", async () => {
  const codes = ["AUTH", "DB_UNREACHABLE", "PERMISSION", "QUERY"] as const;
  const execute = vi.fn(async (sql: string) => {
    const code = codes.find((item) => sql === "SELECT fail_" + item);
    if (code) {
      const status = code === "AUTH" || code === "DB_UNREACHABLE" ? "notSent" : "error";
      throw Object.assign(new DbExecutionFailure(status, code), {
        detail: password + privateRow + secretRow,
      });
    }
    return {
      columns: [
        { id: 1, heading: "value" },
        { id: 2, heading: password },
        { id: 3, heading: "private" },
        { id: 4, heading: "login" },
      ],
      rows: Array.from({ length: 3 }, (_, id) => ({
        id,
        cells: [
          { value: String(id), sources: ["public"] as const },
          { value: password, sources: ["public"] as const },
          {
            value: id === 0 ? secretRow : privateRow,
            sources: id === 0 ? (["secret"] as const) : (["private"] as const),
          },
          { value: "user=" + username, sources: ["public"] as const },
        ],
      })),
      truncated: true as const,
    };
  });
  const closeDriver = vi.fn(async () => {});
  const diagnostics = {
    error: vi.spyOn(console, "error").mockImplementation(() => {}),
    warn: vi.spyOn(console, "warn").mockImplementation(() => {}),
    log: vi.spyOn(console, "log").mockImplementation(() => {}),
  };
  onTestFinished(() => {
    for (const listener of Object.values(diagnostics)) listener.mockRestore();
  });
  const f = await sqlFixture((connection, credentials) => {
    expect(leakSites({ connection, deliveredLogin: credentials }, [username, password])).toEqual([
      "deliveredLogin",
    ]);
    expect(connection.endpoint).toEqual({ host: "127.0.0.1", port: 47999 });
    return { execute, close: closeDriver };
  });
  const connectionId = await f.connectDb(f.login);
  expect(leakSites({ tunnelArgs: f.openTunnel.mock.calls }, [username, password])).toEqual([]);
  expect(f.openTunnel).toHaveBeenCalledExactlyOnceWith(f.owner, destination);
  let index = 0;
  async function allow(mode: "agent" | "private" | "save", sql: string) {
    const call = f.queries.submitSql(f.owner, f.key(f.owner, "mode-" + index), {
      connectionId,
      delivery: mode,
      sql,
    });
    f.approval.decide((await f.prompt(index++)).id, { kind: "allow" });
    return call;
  }

  const agent = await allow("agent", "SELECT 1");
  const privateDto = await allow("private", "SELECT 2");
  const save = await allow("save", "SELECT 3");
  if (save.status === "denied" || save.result?.kind !== "reference")
    throw new Error("Missing saved dataset");
  const plugin = f.results.read(f.owner, save.result.resultId, { kind: "plugin" });
  const operator = f.results.read(f.owner, save.result.resultId, { kind: "operator" });
  const markers = [username, password, privateRow, secretRow];
  expect(leakSites({ operator }, markers)).toEqual(["operator"]);
  expect(leakSites({ operator }, [username, password, secretRow])).toEqual([]);

  const failed = [];
  for (const code of codes) {
    const reply = await allow("agent", "SELECT fail_" + code);
    failed.push(reply);
  }
  await allow("agent", "SELECT 1 -- " + password);
  await allow("agent", "SELECT '" + password + "'");
  const audit = await f.audit.entries({});
  const exportDto = await f.audit.entries({ chatId: f.owner.chatId });
  const report = exportDto.map(({ text, status }) => `${status} ${text}`).join("\n");
  expect(
    leakSites(
      {
        agent,
        plugin,
        privateDto,
        save,
        failed,
        audit,
        exportDto,
        report,
        diagnostics: Object.values(diagnostics).map(({ mock }) => mock.calls),
      },
      markers,
    ),
  ).toEqual([]);
  expect(agent).toEqual({
    status: "ok",
    result: { kind: "data", rows: [["0"], ["1"]], columnIds: [1], truncated: true },
  });
  expect(privateDto).toEqual({
    status: "ok",
    result: { kind: "status", mode: "private", truncated: true },
  });
  expect(save).toMatchObject({
    status: "ok",
    result: { kind: "reference", mode: "save", rowCount: 3, truncated: true },
  });
  expect(plugin).toEqual({ kind: "data", rows: [["0"], ["1"]], columnIds: [1], truncated: true });
  expect(report.split("\n").slice(0, 3)).toEqual(["ok SELECT 1", "ok SELECT 2", "ok SELECT 3"]);
  expect(
    audit
      .slice(0, 3)
      .map((entry) => entry.type === "SQL" && [entry.mode, entry.rowCount, entry.truncated]),
  ).toEqual([
    ["agent", 3, true],
    ["private", 3, true],
    ["save", 3, true],
  ]);
  expect(failed).toEqual([
    { status: "notSent", reason: "AUTH" },
    { status: "notSent", reason: "DB_UNREACHABLE" },
    { status: "error", reason: "PERMISSION" },
    { status: "error", reason: "QUERY" },
  ]);
  expect(audit.slice(-2).every((entry) => entry.text === undefined)).toBe(true);
  await f.session.closeChat(f.owner.chatId);
  expect(closeDriver).toHaveBeenCalledTimes(1);
  expect(f.results.read(f.owner, save.result.resultId, { kind: "plugin" })).toEqual({
    kind: "denied",
    code: "DENIED",
  });
});
