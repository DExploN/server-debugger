import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { databaseCases, submittedStatements } from "./db/cases.mjs";
import { findLockPair, lockFailure, postgresLocks, withLock } from "./db/locks.mjs";
import { observationError, readerLocks, verifyPostgres, waitForDatabase } from "./db/observe.mjs";

const service = "postgres";
const data = "/tmp/sd-postgres-data";
const port = 5432;

export async function checkPostgres(run) {
  const value = await run.exec(service, [
    "psql",
    "-XAt",
    "-v",
    "ON_ERROR_STOP=1",
    "-h",
    "/tmp",
    "-d",
    "postgres",
    "-c",
    "SELECT 1",
  ]);
  if (value.trim() !== "1") throw new Error("PostgreSQL control query failed");
}

export async function reachable(run, source, host, port) {
  const output = await run.exec(source, [
    "/bin/bash",
    "-ec",
    'if timeout 2 /bin/bash -c \'exec 3<>"/dev/tcp/$1/$2"\' sh "$1" "$2"; then echo yes; else echo no; fi',
    "sh",
    host,
    String(port),
  ]);
  return output.trim() === "yes";
}

export async function preparePostgres(run, ip, jumpIp) {
  await run.exec(service, [
    "initdb",
    "-D",
    data,
    "--no-sync",
    "--auth-local=trust",
    "--auth-host=scram-sha-256",
  ]);
  if (jumpIp) {
    await run.exec(service, ["sh", "-ec", 'cat >> "$1"', "sh", `${data}/pg_hba.conf`], {
      input: `host shop reader ${jumpIp}/32 scram-sha-256\n`,
    });
  }
  await run.exec(service, [
    "pg_ctl",
    "-D",
    data,
    "-w",
    "-t",
    "10",
    "-l",
    "/tmp/sd-postgres.log",
    "-o",
    "-h 0.0.0.0 -k /tmp -p 5432 -c 'log_line_prefix=%u|%d|%a|'",
    "start",
  ]);
  await checkPostgres(run);
  const directFromServer = await reachable(run, "server-1", ip, port);
  const runnerControl = await reachable(run, "test-runner", "server-1", 2222);
  const directFromRunner = await reachable(run, "test-runner", ip, port);
  const canReachControlFromServer = await reachable(run, "server-1", "127.0.0.1", 2222);
  if (!directFromServer || !runnerControl || directFromRunner || !canReachControlFromServer) {
    throw new Error("Unexpected PostgreSQL or control route");
  }
}

export async function stopPostgres(run, ip) {
  await checkPostgres(run);
  await run.exec(service, ["pg_ctl", "-D", data, "-w", "-t", "10", "-m", "fast", "stop"]);
  if (await reachable(run, "server-1", ip, port)) {
    throw new Error("Stopped PostgreSQL still accepts TCP connections");
  }
}

const psql = ["psql", "-XAt", "-v", "ON_ERROR_STOP=1", "-h", "/tmp"];

export async function prepareReader(run, signal) {
  const fixture = await readFile(new URL("./db/postgres.sql", import.meta.url), "utf8");
  signal?.throwIfAborted();
  await run.exec(service, [...psql, "-d", "postgres"], { input: fixture });
  signal?.throwIfAborted();
  const password = randomBytes(24).toString("hex");
  await run.exec(service, [...psql, "-d", "shop", "-c", "\\password reader"], {
    input: `${password}\n${password}\n`,
  });
  return password;
}

export async function runPostgresCases(run, ip, test) {
  const password = await prepareReader(run);
  const controlQuery = (sql) => run.exec(service, [...psql, "-d", "shop", "-c", sql]);
  await runDatabaseCases(run, (name) => test(name, password), {
    verify: (expected, authFailures) =>
      verifyPostgres(run, controlQuery, expected, authFailures, password),
    active: () =>
      waitForDatabase(
        controlQuery,
        `SELECT count(*) ${readerLocks} AND a.state = 'active' AND a.wait_event = 'PgSleep'`,
        "1\n",
        1_500,
        "DB_QUERY_NOT_ACTIVE",
      ),
    stop: () => stopPostgres(run, ip),
  });
}

export async function databaseBarrier(run, name, phase, observe) {
  const marker = `/output/db-${name}-${phase}`;
  await run.exec("test-runner", [
    "timeout",
    "12",
    "sh",
    "-ec",
    'until test -f "$1.ready"; do sleep 0.05; done',
    "sh",
    marker,
  ]);
  try {
    await observe();
  } finally {
    await run.exec("test-runner", ["touch", `${marker}.go`]);
  }
}

export async function runDatabaseCases(
  run,
  test,
  { verify, active, stop, extraCases = {}, extraObserver = [] },
) {
  const expected = [];
  let authFailures = 0;
  const check = () => verify(expected, authFailures);
  const { barrier, inspectDuringTest } = databaseCheckpoints(run, test);

  for (const name of [...databaseCases, ...Object.keys(extraCases)]) {
    if (submittedStatements.includes(name)) expected.push(name);
    if (Object.hasOwn(extraCases, name)) expected.push(...extraCases[name]);
    if (name === "auth") authFailures++;
    await inspectDuringTest(name, async () => {
      if (name === "activeClose") {
        await barrier(name, "active", active);
      }
      await barrier(name, "checked", () => check());
    });
  }
  await inspectDuringTest("observer", () =>
    barrier("observer", "checked", async () => {
      try {
        await check();
        throw Object.assign(new Error("Observer accepted extra SQL"), {
          code: "DB_OBSERVER_BLIND",
        });
      } catch (error) {
        if (error?.code !== "DB_QUERY_OBSERVATION") throw error;
      }
      expected.push("observerStatement", ...extraObserver);
      await check();
    }),
  );
  // Run the port-down case while the same trusted connection ID still exists.
  await inspectDuringTest("downLive", () =>
    barrier("downLive", "active", async () => {
      expected.push("liveControl");
      await check();
      await stop();
    }),
  );
  await test("down");
}

// Count every initial simple or extended execution by the test role. Cursor
// fetches are continuation messages and have no independent SQL statement.
export function verifyLockStatements(log, expected) {
  const actual = Array.from(
    log.matchAll(
      /^reader\|shop\|([^|]*)\|LOG: +(?:statement|execute [^ ]+): ([^\n]*(?:\n\t[^\n]*)*)/gm,
    ),
    ([, client, sql]) => [client, sql.replaceAll("\n\t", "\n")],
  );
  assert.deepEqual(actual, expected);
}

export async function runLockOperator(run, { prefix, signal, start, observe, onReady }) {
  signal?.throwIfAborted();
  /** @type {{ pending?: Promise<unknown> }} */
  const stopState = {};
  function stop() {
    stopState.pending ??= run.exec("test-runner", ["touch", `${prefix}.stop`]).then(
      () => null,
      (error) => error,
    );
  }
  signal?.addEventListener("abort", stop, { once: true });
  const running = start().then(
    () => ({ ok: true }),
    (error) => ({ ok: false, error }),
  );
  let failure;
  const cleanup = [];
  try {
    for (const phase of ["before", "approve"]) {
      const marker = `${prefix}-${phase}`;
      signal?.throwIfAborted();
      await run.exec("test-runner", [
        "timeout",
        "12",
        "sh",
        "-ec",
        'until test -f "$1.ready" || test -f "$2.stop"; do sleep 0.05; done',
        "sh",
        marker,
        prefix,
      ]);
      onReady?.(phase);
      signal?.throwIfAborted();
      await observe();
      signal?.throwIfAborted();
      await run.exec("test-runner", ["touch", `${marker}.go`]);
    }
    const result = await running;
    signal?.throwIfAborted();
    if (!result.ok) throw result.error;
  } catch (error) {
    failure = error;
    stop();
  } finally {
    signal?.removeEventListener("abort", stop);
    if (stopState.pending) {
      const stopError = await stopState.pending;
      if (stopError) cleanup.push(stopError);
    }
    await running;
    try {
      await run.exec("test-runner", ["test", "-f", `${prefix}.stopped`]);
    } catch {
      cleanup.push(observationError("DB_LOCK_OPERATOR_REMAINED"));
    }
  }
  const error = lockFailure(failure, cleanup);
  if (error) throw error;
}

export async function runPostgresLocks(run, test, signal) {
  const password = await prepareReader(run, signal);
  signal?.throwIfAborted();
  await run.exec(service, [...psql, "-d", "shop"], {
    input: `
      CREATE ROLE lock_actor LOGIN NOINHERIT;
      CREATE ROLE lock_writer;
      GRANT SELECT, UPDATE (id) ON orders TO lock_writer;
      GRANT lock_writer TO lock_actor WITH INHERIT FALSE, SET TRUE;
      GRANT lock_actor TO reader WITH INHERIT TRUE, SET FALSE;
    `,
  });
  signal?.throwIfAborted();
  assert.equal(
    await run.exec(service, [
      ...psql,
      "-d",
      "shop",
      "-c",
      "SELECT has_any_column_privilege('reader', 'orders', 'UPDATE'), pg_has_role('reader', 'lock_writer', 'SET')",
    ]),
    "f|f\n",
  );
  const sql = JSON.parse(
    await readFile(new URL("../../plugins/postgres-locks/plugin.json", import.meta.url), "utf8"),
  ).proposalSql;
  async function verify(expected) {
    const log = await run.exec(service, ["cat", "/tmp/sd-postgres.log"]);
    if (log.includes(password)) throw observationError("DB_LOG_DISCLOSURE");
    verifyLockStatements(log, expected);
  }
  const calibration = [["sd-lock-control", sql]];
  await withLock(
    postgresLocks(run, 5_000),
    async (pair) => {
      signal?.throwIfAborted();
      const control = await run.exec(service, [
        "env",
        "PGAPPNAME=sd-lock-control",
        ...psql,
        "-U",
        "reader",
        "-d",
        "shop",
        "-c",
        sql,
      ]);
      findLockPair(
        control
          .trim()
          .split("\n")
          .map((line) => line.split("|")),
        pair,
      );
      await verify(calibration);

      const abort = new AbortController();
      const reason = observationError("DB_LOCK_OPERATOR_ABORT");
      const interrupted = AbortSignal.any([abort.signal, signal].filter(Boolean));
      const prefix = "/output/db-locks-abort";
      try {
        await runLockOperator(run, {
          prefix,
          signal: interrupted,
          start: () => test(pair, password, prefix),
          observe: () => verify(calibration),
          onReady: (phase) => {
            if (phase === "before") abort.abort(reason);
          },
        });
        assert.fail("Operator abort was ignored");
      } catch (error) {
        if (error !== reason) throw error;
      }
      await run.exec("test-runner", [
        "sh",
        "-ec",
        'test ! -e "$1-before.go" && test ! -e "$1-approve.go"',
        "sh",
        prefix,
      ]);
      await verify(calibration);
    },
    signal,
  );

  await withLock(
    postgresLocks(run, 5_000),
    async (pair) => {
      const prefix = "/output/db-locks";
      await runLockOperator(run, {
        prefix,
        signal,
        start: () => test(pair, password, prefix),
        observe: () => verify(calibration),
      });
      await verify([...calibration, ["server-debugger", sql]]);
    },
    signal,
  );

  const failedCheck = observationError("DB_LOCK_CHECK");
  try {
    await withLock(
      postgresLocks(run, 5_000),
      async () => {
        throw failedCheck;
      },
      signal,
    );
    assert.fail("Expected a failure during the check");
  } catch (error) {
    if (error !== failedCheck) throw error;
  }

  // Delay delivery of an independently observed real wait until the same setup
  // deadline has expired. A missing waiting pair cannot pass this case.
  const timeoutMs = 2_000;
  const observerRun = postgresLocks(run, timeoutMs);
  let observedWait = false;
  const deadlineRun = {
    ...observerRun,
    async pairs(observer, pair) {
      const rows = await observerRun.pairs(observer);
      if (
        rows.some(({ pid, blocked_by }) => pid === pair.waiter && blocked_by.includes(pair.blocker))
      ) {
        observedWait = true;
        await delay(timeoutMs, undefined, { signal });
      }
      return rows;
    },
  };
  try {
    await withLock(deadlineRun, async () => assert.fail("Deadline entered check"), signal);
    assert.fail("Expected a setup deadline");
  } catch (error) {
    if (error?.code !== "DB_LOCK_DEADLINE") throw error;
  }
  assert.equal(observedWait, true);
}

export function databaseCheckpoints(run, test, password) {
  async function inspectDuringTest(name, observe) {
    const checks = await Promise.allSettled([test(name, password), observe()]);
    for (const result of checks) {
      if (result.status === "rejected") throw result.reason;
    }
  }

  return { barrier: databaseBarrier.bind(null, run), inspectDuringTest };
}
