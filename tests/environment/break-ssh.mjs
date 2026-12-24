import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { observe } from "./observe.mjs";

const server = "server-1";
const runner = "test-runner";
const cases = ["streams", "drop", "timeout", "ambiguous", "permission"];

function readWork(run, path) {
  return run.observe(server, "read", path);
}

async function publishDrop(run, path, evidence, marker, signal) {
  const deadline = Date.now() + 12_000;
  for (;;) {
    signal.throwIfAborted();
    const waiting = await run.observe(server, "fifo", `${path}.wait`);
    if (waiting) {
      const bytes = await readWork(run, path);
      assert.equal(bytes, `${marker}\n`);
      signal.throwIfAborted();
      await run.publish(evidence, bytes);
      return;
    }
    assert.ok(Date.now() < deadline, "controller did not observe the append");
    await delay(25, undefined, { signal });
  }
}

function releaseWaiter(run, marker, path) {
  // The FIFO only releases this case's waiter and avoids signalling a reused PID.
  return run.exec(server, [
    "/bin/bash",
    "-ec",
    `waiting() {
      local cmdline
      local -a args
      for cmdline in /proc/[0-9]*/cmdline; do
        if mapfile -d '' -t args 2>/dev/null < "$cmdline" &&
          [[ \${args[1]-} == /home/tester/fixtures/append-wait.sh &&
             \${args[2]-} == "$1" && \${args[3]-} == "$2" ]]; then
          return 0
        fi
      done
      return 1
    }
    for ((attempt = 0; attempt < 40; attempt++)); do
      if ! waiting "$1" "$2"; then exit 0; fi
      if [[ -p "$2.wait" ]]; then
        printf '\\n' | dd of="$2.wait" oflag=nonblock conv=nocreat status=none 2>/dev/null || :
      fi
      sleep 0.05
    done
    ! waiting "$1" "$2"`,
    "ssh-exec-cleanup",
    marker,
    path,
  ]);
}

export async function runExecCases(run, initialProtected, test) {
  for (const scenario of cases) {
    const marker = randomUUID();
    const path = `/home/tester/work/${marker}`;
    const evidence = `/output/ssh-exec-${marker}`;
    const waits = scenario === "drop" || scenario === "timeout";
    const barrier = new AbortController();
    const pending = test([
      "SD_SSH_READY=ssh-exec",
      `SD_SSH_EXEC_CASE=${scenario}`,
      `SD_SSH_EXEC_MARKER=${marker}`,
    ]).finally(() => barrier.abort());
    const results = await Promise.allSettled(
      scenario === "drop"
        ? [
            pending,
            publishDrop(
              run,
              path,
              `${evidence.replace("/output/", "/evidence/")}.drop`,
              marker,
              barrier.signal,
            ),
          ]
        : [pending],
    );
    if (waits) results.push(...(await Promise.allSettled([releaseWaiter(run, marker, path)])));
    const failures = results.filter(({ status }) => status === "rejected");
    if (failures.length) {
      throw new AggregateError(
        failures.map(({ reason }) => reason),
        `ssh-exec ${scenario}`,
      );
    }

    const receipt = JSON.parse(await run.observe(runner, "read", `${evidence}.json`));
    assert.deepEqual(receipt, { scenario, marker });
    for (const { service, starts, bytes } of await observe(run, marker)) {
      assert.equal(starts, 1, `starts for ${scenario} on ${service}`);
      assert.equal(bytes, initialProtected.get(service), `protected bytes changed on ${service}`);
    }
    if (waits || scenario === "ambiguous") {
      assert.equal(await readWork(run, path), `${marker}\n`, `work bytes for ${scenario}`);
    } else {
      await run.exec(server, ["sh", "-ec", 'test ! -e "$1" && test ! -L "$1"', "sh", path]);
    }
  }
}

export async function runPluginStopCases(run, initialProtected, test) {
  for (const phase of ["before", "after"]) {
    const marker = randomUUID();
    const path = `/home/tester/work/${marker}`;
    const evidence = `/output/plugin-stop-${marker}`;
    const barrier = new AbortController();
    const pending = test([
      `SD_PLUGIN_STOP_PHASE=${phase}`,
      `SD_PLUGIN_STOP_MARKER=${marker}`,
    ]).finally(() => barrier.abort());
    const results = await Promise.allSettled(
      phase === "after"
        ? [
            pending,
            publishDrop(
              run,
              path,
              `${evidence.replace("/output/", "/evidence/")}.drop`,
              marker,
              barrier.signal,
            ),
          ]
        : [pending],
    );
    if (phase === "after") {
      results.push(...(await Promise.allSettled([releaseWaiter(run, marker, path)])));
    }
    const failures = results.filter(({ status }) => status === "rejected");
    if (failures.length) {
      throw new AggregateError(
        failures.map(({ reason }) => reason),
        `plugin-stop ${phase}`,
      );
    }

    assert.deepEqual(JSON.parse(await run.observe(runner, "read", `${evidence}.json`)), {
      phase,
      marker,
      worker: "STOPPED",
      execution: phase === "after" ? "unknown" : "denied",
      prompts: 1,
      workers: 0,
      forms: 0,
      pendingApprovals: 0,
      other: "ok",
    });
    for (const { service, starts, bytes } of await observe(run, marker)) {
      assert.equal(starts, Number(phase === "after"));
      assert.equal(bytes, initialProtected.get(service));
    }
    if (phase === "after") {
      assert.equal(await readWork(run, path), `${marker}\n`);
    } else {
      await run.exec(server, ["sh", "-ec", 'test ! -e "$1" && test ! -L "$1"', "sh", path]);
    }
  }
}
