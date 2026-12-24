import assert from "node:assert/strict";
import { waitReady } from "./readiness.mjs";
import { randomUUID } from "node:crypto";
import { observeSessionWrites } from "./observe.mjs";
import { seed } from "./seed.mjs";
import { reachable, writeFile } from "./ssh.mjs";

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
const config = "/etc/nginx/nginx.conf";

export async function sessionIsolation({ exec }) {
  return Promise.all(
    stages.map(async (service) => (await exec(service, ["cat", `${path}/acceptance`])).trim()),
  );
}

export async function runSessionCases(run, scenario, test) {
  if (scenario === "reopen") return reopen(run, test);
  const marker = `sd-${randomUUID()}`;
  await writeFile(run, "server-1", `${path}/acceptance`, `${marker}\n`);
  await writeFile(run, "server-2", `${path}/acceptance`, `${marker}\n`);
  await writeFile(
    run,
    "server-1",
    "/home/tester/fixtures/session-stderr",
    `${marker}-private-stderr\n`,
  );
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

  const completion = new AbortController();
  const signal = AbortSignal.any([run.signal, completion.signal].filter(Boolean));
  const running = test([`SD_SESSION_MARKER=${marker}`], [`${marker}-private-stderr`]).finally(() =>
    completion.abort(),
  );
  const observed = (async () => {
    const phase = async (name, check) => {
      await sessionBarrier(run, scenario, name, check, signal);
    };
    await phase("after-edit", () => verify(["edit"]));
    await phase("await-start", async () => {
      await waitFor(run, "server-1", "fifo", `${path}/${marker}-live.wait`, 8000, signal);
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
    await run.observe("test-runner", "read", "/output/sessions.json"),
  );
  assert.deepEqual(operatorReport, {
    status: "ok",
    chronology: [
      [1, "SSH"],
      [2, "SFTP"],
      [3, "SSH"],
    ],
  });
  return {
    marker,
    probe: () =>
      test([`SD_SESSION_MARKER=${marker}`, "SD_SESSION_PROBE=1"], [`${marker}-private-stderr`]),
  };
}

async function reopen(run, test) {
  const initial = await Promise.all(stages.map((service) => run.observe(service, "read", config)));
  const entries = await run.exec("server-1", ["grep", " 502 ", "/var/log/nginx/access.log"]);
  await writeFile(run, "test-runner", "/output/reopen-502", entries);
  const completion = new AbortController();
  const signal = AbortSignal.any([run.signal, completion.signal].filter(Boolean));
  const running = test([]).finally(() => completion.abort());
  const observed = (async () => {
    const phase = async (name, check) => {
      await sessionBarrier(run, "reopen", name, check, signal);
    };
    const configs = () =>
      Promise.all(stages.map((service) => run.observe(service, "read", config)));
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

async function sessionBarrier(run, name, phase, observe, signal) {
  const marker = `/output/session-${name}-${phase}`;
  await waitFor(run, "test-runner", "ready", `${marker}.ready`, 12000, signal);
  try {
    signal.throwIfAborted();
    await observe();
  } finally {
    await run.exec("test-runner", ["touch", `${marker}.go`]);
  }
}

function waitFor(run, service, op, path, timeout, signal) {
  return waitReady((stop) => run.observe(service, op, path, stop), {
    timeout,
    signal,
    code: "CHECKPOINT",
  });
}
