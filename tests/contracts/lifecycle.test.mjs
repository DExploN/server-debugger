import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const requireReports = process.env.SD_LIFECYCLE_REPORTS === "stdin";

function syntheticReports() {
  const lockSha256 = "a".repeat(64);
  const images = {
    "server-debugger-integration:local": `sha256:${"a".repeat(64)}`,
    "server-debugger-ssh:local": `sha256:${"b".repeat(64)}`,
  };
  function run(value, stage = "complete", error = null) {
    const runId = `sd-run-${value}`;
    const exitCode = error ? 1 : 0;
    return {
      value,
      source: `export const environmentProbe = "${value}";\n`,
      marker: "ok",
      released: false,
      exitCode,
      signal: null,
      images: { ...images },
      lockSha256,
      remaining: [0, 0, 0],
      observedProject: runId,
      report: {
        runId,
        stage,
        error,
        exitCode,
        selected: ["environment"],
        completed: error ? [] : ["environment"],
        marker: error ? undefined : "ok",
        cleanup: { error: null, remaining: [] },
      },
    };
  }
  const right = run("right");
  const { value, source, marker, released } = right;
  return {
    before: run("before"),
    after: { ...run("after"), createdResources: 1 },
    stale: {
      ...run("stale", "preflight", "LOCK_MISMATCH"),
      lockSha256: "b".repeat(64),
      reason: "LOCK_MISMATCH",
      createdResources: 0,
    },
    left: run("left"),
    right,
    interrupted: run("interrupted", "test", "INTERRUPTED"),
    failed: run("failed", "test", "TEST"),
    rightWhileBlocked: {
      observed: { value, source, marker, released },
      running: true,
      counts: [1, 1, 1],
      leftCounts: [1, 1, 1],
      sameResources: true,
      disjoint: true,
    },
    sourceUnchanged: true,
  };
}

function readReports() {
  const input = readFileSync(0, "utf8");
  assert.ok(input.trim(), "Lifecycle JSON reports are required on stdin");
  return JSON.parse(input);
}

function checkSourceEdits({ before, after, stale }) {
  for (const [run, text] of [
    [before, 'export const environmentProbe = "before";\n'],
    [after, 'export const environmentProbe = "after";\n'],
  ]) {
    assert.equal(run.exitCode, 0);
    assert.equal(run.marker, "ok");
    assert.equal(run.source, text);
    assert.match(run.lockSha256, /^[a-f0-9]{64}$/);
    assert.match(run.images["server-debugger-integration:local"], /^sha256:[a-f0-9]{64}$/);
    assert.match(run.images["server-debugger-ssh:local"], /^sha256:[a-f0-9]{64}$/);
  }

  assert.equal(after.lockSha256, before.lockSha256);
  assert.deepEqual(after.images, before.images);
  assert.deepEqual(stale.images, before.images);
  assert.match(stale.lockSha256, /^[a-f0-9]{64}$/);
  assert.notEqual(stale.lockSha256, before.lockSha256);
  assert.ok(Number.isInteger(stale.exitCode) && stale.exitCode > 0);
  assert.equal(stale.reason, "LOCK_MISMATCH");
  assert.ok(
    Number.isInteger(after.createdResources) && after.createdResources > 0,
    "The successful run must have Docker create events",
  );
  assert.equal(stale.createdResources, 0, "The stale run must have no Docker create events");
}

function checkLifecycle({
  before,
  after,
  stale,
  left,
  right,
  interrupted,
  failed,
  rightWhileBlocked,
  sourceUnchanged,
}) {
  const runs = [before, after, stale, left, right, interrupted, failed];
  const projects = runs.map(({ report }) => report.runId);
  for (const project of projects) assert.match(project, /^sd-run-[a-z0-9-]+$/);
  assert.equal(new Set(projects).size, runs.length);
  for (const { exitCode, signal, report, remaining, observedProject } of runs) {
    assert.equal(signal, null);
    assert.equal(report.exitCode, exitCode);
    assert.deepEqual(report.selected, ["environment"]);
    assert.deepEqual(report.cleanup, { error: null, remaining: [] });
    assert.deepEqual(remaining, [0, 0, 0]);
    if (report.stage !== "preflight") assert.equal(observedProject, report.runId);
  }

  function outcome({ report, exitCode }) {
    const { stage, selected, completed, marker, error, cleanup } = report;
    return { stage, selected, completed, marker, error, cleanup, exitCode };
  }

  assert.deepEqual(outcome(before), {
    stage: "complete",
    selected: ["environment"],
    completed: ["environment"],
    marker: "ok",
    error: null,
    cleanup: { error: null, remaining: [] },
    exitCode: 0,
  });
  for (const run of [after, left, right]) assert.deepEqual(outcome(run), outcome(before));

  for (const [run, stage, reason] of [
    [stale, "preflight", "LOCK_MISMATCH"],
    [interrupted, "test", "INTERRUPTED"],
    [failed, "test", "TEST"],
  ]) {
    assert.ok(Number.isInteger(run.exitCode) && run.exitCode > 0);
    assert.equal(run.report.stage, stage);
    assert.equal(run.report.error, reason);
    assert.deepEqual(run.report.completed, []);
  }

  for (const [run, marker] of [
    [left, "left"],
    [right, "right"],
  ]) {
    assert.equal(run.value, marker);
    assert.equal(run.source, `export const environmentProbe = "${marker}";\n`);
    assert.equal(run.released, false);
  }
  assert.deepEqual(rightWhileBlocked.observed, {
    value: right.value,
    source: right.source,
    marker: "ok",
    released: false,
  });
  assert.equal(rightWhileBlocked.running, true);
  assert.equal(rightWhileBlocked.sameResources, true);
  assert.equal(rightWhileBlocked.disjoint, true);
  assert.ok(rightWhileBlocked.counts.every((count) => count > 0));
  assert.deepEqual(rightWhileBlocked.leftCounts, rightWhileBlocked.counts);
  assert.equal(sourceUnchanged, true);
}

const reports = requireReports ? readReports() : syntheticReports();

function reportRunnerFailure(error) {
  console.error(error);
  process.exitCode = 1;
}

// Without test isolation, the runner waits for this module to finish registering tests.
test("source edits are visible with the prepared images, but a changed lockfile is rejected", () => {
  checkSourceEdits(reports);
}).catch(reportRunnerFailure);
test("lifecycle keeps concurrent runs independent and cleans successful and negative runs", () => {
  checkLifecycle(reports);
}).catch(reportRunnerFailure);

if (!requireReports) {
  test("lifecycle rejects damaged reports", () => {
    const damaged = syntheticReports();
    damaged.after.createdResources = 0;
    assert.throws(() => checkSourceEdits(damaged), /successful run must have Docker create events/);
    damaged.after.createdResources = 1;
    damaged.stale.createdResources = 1;
    assert.throws(() => checkSourceEdits(damaged), /stale run must have no Docker create events/);
    damaged.interrupted.remaining[0] = 1;
    assert.throws(() => checkLifecycle(damaged), { code: "ERR_ASSERTION" });
  }).catch(reportRunnerFailure);
}
