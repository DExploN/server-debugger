import assert from "node:assert/strict";
import { test } from "node:test";
import { runLockOperator, verifyLockStatements } from "../environment/db.mjs";
import { observationError } from "../environment/db/observe.mjs";
import { findLockPair, postgresLocks, withLock } from "../environment/db/locks.mjs";

function fixture({
  failSetup = false,
  hideWait = false,
  failClose = false,
  cancelAs = "DB_LOCK_CANCELLED",
} = {}) {
  const sessions = new Map();
  const events = [];
  const orderRows = "1|ok\n2|failed\n3|failed\n";
  let releaseWait;
  let waiting = false;
  let locked = false;
  const run = {
    timeoutMs: hideWait ? 10 : 500,
    async open(role) {
      const pid = { blocker: 41, waiter: 72, observer: 83 }[role];
      assert.ok(pid);
      let transaction = false;
      const client = {
        pid,
        async query(sql) {
          if (sql === "BEGIN") transaction = true;
          if (sql.includes("FOR UPDATE")) {
            assert.ok(transaction);
            assert.match(sql, /id = 2/);
            if (role === "blocker") locked = true;
            else {
              assert.ok(locked);
              if (failSetup) throw new Error("setup");
              waiting = true;
              try {
                await new Promise((resolve, reject) => {
                  releaseWait = () => (cancelAs ? reject(observationError(cancelAs)) : resolve());
                });
              } finally {
                waiting = false;
              }
            }
          }
          if (sql === "ROLLBACK") {
            events.push(`rollback:${role}`);
            transaction = false;
            if (role === "blocker") locked = false;
          }
        },
        async close() {
          assert.equal(transaction, false);
          events.push(`close:${role}`);
          sessions.delete(role);
          if (failClose && role === "blocker") throw new Error("close");
        },
      };
      sessions.set(role, client);
      return client;
    },
    async pairs(observer) {
      assert.equal(observer, sessions.get("observer"));
      const target = { pid: 72, blocked_by: [41] };
      const other = { pid: 12, blocked_by: [10] };
      return waiting && !hideWait ? [other, target] : [other];
    },
    async cancel(observer, pid) {
      assert.equal(observer, sessions.get("observer"));
      assert.equal(pid, 72);
      events.push("cancel");
      releaseWait?.();
      return true;
    },
    async verify(observer) {
      assert.equal(observer, sessions.get("observer"));
      assert.deepEqual([...sessions.keys()], ["observer"]);
      assert.equal(locked || waiting, false);
      assert.equal(orderRows, "1|ok\n2|failed\n3|failed\n");
      events.push("verify");
    },
  };
  return { run, sessions, events };
}

await test("confirmed waiter and blocker", async () => {
  const { run, sessions, events } = fixture();
  await withLock(run, async (pair) => {
    assert.notEqual(pair.waiter, pair.blocker);
    const rows = [
      ["12", "other-waiter", "00:00:01", "{10}"],
      ["72", "target-waiter", "00:00:02", "{41}"],
    ];
    assert.notEqual(Number(rows[0][0]), pair.waiter);
    for (const ordering of [rows, [...rows].reverse()]) {
      const row = findLockPair(ordering, pair);
      assert.deepEqual([row.waiter, row.blockedBy], [72, [41]]);
    }
  });
  assert.deepEqual(events, [
    "cancel",
    "rollback:waiter",
    "rollback:blocker",
    "close:waiter",
    "close:blocker",
    "verify",
    "close:observer",
  ]);
  assert.equal(sessions.size, 0);
});

await test("setup failure and deadline clean up before check", async () => {
  for (const options of [{ failSetup: true }, { hideWait: true }]) {
    const { run, sessions, events } = fixture(options);
    let entered = false;
    await assert.rejects(
      withLock(run, async () => {
        entered = true;
      }),
      options.failSetup ? { message: "setup" } : { code: "DB_LOCK_DEADLINE" },
    );
    assert.equal(entered, false);
    assert.equal(sessions.size, 0);
    assert.ok(events.includes("verify"));
  }
});

await test("check and cleanup failures are both reported", async () => {
  const { run, sessions } = fixture({ failClose: true });
  await assert.rejects(
    withLock(run, async () => {
      throw new Error("check");
    }),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.equal(error.code, "DB_LOCK_CHECK_CLEANUP");
      assert.deepEqual(
        error.errors.map(({ message }) => message),
        ["check", "close"],
      );
      return true;
    },
  );
  assert.equal(sessions.size, 0);
});

await test("waiter SQL errors and unexpected completion survive failed check and cleanup", async () => {
  for (const [cancelAs, expected] of [
    ["DB_LOCK_SQL", "DB_LOCK_SQL"],
    [null, "DB_LOCK_NOT_HELD"],
  ]) {
    const { run, sessions } = fixture({ cancelAs });
    await assert.rejects(
      withLock(run, async () => {
        throw observationError("DB_LOCK_CHECK");
      }),
      (error) => {
        assert.equal(error.code, "DB_LOCK_CHECK_CLEANUP");
        assert.deepEqual(
          error.errors.map(({ code }) => code),
          ["DB_LOCK_CHECK", expected],
        );
        return true;
      },
    );
    assert.equal(sessions.size, 0);
  }
});

await test("abort after readiness withholds all releases and waits for operator exit", async () => {
  const controller = new AbortController();
  const events = [];
  let finish;
  const exited = new Promise((resolve) => {
    finish = resolve;
  });
  const run = {
    async exec(_service, args) {
      if (args[0] === "timeout") {
        events.push("ready");
        controller.abort();
      } else if (args[0] === "touch" && args[1].endsWith(".stop")) {
        events.push("stop");
        finish();
      } else if (args[0] === "test") {
        assert.deepEqual(events, ["ready", "stop", "exit"]);
        events.push("confirmed");
      } else {
        assert.fail("Unexpected operator release");
      }
    },
  };
  await assert.rejects(
    runLockOperator(run, {
      prefix: "/output/db-locks",
      signal: controller.signal,
      async start() {
        await exited;
        events.push("exit");
        throw new Error("Interrupted");
      },
      observe() {
        assert.fail("Abort reached observation");
      },
    }),
    { name: "AbortError" },
  );
  assert.deepEqual(events, ["ready", "stop", "exit", "confirmed"]);
});

await test("statement observer detects unrelated reader SQL and cursor continuations", () => {
  const control = "reader|shop|sd-lock-control|LOG:  statement: SELECT pid,\n\t application_name;";
  const extra = "reader|shop|unexpected|LOG:  execute query: SELECT 42";
  const fetch = "reader|shop|server-debugger|LOG:  execute fetch from portal: SELECT pid";
  const expected = [["sd-lock-control", "SELECT pid,\n application_name;"]];
  verifyLockStatements([control, fetch].join("\n"), expected);
  assert.throws(() => verifyLockStatements([control, extra, fetch].join("\n"), expected));
});

await test("failed blocker PID acquisition and close use the same aggregate", async () => {
  let observerCommand = "";
  let blockerCommand = "";
  const run = postgresLocks(
    {
      async exec(_service, args, { input } = {}) {
        if (args[0] === "timeout") return "";
        const [, , command, , dir] = args;
        if (input) {
          if (dir.endsWith("-observer")) observerCommand = input;
          else blockerCommand = input;
        }
        if (command.includes('cat "$1/$2.out"')) {
          if (dir.endsWith("-blocker")) {
            assert.match(blockerCommand, /pg_backend_pid/);
            return "invalid PID\n00000\n";
          }
          return observerCommand.includes("pg_backend_pid") ? "123\n00000\n" : "0\n00000\n";
        }
        if (dir.endsWith("-blocker") && command.includes("rm -r"))
          throw observationError("DB_CLOSE_PROBE");
        return "";
      },
    },
    500,
  );
  // The observer still closes after the combined open failure. The remaining
  // PostgreSQL state is checked separately by the integration scenario.
  run.verify = async () => {};
  await assert.rejects(
    withLock(run, () => assert.fail("Unexpected check")),
    (error) => {
      assert.equal(error.code, "DB_LOCK_CHECK_CLEANUP");
      assert.equal(error.check.code, "DB_LOCK_PID");
      assert.deepEqual(
        error.cleanup.map(({ code }) => code),
        ["DB_CLOSE_PROBE"],
      );
      return true;
    },
  );
});
