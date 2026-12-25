// Temporary profiling for verify's compound check and documentation stages.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const step = process.argv[2];
const checks =
  step === "docs"
    ? [["documentation", process.execPath, "--test", "tests/contracts/docs.test.mjs"]]
    : [
        ...["core", "host", "main", "preload", "renderer", "tests", "plugin"].map((project) => [
          `types:${project}`,
          "pnpm",
          "exec",
          "tsc",
          "--noEmit",
          "-p",
          `tsconfig.${project}.json`,
        ]),
        ["lint", "pnpm", "check:lint"],
        ["format", "pnpm", "check:format"],
        ["imports", process.execPath, "scripts/check-imports.mjs"],
        ["build contracts", process.execPath, "--test", "tests/contracts/build.test.mjs"],
      ];
const evidence = [];
for (const [name, program, ...args] of checks) {
  if (args.includes("--test"))
    args.splice(1, 0, "--test-reporter=./tests/fixtures/verify-reporter.mjs");
  const started = performance.now();
  const result = spawnSync(program, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  const durationMs = performance.now() - started;
  const exitCode = result.status ?? 1;
  evidence.push({ name, durationMs, exitCode, stdout: result.stdout });
  if (result.stdout) process.stdout.write(result.stdout);
  if (exitCode) process.exitCode = 1;
}
writeFileSync(join(process.env.SD_OUT, `${step}-timings.json`), JSON.stringify(evidence));
