import assert from "node:assert/strict";
import { test } from "node:test";
import { playwrightCases, verify } from "../../scripts/verify.mjs";
import { fixture } from "../fixtures/verify.mjs";

await test("no green on missing suite or case", async () => {
  for (const fault of [
    "engine",
    "empty",
    "assertion",
    "cleanup",
    "preload",
    "link",
    "skip",
    "absent",
    "duplicate",
    "stale",
    "stale-dist",
    "changed-dist",
    "missing-receipt",
    "no-cases",
    "foreign-step",
    "foreign-run",
  ]) {
    const report = await verify(fixture(fault));
    assert.equal(report.exitCode, 1, fault);
    if (["stale", "preload", "stale-dist", "changed-dist"].includes(fault)) {
      assert.deepEqual(report.packageSteps, ["desktop", "package:dir"]);
    }
  }
  const complete = await verify(fixture());
  assert.equal(complete.exitCode, 0);
  assert.deepEqual(complete.packageSteps, ["desktop", "package:dir", "artifact"]);
  assert.deepEqual(complete.missingScenarios, []);
  assert.deepEqual(complete.remainingResources, []);

  const cases = playwrightCases([
    {
      title: "investigation.spec.ts",
      suites: ["mouse", "keyboard"].map((title) => ({
        title,
        specs: [
          {
            file: "investigation.spec.ts",
            title: "read both targets",
            tests: [{ projectName: "desktop" }],
          },
        ],
      })),
    },
  ]);
  assert.deepEqual(
    cases.map(({ id }) => JSON.parse(id)[3]),
    ["mouse", "keyboard"],
  );
});
