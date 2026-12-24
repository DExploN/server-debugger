import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { databaseBarrier, prepareReader, reachable, runPostgresLocks } from "./db.mjs";
import { observeSessionWrites } from "./observe.mjs";
import { seed } from "./seed.mjs";
import { writeFile } from "./ssh.mjs";

const stages = ["server-1", "server-2"];
const path = "/home/tester/work";
const controls = [
  "edit",
  "original",
  "deny",
  "revoke",
  "move",
  "closed",
  "live",
  "prepare",
  "finish",
];
const postgres = ["psql", "-XAt", "-v", "ON_ERROR_STOP=1", "-h", "/tmp", "-d", "shop"];
const config = "/etc/nginx/nginx.conf";

export async function sessionIsolation({ exec }) {
  const file = await exec("server-1", ["cat", `${path}/acceptance`]);
  const row = await exec("postgres", [...postgres, "-c", "SELECT marker FROM acceptance_run"]);
  return [file.trim(), row.trim()];
}

export async function runSessionCases(run, scenario, test, signal) {
  if (scenario === "reopen") return reopen(run, test, signal);
  const marker = `sd-${randomUUID()}`;
  await writeFile(run, "server-1", `${path}/acceptance`, `${marker}\n`);
  const password = await prepareReader(run);
  await writeFile(
    run,
    "server-1",
    "/home/tester/fixtures/session-stderr",
    `postgresql://reader:${password}@postgres/shop\n`,
  );
  await run.exec("postgres", postgres, {
    input: `CREATE TABLE acceptance_run (marker text);
      INSERT INTO acceptance_run VALUES ('${marker}');
      CREATE TABLE acceptance_cells (left_cell text, right_cell text);
      INSERT INTO acceptance_cells VALUES
        ('${marker}-left1','${marker}-right1'), ('${marker}-left2','${marker}-right2');
      GRANT SELECT ON acceptance_run, acceptance_cells TO reader;`,
  });
  assert.deepEqual(await sessionIsolation(run), [marker, marker]);

  for (const name of controls) {
    for (const service of stages) await writeFile(run, service, `${path}/${marker}-${name}`, "");
  }
  async function verify(expected) {
    await Promise.all(
      stages.map(async (service) => {
        const markers = controls.map((name) => `${marker}-${name}`);
        const lines = await observeSessionWrites(run, service, markers);
        assert.deepEqual(
          lines,
          controls.flatMap((name, index) => {
            const id = markers[index];
            return service === "server-1" && expected.includes(name)
              ? [id, `start:${id}`, `write:${id}`]
              : [id];
          }),
        );
      }),
    );
  }

  const privateCells = ["left1", "right1", "left2", "right2"].map((name) => `${marker}-${name}`);
  const running = test([`SD_SESSION_MARKER=${marker}`], { password, privateCells });
  const exited = running.then(() => {
    throw new Error("Missing session checkpoint");
  });
  const observed = (async () => {
    const phase = async (name, check) => {
      await Promise.race([databaseBarrier(run, scenario, name, check), exited]);
    };
    await phase("after-edit", () => verify(["edit"]));
    await phase("await-start", async () => {
      await run.exec("server-1", [
        "timeout",
        "8",
        "sh",
        "-ec",
        'until test -p "$1"; do sleep 0.05; done',
        "sh",
        `${path}/${marker}-live.wait`,
      ]);
      await verify(["edit", "live"]);
    });
    await phase("after-start", async () => {
      await run.exec("server-1", [
        "timeout",
        "3",
        "sh",
        "-ec",
        'test -p "$1"; printf "go\\n" > "$1"',
        "sh",
        `${path}/${marker}-live.wait`,
      ]);
    });
    await phase("before-faults", () => verify(["edit", "live"]));
    await phase("after-prepare", () => verify(["edit", "live"]));
    await phase("after-prepare-reopen", () => verify(["edit", "live"]));
    await phase("after-finish", () => verify(["edit", "live", "finish"]));
    await phase("after-finish-reopen", () => verify(["edit", "live", "finish"]));
    await phase("after-import", () => verify(["edit", "live", "finish"]));
  })();
  const checks = await Promise.allSettled([running, observed]);
  for (const check of checks) if (check.status === "rejected") throw check.reason;
  assert.deepEqual(await sessionIsolation(run), [marker, marker]);
  const operatorReport = JSON.parse(
    await run.exec("test-runner", ["cat", "/output/sessions.json"]),
  );
  assert.deepEqual(operatorReport, {
    status: "ok",
    chronology: [
      [1, "SSH"],
      [2, "SFTP"],
      [3, "SQL"],
    ],
  });
  const log = await run.exec("postgres", ["cat", "/tmp/sd-postgres.log"]);
  assert.equal(log.includes(password), false, "PostgreSQL log disclosed login data");
  assert.equal((log.match(/password authentication failed for user "reader"/g) ?? []).length, 1);
  assert.deepEqual(
    Array.from(
      log.matchAll(
        /^reader\|shop\|server-debugger\|LOG: +(?:statement|execute [^ ]+): (SELECT [^\n]*)/gm,
      ),
      ([, sql]) => sql,
    ),
    [
      "SELECT left_cell, right_cell FROM acceptance_cells ORDER BY left_cell",
      "SELECT left_cell, right_cell FROM acceptance_cells ORDER BY left_cell",
      "SELECT marker FROM acceptance_run",
      "SELECT marker FROM acceptance_run",
      "SELECT left_cell, right_cell FROM acceptance_cells ORDER BY left_cell",
    ],
  );
  return {
    marker,
    probe: () =>
      test([`SD_SESSION_MARKER=${marker}`, "SD_SESSION_PROBE=1"], { password, privateCells }),
  };
}

async function reopen(run, test, signal) {
  const initial = await Promise.all(stages.map((service) => run.exec(service, ["cat", config])));
  const entries = await run.exec("server-1", ["grep", " 502 ", "/var/log/nginx/access.log"]);
  await writeFile(run, "test-runner", "/output/reopen-502", entries);
  await runPostgresLocks(
    run,
    ({ waiter, blocker }, password, lockPrefix) =>
      test(
        [`SD_DB_WAITER=${waiter}`, `SD_DB_BLOCKER=${blocker}`, `SD_DB_LOCK_PREFIX=${lockPrefix}`],
        { password, lockPrefix },
      ),
    signal,
  );
  const running = test([]);
  const exited = running.then(() => {
    throw new Error("Missing reopen checkpoint");
  });
  const observed = (async () => {
    const phase = async (name, check) => {
      await Promise.race([databaseBarrier(run, "reopen", name, check), exited]);
    };
    const configs = () => Promise.all(stages.map((service) => run.exec(service, ["cat", config])));
    await phase("cancelled", async () => assert.deepEqual(await configs(), initial));
    await phase("reopened", async () => {
      assert.deepEqual(await configs(), [initial[1], initial[1]]);
      await seed(run, 2);
      assert.deepEqual(await configs(), initial);
    });
    await phase("restored", async () => {
      await run.exec("server-1", ["sh", "-ec", 'kill "$(cat /home/tester/.ssh/sshd.pid)"']);
      assert.equal(await reachable(run, "test-runner", "server-1", 2222), false);
      assert.equal(await reachable(run, "test-runner", "server-2", 2222), true);
    });
  })();
  const results = await Promise.allSettled([running, observed]);
  for (const result of results) if (result.status === "rejected") throw result.reason;
}
