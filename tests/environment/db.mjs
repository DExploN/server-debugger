import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { databaseCases, submittedStatements } from "./db/cases.mjs";
import { readerLocks, verifyPostgres, waitForPostgres } from "./db/observe.mjs";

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

async function reachable(run, source, host, port) {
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

export async function runPostgresCases(run, ip, test) {
  const psql = ["psql", "-XAt", "-v", "ON_ERROR_STOP=1", "-h", "/tmp"];
  const fixture = await readFile(new URL("./db/postgres.sql", import.meta.url), "utf8");
  await run.exec(service, [...psql, "-d", "postgres"], { input: fixture });
  const password = randomBytes(24).toString("hex");
  await run.exec(service, [...psql, "-d", "shop", "-c", "\\password reader"], {
    input: `${password}\n${password}\n`,
  });
  const controlQuery = (sql) => run.exec(service, [...psql, "-d", "shop", "-c", sql]);
  const expected = [];
  const check = (authFailures) =>
    verifyPostgres(run, controlQuery, expected, authFailures, password);
  let authFailures = 0;

  async function barrier(name, phase, observe) {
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

  async function inspectDuringTest(name, observe) {
    const checks = await Promise.allSettled([test(name, password), observe()]);
    for (const result of checks) {
      if (result.status === "rejected") throw result.reason;
    }
  }

  for (const name of databaseCases) {
    if (submittedStatements.includes(name)) expected.push(name);
    if (name === "auth") authFailures++;
    await inspectDuringTest(name, async () => {
      if (name === "activeClose") {
        await barrier(name, "active", () =>
          waitForPostgres(
            controlQuery,
            `SELECT count(*) ${readerLocks} AND a.state = 'active' AND a.wait_event = 'PgSleep'`,
            "1\n",
            1_500,
            "DB_QUERY_NOT_ACTIVE",
          ),
        );
      }
      await barrier(name, "checked", () => check(authFailures));
    });
  }
  await inspectDuringTest("observer", () =>
    barrier("observer", "checked", async () => {
      try {
        await check(authFailures);
        throw Object.assign(new Error("Observer accepted extra SQL"), {
          code: "DB_OBSERVER_BLIND",
        });
      } catch (error) {
        if (error?.code !== "DB_QUERY_OBSERVATION") throw error;
      }
      expected.push("observerStatement");
      await check(authFailures);
    }),
  );
  // Run the port-down case while the same trusted connection ID still exists.
  await inspectDuringTest("downLive", () =>
    barrier("downLive", "active", async () => {
      expected.push("liveControl");
      await check(authFailures);
      await stopPostgres(run, ip);
    }),
  );
  await test("down", password);
}
