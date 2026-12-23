import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { observationError, waitForPostgres } from "./observe.mjs";

const lock = "SELECT id FROM orders WHERE id = 2 FOR UPDATE";

export function lockFailure(check, cleanup) {
  if (check instanceof AggregateError && check.code === "DB_LOCK_CHECK_CLEANUP") {
    return lockFailure(check.check, [...check.cleanup, ...cleanup]);
  }
  if (!cleanup.length) return check;
  if (check === undefined && cleanup.length === 1) return cleanup[0];
  return Object.assign(
    new AggregateError(
      check === undefined ? cleanup : [check, ...cleanup],
      "PostgreSQL lock check and cleanup failed",
    ),
    { code: check === undefined ? "DB_LOCK_CLEANUP" : "DB_LOCK_CHECK_CLEANUP", check, cleanup },
  );
}

export function findLockPair(rows, pair) {
  for (const [pid, applicationName, waitTime, blocked] of rows) {
    if (pid !== String(pair.waiter)) continue;
    const list = /^\{(\d+(?:,\d+)*)\}$/.exec(blocked ?? "")?.[1];
    const blockedBy = list?.split(",").map(Number);
    assert.ok(blockedBy?.includes(pair.blocker), "Missing expected blocker");
    return { waiter: Number(pid), blockedBy, applicationName, waitTime };
  }
  assert.fail("Missing expected waiter");
}

export async function withLock(run, check, signal) {
  let observer;
  let blocker;
  let waiter;
  let pending;
  let outcome;
  let failure;
  const errors = [];
  async function cleanup(operation) {
    try {
      await operation();
    } catch (error) {
      errors.push(error);
    }
  }
  async function prepare(operation) {
    signal?.throwIfAborted();
    return operation();
  }

  try {
    observer = await prepare(() => run.open("observer"));
    blocker = await prepare(() => run.open("blocker"));
    await prepare(() => blocker.query("BEGIN"));
    await prepare(() => blocker.query(lock));
    waiter = await prepare(() => run.open("waiter"));
    await prepare(() => waiter.query("BEGIN"));
    signal?.throwIfAborted();
    const deadline = performance.now() + run.timeoutMs;
    pending = waiter.query(lock).then(
      () => {
        outcome = { kind: "completed", error: observationError("DB_LOCK_NOT_HELD") };
      },
      (error) => {
        outcome = { kind: error?.code === "DB_LOCK_CANCELLED" ? "cancelled" : "failed", error };
      },
    );
    const pair = { blocker: blocker.pid, waiter: waiter.pid };
    while (true) {
      if (outcome) throw outcome.error;
      const rows = await prepare(() => run.pairs(observer, pair));
      signal?.throwIfAborted();
      if (outcome) throw outcome.error;
      if (performance.now() >= deadline) throw observationError("DB_LOCK_DEADLINE");
      if (
        rows.some(({ pid, blocked_by }) => pid === pair.waiter && blocked_by.includes(pair.blocker))
      )
        break;
      await delay(40, undefined, { signal });
    }
    signal?.throwIfAborted();
    await check(pair);
  } catch (error) {
    failure = error;
  } finally {
    let sentCancel = false;
    if (pending && !outcome) {
      await cleanup(async () => {
        const deadline = performance.now() + 4_000;
        do {
          sentCancel = (await run.cancel(observer, waiter.pid)) || sentCancel;
          await Promise.race([pending, delay(40)]);
          if (outcome) return;
        } while (performance.now() < deadline);
        throw observationError("DB_LOCK_CANCEL");
      });
    }
    // Release the holder first if cancellation could not be delivered.
    const transactions = pending && !outcome ? [blocker, waiter] : [waiter, blocker];
    for (const client of transactions) {
      if (client) await cleanup(() => client.query("ROLLBACK"));
    }
    if (pending) {
      await pending;
      if (outcome.error !== failure && (outcome.kind !== "cancelled" || !sentCancel))
        errors.push(outcome.error);
    }
    for (const client of [waiter, blocker]) {
      if (client) await cleanup(() => client.close());
    }
    if (observer) {
      await cleanup(() => run.verify(observer, [waiter?.pid, blocker?.pid].filter(Boolean)));
      await cleanup(() => observer.close());
    }
  }
  const error = lockFailure(failure, errors);
  if (error) throw error;
}

// psql lives inside the database container and uses its Unix socket. Each
// command file is published atomically and consumed by exactly one client.
async function openSession(exec, role, name) {
  const dir = `/tmp/${name}`;
  const command = (script, args = [], options) =>
    exec("postgres", ["sh", "-ec", script, "sh", dir, ...args], options);
  await command('mkdir -m 700 "$1"');
  const stopped = exec(
    "postgres",
    [
      "timeout",
      "70",
      "sh",
      "-ec",
      `cd "$1"
       (
         i=0
         while :; do
           if test -f "$i.sql"; then
             cat "$i.sql"
             i=$((i + 1))
           elif test -f stop; then
             break
           else
             sleep 0.03
           fi
         done
       ) | PGAPPNAME="$2" PGCONNECT_TIMEOUT=3 PGOPTIONS="$3" \
           psql -XAt -h /tmp -d shop ${role === "observer" ? "" : "-U lock_actor"}`,
      "sh",
      dir,
      name,
      "-c statement_timeout=45000 -c idle_in_transaction_session_timeout=50000",
    ],
    { timeout: 75_000 },
  ).then(
    () => null,
    (error) => error,
  );
  let sequence = 0;
  async function query(sql) {
    const id = String(sequence++);
    const input = [
      `\\o ${id}.out`,
      `${sql};`,
      "\\qecho :SQLSTATE",
      "\\if :ERROR",
      "\\qecho :LAST_ERROR_MESSAGE",
      "\\endif",
      "\\o",
      `\\! touch ${id}.done`,
      "",
    ].join("\n");
    await command('cat > "$1/$2.tmp"; mv "$1/$2.tmp" "$1/$2.sql"', [id], { input });
    const result = await command(
      'timeout "$3" sh -ec \'until test -f "$1/$2.done"; do sleep 0.03; done\' sh "$1" "$2"; cat "$1/$2.out"',
      [id, sql === lock && role === "waiter" ? "48" : "5"],
      { timeout: sql === lock && role === "waiter" ? 50_000 : 7_000 },
    );
    const lines = result.trimEnd().split("\n");
    const last = lines.pop();
    if (last !== "00000") {
      const cancelled =
        lines.pop() === "57014" && last === "canceling statement due to user request";
      throw observationError(cancelled ? "DB_LOCK_CANCELLED" : "DB_LOCK_SQL");
    }
    return lines.join("\n");
  }
  async function close() {
    await command('touch "$1/stop"');
    try {
      const error = await stopped;
      if (error) throw error;
    } finally {
      await command('rm -r -- "$1"');
    }
  }
  try {
    const pid = Number(await query("SELECT pg_backend_pid()"));
    if (!Number.isSafeInteger(pid) || pid <= 0) throw observationError("DB_LOCK_PID");
    if (role !== "observer") await query("SET ROLE lock_writer");
    return { pid, query, close };
  } catch (error) {
    try {
      await close();
    } catch (closeError) {
      throw lockFailure(error, [closeError]);
    }
    throw error;
  }
}

export function postgresLocks({ exec }, timeoutMs) {
  const prefix = `sd-lock-${randomUUID()}`;
  return {
    timeoutMs,
    open: (role) => openSession(exec, role, `${prefix}-${role}`),
    async pairs(observer) {
      return JSON.parse(
        await observer.query(`
        SELECT coalesce(json_agg(pair), '[]') FROM (
          SELECT pid, pg_blocking_pids(pid) AS blocked_by FROM pg_stat_activity
          WHERE wait_event_type = 'Lock'
        ) AS pair
      `),
      );
    },
    async cancel(observer, pid) {
      return (
        (await observer.query(`SELECT pg_cancel_backend(pid)
        FROM pg_stat_activity WHERE pid = ${pid} AND application_name = '${prefix}-waiter'
        AND wait_event_type = 'Lock'`)) === "t"
      );
    },
    async verify(observer, pids) {
      await waitForPostgres(
        (sql) => observer.query(sql),
        `SELECT count(*) FROM pg_stat_activity
         WHERE application_name IN ('${prefix}-waiter', '${prefix}-blocker')`,
        "0",
        1_000,
        "DB_LOCK_CLIENT_REMAINED",
      );
      if (pids.length) {
        assert.equal(
          await observer.query(`SELECT count(*) FROM pg_locks WHERE pid IN (${pids.join(", ")})`),
          "0",
        );
      }
      assert.equal(
        await observer.query("SELECT id, status FROM orders ORDER BY id"),
        "1|ok\n2|failed\n3|failed",
      );
      assert.equal(
        await observer.query("SELECT id FROM orders WHERE id = 2 FOR UPDATE NOWAIT"),
        "2",
      );
    },
  };
}
