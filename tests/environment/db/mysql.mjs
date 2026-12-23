import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { writeFile } from "../ssh.mjs";
import { databaseBarrier, reachable, runDatabaseCases } from "../db.mjs";
import { statements } from "./cases.mjs";
import {
  mysqlExtraCases,
  mysqlReaders,
  mysqlStatements,
  pairMarkers,
  pairQuery,
  pairRepeatQuery,
} from "./mysql-cases.mjs";
import { observationError, waitForDatabase } from "./observe.mjs";

const socket = "/tmp/sd-mysql.sock";
const data = "/tmp/sd-mysql-data";
const port = 3306;

export async function prepareMysql(run, service, server, ip, jumpIp, paired) {
  const maria = service === "mariadb";
  const daemon = maria ? "mariadbd" : "mysqld";
  await run.exec(
    service,
    maria
      ? [
          "mariadb-install-db",
          "--no-defaults",
          `--datadir=${data}`,
          "--auth-root-authentication-method=normal",
          "--skip-test-db",
        ]
      : [daemon, "--no-defaults", "--initialize-insecure", `--datadir=${data}`],
  );
  await run.exec(service, [
    "sh",
    "-ec",
    '"$@" >/tmp/sd-mysql.log 2>&1 </dev/null &',
    "sh",
    daemon,
    "--no-defaults",
    `--datadir=${data}`,
    `--socket=${socket}`,
    "--pid-file=/tmp/sd-mysql.pid",
    "--bind-address=0.0.0.0",
    "--port=3306",
    "--skip-name-resolve",
    "--local-infile=0",
    ...(maria ? [] : ["--mysqlx=OFF"]),
  ]);
  const client = [
    maria ? "mariadb" : "mysql",
    "--no-defaults",
    `--socket=${socket}`,
    "--user=root",
    "--batch",
    "--skip-column-names",
    "--default-character-set=utf8mb4",
  ];
  const control = (sql) => run.exec(service, client, { input: `${sql}\n` });
  await run.exec(service, [
    "timeout",
    "15",
    "sh",
    "-ec",
    'until printf "SELECT 1\\n" | "$@" >/dev/null 2>&1; do sleep 0.1; done',
    "sh",
    ...client,
  ]);
  assert.equal(await control("SELECT 1"), "1\n");
  assert.equal(await reachable(run, server, ip, port), true);
  assert.equal(await reachable(run, "test-runner", server, 2222), true);
  assert.equal(await reachable(run, "test-runner", ip, port), false);
  const fixture = await readFile(new URL(`./${service}.sql`, import.meta.url), "utf8");
  await control(fixture);
  const password = randomBytes(24).toString("hex");
  const reader = mysqlReaders[service];
  const account = `'${reader}'@'${jumpIp}'`;
  try {
    await control(`
      CREATE USER ${account} IDENTIFIED BY '${password}';
      GRANT SELECT ON shop.orders TO ${account};
      ${
        paired
          ? `
        CREATE TABLE shop.destination_marker (marker VARCHAR(40) PRIMARY KEY);
        INSERT INTO shop.destination_marker VALUES ('${pairMarkers[service]}');
        GRANT SELECT ON shop.destination_marker TO ${account};`
          : ""
      }
    `);
  } catch {
    // The server could include part of the credential setup statement in a diagnostic.
    throw observationError("DB_FIXTURE_LOGIN");
  }
  if (!maria) {
    const publicKey = await run.exec(service, ["cat", `${data}/public_key.pem`]);
    if (!publicKey.startsWith("-----BEGIN PUBLIC KEY-----"))
      throw observationError("DB_FIXTURE_KEY");
    await writeFile(run, "test-runner", "/output/mysql-public.pem", publicKey);
  }
  await control("SET GLOBAL log_output = 'TABLE'; SET GLOBAL general_log = ON;");
  return { control, password, reader, service, server, ip };
}

async function verifyRows(control) {
  assert.equal(
    await control("SELECT id, status FROM shop.orders ORDER BY id"),
    "1\tok\n2\tfailed\n3\tfailed\n",
  );
  assert.equal(
    await control("SELECT id FROM shop.orders WHERE status = 'failed' ORDER BY id"),
    "2\n3\n",
  );
}

async function verifyMysql(db, expected, authFailures) {
  const { control, reader, service, password } = db;
  await verifyRows(control);
  await waitForDatabase(
    control,
    `SELECT count(*) FROM information_schema.processlist WHERE USER = '${reader}'`,
    "0\n",
    8_000,
    "DB_CLIENT_REMAINED",
  );

  const records = await control(`
    SELECT thread_id, command_type, HEX(argument) FROM mysql.general_log
    WHERE (command_type = 'Connect' AND argument LIKE '%${reader}%')
       OR (command_type IN ('Query', 'Execute') AND user_host LIKE '${reader}[%')
    ORDER BY event_time, thread_id
  `);
  const activity = [];
  let auth = 0;
  for (const line of records.trim().split("\n").filter(Boolean)) {
    const [thread, command, hex] = line.split("\t");
    const text = Buffer.from(hex, "hex").toString("utf8");
    if (text.includes(password)) throw observationError("DB_LOG_DISCLOSURE");
    if (command === "Connect") {
      if (text.startsWith("Access denied for user ")) auth++;
    } else {
      activity.push({ thread, command, text });
    }
  }
  const seenThreads = new Set();
  const actual = activity.flatMap(({ thread, command, text }, index) => {
    const first = !seenThreads.has(thread);
    seenThreads.add(thread);
    if (first && command === "Query") {
      const next = activity.slice(index + 1).find((event) => event.thread === thread);
      if (next?.command === "Query") {
        const timeout = next.text === mysqlStatements.timeout;
        const setting =
          service === "mysql"
            ? `SET SESSION max_execution_time = ${timeout ? 1600 : 10100}`
            : `SET SESSION max_statement_time = ${timeout ? 1.6 : 10.1}`;
        if (text === setting) return [];
      }
    }
    return [text];
  });
  if (auth !== authFailures) throw observationError("DB_AUTH_OBSERVATION");
  const sql = { ...statements, ...mysqlStatements, pair: pairQuery, pairRepeat: pairRepeatQuery };
  const expectedLog = expected.map((name) => {
    if (service === "mysql") return sql[name];
    // MariaDB's general_log table escapes supplementary Unicode characters.
    return sql[name].replace(/[\u{10000}-\u{10ffff}]/gu, (character) =>
      Buffer.from(character, "utf8").reduce(
        (escaped, byte) => `${escaped}\\x${byte.toString(16).toUpperCase()}`,
        "",
      ),
    );
  });
  if (
    actual.length !== expectedLog.length ||
    actual.some((query, index) => query !== expectedLog[index])
  ) {
    throw observationError("DB_QUERY_OBSERVATION");
  }
}

export async function runMysqlCases(run, db, test) {
  const { service, control, reader, ip, server, password } = db;
  await runDatabaseCases(run, (name) => test(name, password), {
    verify: (expected, authFailures) => verifyMysql(db, expected, authFailures),
    extraCases: mysqlExtraCases,
    extraObserver: ["observerPrepared"],
    active: () =>
      waitForDatabase(
        control,
        `SELECT count(*) FROM information_schema.processlist WHERE USER = '${reader}' AND STATE = 'User sleep'`,
        "1\n",
        1_500,
        "DB_QUERY_NOT_ACTIVE",
      ),
    async stop() {
      await run.exec(service, [
        service === "mysql" ? "mysqladmin" : "mariadb-admin",
        "--no-defaults",
        `--socket=${socket}`,
        "--user=root",
        "shutdown",
      ]);
      if (await reachable(run, server, ip, port)) throw observationError("DB_PORT_REMAINED");
    },
  });
}

export async function observeMysqlPair(run, databases) {
  await databaseBarrier(run, "pair", "active", async () => {
    const deadline = Date.now() + 3_000;
    do {
      const active = await Promise.all(
        databases.map(({ control, reader }) =>
          control(`SELECT count(*) FROM information_schema.processlist
          WHERE USER = '${reader}' AND STATE = 'User sleep' AND INFO LIKE '%sd:pair%'`),
        ),
      );
      if (active.every((count) => count === "1\n")) return;
      await delay(40);
    } while (Date.now() < deadline);
    throw observationError("DB_PAIR_NOT_ACTIVE");
  });
}

export async function verifyMysqlPair(databases) {
  if (databases[0].ip === databases[1].ip) throw observationError("DB_PAIR_ADDRESS");
  for (const db of databases) {
    assert.equal(
      await db.control("SELECT marker FROM shop.destination_marker"),
      `${pairMarkers[db.service]}\n`,
    );
    await verifyMysql(db, db.service === "mysql" ? ["pair"] : ["pair", "pairRepeat"], 0);
  }
}
