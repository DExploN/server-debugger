import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import pg from "pg";
import mysql2 from "mysql2/promise";
import {
  databaseCases as cases,
  n,
  clickhouseExtraCases,
  statementsFor,
} from "../environment/db/cases.mjs";
import { mysqlExtraCases, mysqlStatements } from "../environment/db/mysql-cases.mjs";
import { checkpoint, fixture, publicCases, reader, type Engine } from "./database-fixture.ts";

export async function databaseCases(engine: Engine): Promise<void> {
  const name = process.env.SD_DB_CASE;
  assert.ok(
    name &&
      (cases.includes(name) ||
        ["down", "downLive", "observer"].includes(name) ||
        (engine === "clickhouse" && clickhouseExtraCases.includes(name)) ||
        ((engine === "mysql" || engine === "mariadb") && Object.hasOwn(mysqlExtraCases, name))),
    "Invalid database case",
  );
  await test(`${engine} reader over tunnel: ${name}`, { timeout: 25_000 }, async (t) => {
    if (engine === "postgres" && name === "control") process.env.PGSSLNEGOTIATION = "direct";
    await scenario(t, engine, name);
    if (name !== "down" && name !== "downLive") await checkpoint(name, "checked");
  });
}

async function scenario(t: TestContext, engine: Engine, name: string) {
  const f = await fixture(t, engine, name);
  const jsonWarning = name === "json" ? t.mock.method(console, "warn", () => {}) : undefined;
  const statements =
    engine === "mysql" || engine === "mariadb"
      ? { ...statementsFor(engine), ...mysqlStatements }
      : statementsFor(engine);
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
    if (engine === "mysql" || engine === "mariadb") {
      const password = process.env.SD_DB_PASSWORD;
      assert.ok(password);
      const client = await mysql2.createConnection({
        ...endpoint,
        user: reader(engine),
        password,
        ...(f.target.mysqlServerPublicKey && { serverPublicKey: f.target.mysqlServerPublicKey }),
        database: "shop",
      });
      try {
        const [rows] = await client.query(statements.observerStatement);
        assert.ok(Array.isArray(rows) && rows.length === 1);
        const [prepared] = await client.execute(mysqlStatements.observerPrepared);
        assert.ok(Array.isArray(prepared) && prepared.length === 1);
      } finally {
        await client.end();
      }
      return;
    }
    if (engine === "clickhouse") {
      const password = process.env.SD_DB_PASSWORD;
      assert.ok(password);
      const client = f.rawDriver(
        { id: connectionId, target: f.target, endpoint },
        { username: "reader", password },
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
  if (name === "do") {
    for (const [id, sql] of Object.entries({
      do: mysqlStatements.do,
      read: mysqlStatements.afterDo,
    })) {
      const pending = f.invoke(connectionId, sql, id);
      f.approval.decide((await f.prompt(sql)).id, { kind: "allow" });
      assert.equal((await pending).status, "ok");
    }
    assert.equal(f.executeStarts(), 2);
    assert.deepEqual(f.readStats, [{ driverRows: 1, lookaheadRows: 0 }]);
    assert.deepEqual(
      (await f.entries()).map((entry) => entry.type === "SQL" && entry.dbms),
      [engine, engine],
    );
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
  if (name === "json") {
    assert.equal(jsonWarning?.mock.callCount(), 0);
    assert.ok(result.result?.kind === "reference");
    const page = f.results.read(f.scope, result.result.resultId, { kind: "operator" });
    assert.ok(page.kind === "page");
    assert.deepEqual(page.columns, [{ id: 0, heading: "private_doc" }]);
    assert.deepEqual(
      page.rows.map(({ cells }) => cells),
      [['"тест😀"']],
    );
    assert.equal(page.truncated, true);
    assert.deepEqual(f.readStats, [{ driverRows: 1, lookaheadRows: 1 }]);
  } else if (name === "utf8Delivery") {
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
assert.ok(
  engine === "postgres" || engine === "clickhouse" || engine === "mysql" || engine === "mariadb",
  "Unknown database fixture",
);
await databaseCases(engine);
