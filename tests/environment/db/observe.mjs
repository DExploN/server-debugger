import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { statements, statementsFor } from "./cases.mjs";

export function observationError(code) {
  return Object.assign(new Error(code), { code });
}

export async function waitForDatabase(controlQuery, sql, expected, timeoutMs, code) {
  const deadline = Date.now() + timeoutMs;
  do {
    if ((await controlQuery(sql)) === expected) return;
    await delay(40);
  } while (Date.now() < deadline);
  throw observationError(code);
}

export const readerActivity = "usename = 'reader' AND datname = 'shop'";
export const readerLocks = `
  FROM pg_stat_activity AS a JOIN pg_locks AS l USING (pid)
  WHERE ${readerActivity} AND l.relation = 'orders'::regclass AND l.granted
`;

export async function verifyPostgres(run, controlQuery, expected, authFailures, password) {
  const orderRows = await controlQuery("SELECT id, status FROM orders ORDER BY id");
  assert.equal(orderRows, "1|ok\n2|failed\n3|failed\n");
  assert.equal(
    await controlQuery("SELECT id FROM orders WHERE status = 'failed' ORDER BY id"),
    "2\n3\n",
  );
  await waitForDatabase(
    controlQuery,
    `SELECT count(*) FROM pg_stat_activity WHERE ${readerActivity}`,
    "0\n",
    1_000,
    "DB_CLIENT_REMAINED",
  );
  assert.equal(await controlQuery(`SELECT count(*) ${readerLocks}`), "0\n");

  const log = await run.exec("postgres", ["cat", "/tmp/sd-postgres.log"]);
  if (log.includes(password)) throw observationError("DB_LOG_DISCLOSURE");
  const actual = [];
  let auth = 0;
  for (const line of log.split("\n")) {
    if (/^reader\|shop\|.*\|FATAL: +password authentication failed for user "reader"$/.test(line)) {
      auth++;
    }
    // Continuations use "execute fetch from …"; count only the initial execution.
    const command = /^reader\|shop\|(.*?)\|LOG: +(?:statement|execute [^ ]+): (.*)$/.exec(line);
    if (!command) continue;
    if (command[1] !== "server-debugger") throw observationError("DB_UNEXPECTED_CLIENT");
    actual.push(command[2]);
  }
  if (auth !== authFailures) throw observationError("DB_AUTH_OBSERVATION");
  if (
    actual.length !== expected.length ||
    actual.some((sql, index) => sql !== statements[expected[index]])
  ) {
    throw observationError("DB_QUERY_OBSERVATION");
  }
}

export const waitForPostgres = waitForDatabase;

export async function verifyClickhouse(run, controlQuery, expected, authFailures, password) {
  await waitForDatabase(
    controlQuery,
    "SELECT count() FROM system.processes WHERE user IN ('reader', 'strict_reader', 'user_inspector')",
    "0\n",
    10_000,
    "DB_CLIENT_REMAINED",
  );
  assert.equal(
    await controlQuery("SELECT id, status FROM orders ORDER BY id"),
    "1\tok\n2\tfailed\n3\tfailed\n",
  );
  assert.equal(
    await controlQuery("SELECT id FROM orders WHERE status = 'failed' ORDER BY id"),
    "2\n3\n",
  );
  await controlQuery("SYSTEM FLUSH LOGS query_log");
  const results = await controlQuery(`
    SELECT query, user, exception_code FROM system.query_log
    WHERE user IN ('reader', 'strict_reader', 'user_inspector') AND type != 'QueryStart'
    ORDER BY event_time_microseconds FORMAT JSONEachRow
  `);
  const log = await run.exec("clickhouse", [
    "sh",
    "-ec",
    'if test -f "$1"; then cat "$1"; fi',
    "sh",
    "/tmp/sd-clickhouse/error.log",
  ]);
  if (log.includes(password) || results.includes(password))
    throw observationError("DB_LOG_DISCLOSURE");
  const entries = results
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  if (
    entries.length !== expected.length ||
    entries.some(({ query }, index) => query !== expected[index])
  ) {
    throw observationError("DB_QUERY_OBSERVATION");
  }
  const insert = entries.find(({ query }) => query === statementsFor("clickhouse").role);
  if (insert && insert.exception_code !== 497) throw observationError("DB_ROLE_OBSERVATION");
  const missingUser = entries.find(
    ({ query }) => query === statementsFor("clickhouse").missingUser,
  );
  if (
    missingUser &&
    (missingUser.exception_code !== 192 || missingUser.user !== "user_inspector")
  ) {
    throw observationError("DB_QUERY_CODE");
  }
  const readonly = entries.find(({ query }) => query === statementsFor("clickhouse").readonly);
  if (readonly && (readonly.exception_code !== 0 || readonly.user !== "strict_reader")) {
    throw observationError("DB_READONLY_OBSERVATION");
  }
  const auth = log
    .split("\n")
    .filter(
      (line) =>
        line.includes("(AUTHENTICATION_FAILED)") && line.includes("reader: Authentication failed"),
    ).length;
  if (auth !== authFailures) throw observationError("DB_AUTH_OBSERVATION");
}
