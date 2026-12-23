import assert from "node:assert/strict";
import { test } from "node:test";
import { pairMarkers, pairQuery, pairRepeatQuery } from "../environment/db/mysql-cases.mjs";
import { checkpoint, fixtures } from "./database-fixture.ts";

await test("same port different databases", { timeout: 25_000 }, async (t) => {
  const mysqlPassword = process.env.SD_DB_PASSWORD;
  const mariaPassword = process.env.SD_DB_SECOND_PASSWORD;
  assert.ok(mysqlPassword && mariaPassword && mysqlPassword !== mariaPassword);
  const [mysql, maria] = await fixtures(t, "pair", [
    { engine: "mysql", password: mysqlPassword, publicResult: true },
    { engine: "mariadb", second: true, password: mariaPassword, publicResult: true },
  ]);
  assert.ok(mysql && maria);
  assert.equal(mysql.session, maria.session);
  assert.equal(mysql.approval, maria.approval);
  assert.notEqual(mysql.chatId, maria.chatId);
  assert.deepEqual([mysql.target.service, maria.target.service], ["mysql", "mariadb"]);
  assert.deepEqual([mysql.target.port, maria.target.port], [3306, 3306]);
  const [mysqlId, mariaId] = await Promise.all([mysql.login(), maria.login()]);
  assert.notEqual(mysqlId, mariaId);
  const denied = { status: "denied", code: "DENIED" };
  assert.deepEqual(await mysql.invoke(mariaId, pairQuery, "foreign"), denied);
  assert.deepEqual(await maria.invoke(mysqlId, pairQuery, "foreign"), denied);
  assert.deepEqual([mysql.promptCount(), maria.promptCount()], [0, 0]);

  const [mysqlTunnel] = mysql.tunnels;
  const [mariaTunnel] = maria.tunnels;
  assert.ok(mysqlTunnel && mariaTunnel);
  assert.equal(mysqlTunnel.endpoint.host, "127.0.0.1");
  assert.equal(mariaTunnel.endpoint.host, "127.0.0.1");
  assert.notEqual(mysqlTunnel.endpoint.port, mariaTunnel.endpoint.port);

  async function approved(
    f: NonNullable<typeof mysql>,
    connectionId: string,
    sql: string,
    callId: string,
  ) {
    const pending = f.invoke(connectionId, sql, callId);
    const prompt = await f.prompt(sql);
    f.approval.decide(prompt.id, { kind: "edit", input: { connectionId, sql, delivery: "agent" } });
    f.approval.decide((await f.prompt(sql)).id, { kind: "allow" });
    const result = await pending;
    assert.equal(result.status, "ok", JSON.stringify(result));
    assert.ok(result.result?.kind === "data");
    assert.deepEqual(result.result.columnIds, [0, 1, 2]);
    assert.equal(result.result.rows.length, 1);
    assert.deepEqual(result.result.rows[0]?.slice(1), ["18446744073709551615", "NULL"]);
    return result.result.rows[0]?.[0];
  }

  const active = Promise.all([
    approved(mysql, mysqlId, pairQuery, "mysql"),
    approved(maria, mariaId, pairQuery, "maria"),
    checkpoint("pair", "active"),
  ]);
  const [fromMysql, fromMaria] = await active;
  await mysql.session.closeChat(mysql.chatId);
  assert.equal(mysqlTunnel.closed, true);
  assert.equal(mariaTunnel.closed, false);
  const afterMysqlClose = await approved(
    maria,
    mariaId,
    pairRepeatQuery,
    "maria-after-mysql-close",
  );
  assert.deepEqual(
    [fromMysql, fromMaria, afterMysqlClose],
    [pairMarkers.mysql, pairMarkers.mariadb, pairMarkers.mariadb],
  );
  assert.deepEqual(
    (await mysql.entries()).map((entry) => entry.type === "SQL" && entry.dbms),
    ["mysql"],
  );
  assert.deepEqual(
    (await maria.entries()).map((entry) => entry.type === "SQL" && entry.dbms),
    ["mariadb", "mariadb"],
  );
});
