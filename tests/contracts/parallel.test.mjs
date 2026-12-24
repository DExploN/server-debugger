import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { run } from "../../scripts/integration.mjs";
import { workspaceMounts } from "../environment/inputs.mjs";
import { sessionIsolation } from "../environment/session-cases.mjs";

function assertComplete(report, scenario) {
  assert.equal(report.exitCode, 0, JSON.stringify(report));
  assert.equal(report.stage, "complete");
  assert.deepEqual(report.completed, [scenario]);
  assert.deepEqual(report.cleanup, { error: null, remaining: [] });
  assert.match(report.runId, /^sd-run-[a-f0-9-]{36}$/);
}

function start(scenario) {
  let ready;
  let release;
  const entered = new Promise((resolve) => {
    ready = resolve;
  });
  const resume = new Promise((resolve) => {
    release = resolve;
  });
  const done = run([scenario], {
    async onReady(context) {
      ready(context);
      await resume;
    },
  });
  const context = Promise.race([
    entered,
    done.then((report) => {
      throw new Error(`Run exited before observation: ${JSON.stringify(report)}`);
    }),
  ]);
  return { context, release, done };
}

function snapshot() {
  const digest = createHash("sha256");
  workspaceMounts(process.cwd(), (path, bytes) => {
    digest.update(JSON.stringify([path, bytes.length]));
    digest.update(bytes);
  });
  return digest.digest("hex");
}

if (!existsSync("/.dockerenv")) {
  await test(
    "parallel acceptance keeps independent files and SQL rows through cleanup",
    { timeout: 180_000 },
    async () => {
      const original = snapshot();
      const left = start("sessions");
      const right = start("sessions");
      try {
        const [a, b] = await Promise.all([left.context, right.context]);
        assert.notEqual(a.runId, b.runId);
        const [first, second] = await Promise.all([sessionIsolation(a), sessionIsolation(b)]);
        assert.equal(first[0], first[1]);
        assert.equal(second[0], second[1]);
        assert.notEqual(first[0], second[0]);
        assert.equal(typeof b.probeClient, "function");
        await b.probeClient();
        left.release();
        const firstReport = await left.done;
        assertComplete(firstReport, "sessions");
        assert.equal(firstReport.runId, a.runId);
        assert.equal(firstReport.marker, first[0]);
        assert.deepEqual(await sessionIsolation(b), second);
        await b.probeClient();
        right.release();
        const secondReport = await right.done;
        assertComplete(secondReport, "sessions");
        assert.equal(secondReport.runId, b.runId);
        assert.equal(secondReport.marker, second[0]);
      } finally {
        left.release();
        right.release();
        await Promise.allSettled([left.done, right.done]);
      }
      let failedRun;
      const refused = await run(["environment"], {
        onReady({ runId }) {
          failedRun = runId;
          throw Object.assign(new Error("Synthetic observation failure"), { code: "ASSERT" });
        },
      });
      assert.equal(refused.runId, failedRun);
      assert.equal(refused.exitCode, 1);
      assert.equal(refused.error, "ASSERT");
      assert.deepEqual(refused.completed, []);
      assert.deepEqual(refused.cleanup, { error: null, remaining: [] });
      assert.equal(snapshot(), original);
    },
  );
} else {
  await test("parallel acceptance reports require completion and cleanup", () => {
    const report = {
      runId: "sd-run-00000000-0000-4000-8000-000000000001",
      stage: "complete",
      completed: ["sessions"],
      cleanup: { error: null, remaining: [] },
      exitCode: 0,
    };
    assert.doesNotThrow(() => assertComplete(report, "sessions"));
    assert.throws(() => assertComplete({ ...report, completed: [] }, "sessions"));
    assert.throws(() =>
      assertComplete(
        {
          ...report,
          cleanup: { error: "CLEANUP", remaining: [report.runId] },
        },
        "sessions",
      ),
    );
  });
}
