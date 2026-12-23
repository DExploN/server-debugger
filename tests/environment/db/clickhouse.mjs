import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { databaseCheckpoints, reachable } from "../db.mjs";
import { writeFile } from "../ssh.mjs";
import {
  clickhouseExtraCases,
  databaseCases,
  statementsFor,
  submittedStatements,
} from "./cases.mjs";
import { verifyClickhouse, waitForDatabase } from "./observe.mjs";

const service = "clickhouse";
const root = "/tmp/sd-clickhouse";
const port = 8123;

const config = `<clickhouse>
  <logger><level>warning</level><errorlog>${root}/error.log</errorlog></logger>
  <display_name>server-debugger-fixture</display_name>
  <listen_host>0.0.0.0</listen_host><http_port>${port}</http_port>
  <path>${root}/data/</path><tmp_path>${root}/tmp/</tmp_path>
  <user_files_path>${root}/files/</user_files_path>
  <format_schema_path>${root}/schemas/</format_schema_path>
  <users_config>${root}/users.xml</users_config>
  <background_schedule_pool_size>16</background_schedule_pool_size>
  <query_log><database>system</database><table>query_log</table></query_log>
</clickhouse>`;

function users(jumpIp, hash) {
  function reader(name, profile, extraGrant = "") {
    return `<${name}>
      <password_sha256_hex>${hash}</password_sha256_hex>
      <networks><ip>${jumpIp}/32</ip></networks>
      <profile>${profile}</profile>
      <grants><query>GRANT SELECT ON shop.orders</query>${extraGrant}</grants>
    </${name}>`;
  }
  return `<clickhouse>
  <profiles>
    <default><log_queries>1</log_queries><http_response_buffer_size>65536</http_response_buffer_size></default>
    <strict_readonly><profile>default</profile><readonly>1</readonly></strict_readonly>
  </profiles>
  <users>
    <default><password/><networks><ip>127.0.0.1</ip></networks><profile>default</profile><access_management>1</access_management></default>
    ${reader("reader", "default")}
    ${reader("strict_reader", "strict_readonly")}
    ${reader("user_inspector", "default", "<query>GRANT SHOW USERS ON *.*</query>")}
  </users>
</clickhouse>`;
}

function controlQuery(run, sql, database = "shop") {
  return run.exec(
    service,
    [
      "sh",
      "-ec",
      'umask 077; input=$(mktemp); trap \'rm -f "$input"\' EXIT; cat >"$input"; wget -qO- -T 5 -t 1 --post-file="$input" "$1"',
      "sh",
      `http://127.0.0.1:${port}/?database=${database}`,
    ],
    { input: sql },
  );
}

export async function prepareClickhouse(run, ip, jumpIp) {
  const password = randomBytes(24).toString("hex");
  const hash = createHash("sha256").update(password).digest("hex");
  await run.exec(service, ["mkdir", "-m", "700", root]);
  await writeFile(run, service, `${root}/config.xml`, config);
  await writeFile(run, service, `${root}/users.xml`, users(jumpIp, hash));
  await run.exec(service, [
    "clickhouse",
    "server",
    "--daemon",
    "--pid-file",
    `${root}/pid`,
    "--config-file",
    `${root}/config.xml`,
  ]);

  const deadline = Date.now() + 10_000;
  for (;;) {
    const ready = await controlQuery(run, "SELECT 1", "default").catch(() => "");
    if (ready === "1\n") break;
    if (Date.now() >= deadline) throw new Error("ClickHouse did not become ready");
    await delay(100);
  }
  assert.equal(await reachable(run, "server-1", ip, port), true);
  assert.equal(await reachable(run, "test-runner", ip, port), false);
  assert.equal(await reachable(run, "test-runner", "server-1", 2222), true);

  const fixture = await readFile(new URL("./clickhouse.sql", import.meta.url), "utf8");
  for (const sql of fixture.trim().split("\n")) await controlQuery(run, sql, "default");

  for (const username of ["reader", "strict_reader"]) {
    const grants = await controlQuery(run, `SHOW GRANTS FOR ${username}`);
    assert.equal(grants, `GRANT SELECT ON shop.orders TO ${username}\n`);
  }
  await verifyClickhouse(run, (sql) => controlQuery(run, sql), [], 0, password);
  return password;
}

async function stopClickhouse(run, ip) {
  await run.exec(service, ["sh", "-ec", 'kill "$(cat "$1")"', "sh", `${root}/pid`]);
  const deadline = Date.now() + 5_000;
  while (await reachable(run, "server-1", ip, port)) {
    if (Date.now() >= deadline) throw new Error("ClickHouse still accepts TCP connections");
    await delay(50);
  }
}

export async function runClickhouseCases(run, ip, password, test) {
  const query = (sql) => controlQuery(run, sql);
  const statements = statementsFor(service);
  const expected = [];
  let authFailures = 0;
  const check = () => verifyClickhouse(run, query, expected, authFailures, password);
  const { barrier, inspectDuringTest } = databaseCheckpoints(run, test, password);
  for (const name of [...databaseCases, ...clickhouseExtraCases]) {
    if (submittedStatements.includes(name) || clickhouseExtraCases.includes(name))
      expected.push(statements[name]);
    if (name === "auth") authFailures++;
    await inspectDuringTest(name, async () => {
      if (name === "activeClose") {
        await barrier(name, "active", () =>
          waitForDatabase(
            query,
            "SELECT count() FROM system.processes WHERE user = 'reader'",
            "1\n",
            1500,
            "DB_QUERY_NOT_ACTIVE",
          ),
        );
      }
      await barrier(name, "checked", check);
    });
  }
  await inspectDuringTest("observer", () =>
    barrier("observer", "checked", async () => {
      await assert.rejects(check, { code: "DB_QUERY_OBSERVATION" });
      expected.push(statements.observerStatement);
      await check();
    }),
  );
  await inspectDuringTest("downLive", () =>
    barrier("downLive", "active", async () => {
      expected.push(statements.liveControl);
      await check();
      await stopClickhouse(run, ip);
    }),
  );
  await test("down", password);
}
