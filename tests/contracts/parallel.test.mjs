import assert from "node:assert/strict";
import { test } from "node:test";

function assertComplete(report, scenario) {
  assert.equal(report.exitCode, 0, JSON.stringify(report));
  assert.equal(report.stage, "complete");
  assert.deepEqual(report.completed, [scenario]);
  assert.deepEqual(report.cleanup, { error: null, remaining: [] });
  assert.match(report.runId, /^sd-run-[a-f0-9-]{36}$/);
}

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
