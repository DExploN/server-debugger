import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

await test("packaged SSH diagnostic chat", () => {
  assert.equal(process.env.SD_SSH_WINDOW, "1");
  assert.equal(process.env.SD_OUT, "/output");
  const exec = (file, args) => execFileSync(file, args, { encoding: "utf8", timeout: 90_000 });
  exec("pnpm", ["build"]);
  exec("pnpm", ["exec", "vite", "build", "--configLoader", "native", "--mode", "project-test"]);
  exec("node", ["scripts/build-outputs.mjs"]);
  exec("pnpm", ["package:dir"]);
  const packagePath = join(process.env.SD_OUT, "package");
  const { runId, buildDigest } = JSON.parse(
    readFileSync(join(packagePath, "resources/app/package.json"), "utf8"),
  );
  exec("xvfb-run", [
    "-a",
    "env",
    "SD_E2E_CONTAINER=1",
    "TMPDIR=/output",
    "pnpm",
    "exec",
    "playwright",
    "test",
    "--project=ssh-window",
    "--reporter=line",
  ]);
  writeFileSync(
    "/output/window-package.json",
    JSON.stringify({
      entry: join(packagePath, "start"),
      runId,
      buildDigest,
      codexVersion: process.env.SD_SSH_WINDOW_CODEX_VERSION,
    }),
  );
});
