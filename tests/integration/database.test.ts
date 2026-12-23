import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { DbTarget, Tunnel } from "../../src/application/db/connections";
import pg from "pg";
import type { DriverFactory } from "../../src/host/db/credentials";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import {
  clickhouseExtraCases,
  databaseCases as cases,
  n,
  statementsFor,
} from "../environment/db/cases.mjs";

const source = new URL("../../src/", import.meta.url).href;
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(
      (context.parentURL === import.meta.url || context.parentURL?.startsWith(source)) &&
        /^\.\.?\//.test(specifier) &&
        !/\.[a-z]+$/i.test(specifier)
        ? `${specifier}.ts`
        : specifier,
      context,
    );
  },
});
const [
  { createApproval },
  { createConnections },
  { createSqlQueries },
  { createCatalog },
  { createToolInvoker },
  { createResults },
  { createSession },
  { parseManifest },
  { openAudit },
  { createDbLogin },
  { clickhouse },
  { postgres },
  { readPluginManifest },
  { openSsh, prepareSshDiagnostics },
  { createTargetResolver },
  { createTunnelAdapter },
] = await Promise.all([
  import("../../src/application/approval"),
  import("../../src/application/db/connections"),
  import("../../src/application/db/query"),
  import("../../src/application/plugins/catalog"),
  import("../../src/application/plugins/invoke"),
  import("../../src/application/results"),
  import("../../src/application/session"),
  import("../../src/contracts/plugin"),
  import("../../src/host/audit/jsonl"),
  import("../../src/host/db/credentials"),
  import("../../src/host/db/clickhouse"),
  import("../../src/host/db/postgres"),
  import("../../src/host/plugins/read"),
  import("../../src/host/ssh/client"),
  import("../../src/host/ssh/target"),
  import("../../src/host/ssh/tunnel"),
]).finally(() => hook.deregister());

type Engine = "postgres" | "mysql" | "mariadb" | "clickhouse";

const server = { id: "server-1", alias: "test-prod" };
const postgresTarget: DbTarget = {
  serverId: server.id,
  engine: "postgres",
  service: "postgres",
  port: 5432,
  database: "shop",
};
const publicCases = new Set(["delivery", "exact", "read", "utf8Delivery"]);

async function checkpoint(name: string, phase: string) {
  const prefix = `/output/db-${name}-${phase}`;
  await writeFile(`${prefix}.ready`, "");
  const deadline = Date.now() + 12_000;
  do {
    if (
      await access(`${prefix}.go`).then(
        () => true,
        () => false,
      )
    )
      return;
    await delay(40);
  } while (Date.now() < deadline);
  throw new Error("Database checkpoint did not finish");
}

const engines = {
  postgres: { target: postgresTarget, driver: postgres },
  clickhouse: {
    target: { ...postgresTarget, engine: "clickhouse", service: "clickhouse", port: 8123 },
    driver: clickhouse,
  },
} satisfies Partial<Record<Engine, { target: DbTarget; driver: typeof postgres }>>;

async function fixture(t: TestContext, engine: keyof typeof engines, name: string) {
  const { target, driver } = engines[engine];
  const session = createSession([server], "database");
  const directory = await mkdtemp(join(tmpdir(), "sd-db-"));
  const chatId = session.openChat("Database scenario");
  session.setServers(chatId, [server.id]);
  const scope = session.scope(chatId);
  const resolveTarget = createTargetResolver({
    profile: { directory: "/home/node/.ssh", configFile: "config", targets: [server] },
    sshPath: "/usr/bin/ssh",
    session,
  });
  const openTunnel = createTunnelAdapter({ session, resolveTarget, targets: [target] });
  const tunnels: Tunnel[] = [];
  const connections = createConnections(session, async (scope, target) => {
    const tunnel = await openTunnel(scope, target);
    tunnels.push(tunnel);
    return tunnel;
  });
  let executeStarts = 0;
  const readStats: { driverRows: number; lookaheadRows: number }[] = [];
  const factory: DriverFactory = (connection, credentials) => {
    const instance = driver(connection, credentials, (stats) => readStats.push(stats));
    return {
      close: () => instance.close?.() ?? Promise.resolve(),
      async execute(sql, limits) {
        executeStarts++;
        const result = await instance.execute(sql, {
          ...limits,
          maxRows: name === "delivery" || name === "utf8Delivery" ? n + 2 : n,
          maxBytes: name === "utf8" ? 13 : name === "utf8Exact" ? 14 : limits.maxBytes,
          timeoutMs: name === "timeout" || name === "partialTimeout" ? 1500 : limits.timeoutMs,
        });
        // The ordered integers are synthetic public fixtures. Credential
        // filtering and the standard delivery pipeline still run afterwards.
        if (!publicCases.has(name)) return result;
        return {
          ...result,
          rows: result.rows.map((row) => ({
            ...row,
            cells: row.cells.map((cell) => ({ ...cell, sources: ["public"] as const })),
          })),
        };
      },
    };
  };
  const connectDb = createDbLogin({
    session,
    connections,
    targets: [target],
    drivers: { [engine]: factory },
  });
  const password = process.env.SD_DB_PASSWORD;
  if (!password) throw new Error("Missing generated fixture login");
  function disclosure(channel: "REPLY" | "APPROVAL" | "AUDIT") {
    const code = `DB_${channel}_DISCLOSURE`;
    return Object.assign(new Error(code), { code });
  }
  function checked<T>(value: T, channel: "REPLY" | "APPROVAL" | "AUDIT"): T {
    if (JSON.stringify(value)?.includes(password!)) throw disclosure(channel);
    return value;
  }
  t.after(async () => {
    try {
      await session.close();
      const journal = await readFile(
        join(directory, "logs", "database", chatId, server.id + ".jsonl"),
        "utf8",
      ).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return "";
      });
      if (journal.includes(password)) throw disclosure("AUDIT");
    } finally {
      await rm(directory, { recursive: true });
    }
  });
  const login = () =>
    connectDb({
      chatId,
      serverId: target.serverId,
      engine,
      database: target.database,
      username:
        name === "readonly"
          ? "strict_reader"
          : name === "missingUser"
            ? "user_inspector"
            : "reader",
      password: name === "auth" ? `wrong-${password}` : password,
    });
  const catalog = createCatalog(parseManifest);
  const manifest = await readPluginManifest(process.cwd(), "sql-exec");
  assert.equal(catalog.register(manifest).code, "OK");
  const tool = catalog.describe(scope, "sql-exec");
  assert.ok(tool);

  let nextPrompt = Promise.withResolvers<ApprovalPrompt>();
  let promptCount = 0;
  const approval = createApproval({
    current: (scope) => session.current(scope),
    binding: (plan) => ({ documentId: 1, routeRevision: plan.scope.generation }),
    evaluate: ({ action }) => (action.kind === "sql" ? "confirm" : "deny"),
    revise: () => undefined,
    publish(prompt) {
      promptCount++;
      nextPrompt.resolve(prompt);
    },
    maxPending: 4,
    timeoutMs: 5_000,
  });
  const audit = await openAudit(directory, {
    sessionId: scope.sessionId,
    now: Date.now,
    maxValueBytes: 4096,
    describe: ({ action }) => ({
      chat: "Database scenario",
      target: server.id,
      ...(action.kind === "sql" &&
        action.text === statementsFor(engine).edited && {
          text: { value: action.text, sources: ["public"] },
        }),
    }),
  });
  const results = createResults(session, {
    maxRows: n,
    maxValueBytes: name === "utf8Delivery" ? 5 : 4096,
  });
  const queries = createSqlQueries({
    session,
    catalog,
    connections,
    results,
    approval,
    audit,
    maxPending: 4,
    authorizeReplay: (scope, key) =>
      key.sessionId === scope.sessionId && key.chatId === scope.chatId,
  });
  const invokeTool = createToolInvoker(
    catalog,
    async () => {
      throw new Error("Unexpected tool");
    },
    { query: (scope, call) => queries.query(scope, call) },
  );
  function invoke(connectionId: string, sql: string, callId = "query") {
    return invokeTool(scope, {
      toolId: tool!.id,
      revision: tool!.revision,
      key: {
        sessionId: scope.sessionId,
        chatId,
        profileId: "fixture",
        dialogId: "db",
        turnId: "1",
        callId,
      },
      args: { connectionId, sql },
    }).then((reply) => checked(reply, "REPLY"));
  }
  async function prompt(sql: string) {
    const pending = nextPrompt;
    const prompt = await Promise.race([
      pending.promise,
      delay(4_000, undefined, { ref: false }).then(() => {
        throw new Error("Missing SQL prompt");
      }),
    ]);
    nextPrompt = Promise.withResolvers<ApprovalPrompt>();
    checked(prompt, "APPROVAL");
    assert.equal(prompt.text, sql);
    assert.equal(prompt.action.kind, "sql");
    return prompt;
  }
  async function hostname() {
    const pinned = await resolveTarget(scope, server.id);
    try {
      return await openSsh(
        pinned,
        "/usr/bin/hostname",
        await prepareSshDiagnostics(),
        undefined,
        scope.signal,
      );
    } finally {
      await pinned.release();
    }
  }
  return {
    session,
    chatId,
    scope,
    tunnels,
    readStats,
    login,
    invoke,
    prompt,
    approval,
    entries: async () => checked(await audit.entries({}), "AUDIT"),
    results,
    hostname,
    executeStarts: () => executeStarts,
    promptCount: () => promptCount,
  };
}

export async function databaseCases(engine: keyof typeof engines): Promise<void> {
  const name = process.env.SD_DB_CASE;
  assert.ok(
    name &&
      (cases.includes(name) ||
        ["down", "downLive", "observer"].includes(name) ||
        (engine === "clickhouse" && clickhouseExtraCases.includes(name))),
    "Invalid database case",
  );
  await test(`${engine} reader over tunnel: ${name}`, { timeout: 25_000 }, async (t) => {
    if (engine === "postgres" && name === "control") process.env.PGSSLNEGOTIATION = "direct";
    await scenario(t, engine, name);
    if (name !== "down" && name !== "downLive") await checkpoint(name, "checked");
  });
}

async function scenario(t: TestContext, engine: keyof typeof engines, name: string) {
  const statements = statementsFor(engine);
  const f = await fixture(t, engine, name);
  if (name === "down") {
    await assert.rejects(f.login(), { message: "DB_UNREACHABLE" });
    const hostname = await f.hostname();
    assert.ok(hostname.status === "exited" && hostname.code === 0);
    assert.equal(f.promptCount(), 0);
    return;
  }

  const connectionId = await f.login();
  if (name === "observer") {
    const endpoint = f.tunnels[0]?.endpoint;
    assert.ok(endpoint);
    if (engine === "postgres") {
      const client = new pg.Client({
        ...endpoint,
        user: "reader",
        password: process.env.SD_DB_PASSWORD,
        database: "shop",
        application_name: "server-debugger",
        ssl: false,
      });
      try {
        await client.connect();
        assert.equal((await client.query(statements.observerStatement)).rowCount, 1);
      } finally {
        await client.end();
      }
      return;
    }
    const target = engines[engine].target;
    const client = engines[engine].driver(
      { id: connectionId, target, endpoint },
      { username: "reader", password: process.env.SD_DB_PASSWORD! },
    );
    try {
      const response = await client.execute(statements.observerStatement, {
        maxRows: 1,
        maxBytes: 100,
        timeoutMs: 3000,
      });
      assert.equal(response.rows.length, 1);
    } finally {
      await client.close?.();
    }
    return;
  }
  if (name === "downLive") {
    const before = f.invoke(connectionId, statements.liveControl, "live-control");
    f.approval.decide((await f.prompt(statements.liveControl)).id, { kind: "allow" });
    assert.equal((await before).status, "ok");
    await checkpoint(name, "active");
    const after = f.invoke(connectionId, statements.liveDown, "live-down");
    f.approval.decide((await f.prompt(statements.liveDown)).id, { kind: "allow" });
    assert.deepEqual(await after, { status: "notSent", reason: "DB_UNREACHABLE" });
    assert.deepEqual(await f.invoke(connectionId, statements.liveDown, "live-down"), {
      status: "notSent",
    });
    assert.equal(f.executeStarts(), 2);
    assert.equal((await f.entries()).length, 1);
    const hostname = await f.hostname();
    assert.ok(hostname.status === "exited" && hostname.code === 0);
    return;
  }
  const sql = statements[name === "edited" ? "original" : (name as keyof typeof statements)];
  if (name === "broken") {
    await f.tunnels[0]?.close();
    assert.deepEqual(await f.invoke(connectionId, sql), { status: "notSent", reason: "TUNNEL" });
    assert.equal(f.promptCount(), 0);
    assert.deepEqual(await f.entries(), []);
    return;
  }

  const pending = f.invoke(connectionId, sql);
  let prompt = await f.prompt(sql);
  assert.equal(prompt.delivery, "private");
  assert.equal(f.executeStarts(), 0);
  assert.deepEqual(await f.entries(), []);
  if (name === "activeClose") {
    f.approval.decide(prompt.id, { kind: "allow" });
    await checkpoint(name, "active");
    const revokedAt = performance.now();
    await f.session.closeChat(f.chatId);
    assert.equal((await pending).status, "unknown");
    assert.ok(performance.now() - revokedAt < 4_000, "Close waited for the original query");
    assert.equal((await f.entries())[0]?.status, "unknown");
    assert.equal(f.executeStarts(), 1);
    assert.deepEqual(await f.invoke(connectionId, sql), { status: "denied", code: "DENIED" });
    return;
  }
  if (name === "closing") {
    await f.session.closeChat(f.chatId);
    assert.throws(() => f.approval.decide(prompt.id, { kind: "allow" }));
    assert.deepEqual(await pending, { status: "denied" });
    assert.deepEqual(await f.invoke(connectionId, sql), { status: "denied", code: "DENIED" });
    assert.deepEqual(
      f.tunnels.map(({ closed }) => closed),
      [true],
    );
    assert.deepEqual(await f.entries(), []);
    return;
  }
  if (name === "cancelled") {
    f.approval.decide(prompt.id, { kind: "deny" });
    assert.deepEqual(await pending, { status: "denied" });
    assert.deepEqual(await f.entries(), []);
    assert.equal(f.executeStarts(), 0);
    return;
  }

  const delivery = publicCases.has(name) ? "agent" : "save";
  const submitted = name === "edited" ? statements.edited : sql;
  const duplicate = f.invoke(connectionId, sql);
  f.approval.decide(prompt.id, {
    kind: "edit",
    input: { connectionId, sql: submitted, delivery },
  });
  const original = prompt;
  prompt = await f.prompt(submitted);
  assert.equal(prompt.delivery, delivery);
  assert.throws(() => f.approval.decide(original.id, { kind: "allow" }));
  f.approval.decide(prompt.id, { kind: "allow" });
  assert.throws(() => f.approval.decide(prompt.id, { kind: "allow" }));

  const result = await pending;
  assert.deepEqual(await duplicate, result);
  assert.deepEqual(await f.invoke(connectionId, sql), { status: result.status });
  assert.deepEqual(await f.invoke(connectionId, "SELECT 2"), {
    status: "denied",
    code: "ID_REUSED",
  });
  assert.equal(f.promptCount(), 2);
  assert.equal(f.executeStarts(), 1);
  if (name === "edited") {
    const fresh = f.invoke(connectionId, submitted, "fresh");
    f.approval.decide((await f.prompt(submitted)).id, { kind: "deny" });
    assert.deepEqual(await fresh, { status: "denied" });
  }
  if (name === "auth") {
    assert.deepEqual(result, { status: "notSent", reason: "AUTH" });
    assert.deepEqual(await f.entries(), []);
    assert.equal(f.readStats.length, 0);
    return;
  }
  const entries = await f.entries();
  assert.equal(entries.length, 1);
  const [entry] = entries;
  assert.equal(entry?.type, "SQL");
  assert.equal(entry.dbms, engine);
  assert.equal(entry.database, "shop");
  assert.equal(entry.mode, delivery);
  assert.equal(entry.text, name === "edited" ? submitted : undefined);

  if (name === "timeout" || name === "partial" || name === "partialTimeout") {
    assert.equal(result.status, "unknown");
    assert.equal(result.result, undefined);
    assert.equal(result.output, undefined);
    assert.equal(entry.rowCount, undefined);
    assert.equal(entry.status, "unknown");
    if (name !== "timeout") {
      if (name === "partialTimeout") assert.equal(result.reason, "TUNNEL");
      assert.equal(result.truncated, true);
      assert.equal(entry.truncated, true);
      assert.equal(f.readStats.length, 1);
      assert.ok(f.readStats[0] && f.readStats[0].driverRows >= 1);
      assert.equal(f.readStats[0].lookaheadRows, 0);
    } else {
      assert.equal(result.reason, "TUNNEL");
      assert.equal(result.truncated, undefined);
      assert.equal(entry.truncated, false);
      assert.equal(f.readStats.length, 0);
    }
    const blocked = f.invoke(connectionId, statements.liveControl, "blocked-write");
    assert.deepEqual(await blocked, { status: "denied" });
    assert.equal(f.promptCount(), 2);
    assert.equal(f.executeStarts(), 1);
    assert.equal((await f.entries()).length, 1);
    return;
  }
  if (name === "role" || name === "query" || name === "missingUser") {
    const reason = name === "role" ? "PERMISSION" : "QUERY";
    assert.equal(result.status, "error");
    assert.ok("reason" in result);
    assert.equal(result.reason, reason);
    assert.equal(f.readStats.length, 0);
    return;
  }
  assert.equal(result.status, "ok");
  if (name === "utf8Delivery") {
    assert.deepEqual(result.result, {
      kind: "data",
      columnIds: [0],
      rows: [["a😀"], ["é"], ["ok"]],
      truncated: true,
    });
    assert.deepEqual(f.readStats, [{ driverRows: n + 1, lookaheadRows: 0 }]);
  } else if (publicCases.has(name)) {
    assert.deepEqual(result.result, {
      kind: "data",
      columnIds: [0],
      rows: [["1"], ["2"], ["3"]],
      truncated: name !== "exact",
    });
    assert.deepEqual(f.readStats, [
      {
        driverRows: name === "delivery" ? n + 1 : n,
        lookaheadRows: Number(name === "read"),
      },
    ]);
  } else {
    assert.ok(result.result?.kind === "reference");
    assert.equal(result.result.rowCount, name === "utf8Exact" ? 2 : 1);
    const page = f.results.read(f.scope, result.result.resultId, { kind: "operator" });
    assert.ok(page.kind === "page");
    if (name === "control") assert.deepEqual(page.columns, [{ id: 0, heading: "failed_count" }]);
    const expected =
      name === "utf8Exact"
        ? [["a😀"], ["😀😀"]]
        : name === "uint64"
          ? [["9007199254740993", "NULL", "ᴺᵁᴸᴸ"]]
          : [[name === "utf8" ? "a😀" : name === "edited" ? "1" : "2"]];
    assert.deepEqual(
      page.rows.map(({ cells }) => cells),
      expected,
    );
    assert.equal(page.truncated, name === "utf8");
    assert.deepEqual(f.readStats, [
      { driverRows: expected.length, lookaheadRows: Number(name === "utf8") },
    ]);
  }
  assert.equal(entry.rowCount, f.readStats[0]?.driverRows);
}

const engine = process.env.SD_DB_ENGINE;
assert.ok(engine === "postgres" || engine === "clickhouse", "Missing database engine");
await databaseCases(engine);
