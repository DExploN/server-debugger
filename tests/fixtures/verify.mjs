import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { caseSuites, checkPackage } from "../../scripts/verify.mjs";
import { checkBuild, entries, sealBuild } from "../../scripts/build-outputs.mjs";

export function fixture(fault) {
  const runId = "11111111-1111-4111-8111-111111111111";
  const previous = "22222222-2222-4222-8222-222222222222";
  const cases = ["case:one", "case:two"];
  const root = mkdtempSync(join(tmpdir(), "sd-verify-fixture-"));
  function write(file, body) {
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, body);
    return target;
  }
  return {
    runId,
    expected: { integration: ["ready-one"], unit: cases },
    run(step) {
      const receipt = { runId, step, exitCode: 0 };
      switch (step) {
        case "integration":
          return {
            ...receipt,
            expected: ["ready-one"],
            cases: fault === "engine" ? [] : [{ id: "ready-one", status: "pass" }],
          };
        case "unit":
          return {
            ...receipt,
            expected: cases,
            exitCode: fault === "assertion" ? 1 : 0,
            cases: (fault === "empty"
              ? []
              : fault === "absent"
                ? cases.slice(0, 1)
                : fault === "duplicate"
                  ? [cases[0], cases[0]]
                  : cases
            ).map((id) => ({
              id,
              status: fault === "skip" && id === cases[1] ? "skip" : "pass",
            })),
          };
        case "package:dir": {
          for (const [target, entry] of Object.entries(entries)) {
            write(`dist/${target}/${entry}`, "fixture");
            write(
              `dist/${target}/graph.json`,
              JSON.stringify({
                chunks: [{ file: entry }],
                styles: [],
                externals: [],
              }),
            );
          }
          for (const file of ["plugin-launcher", "sandbox.node", "ssh-io.node"])
            write(`dist/workers/${file}`, "fixture");
          sealBuild(root, fault === "stale-dist" ? previous : runId);
          if (fault === "changed-dist") write("dist/preload/index.cjs", "changed");
          checkBuild(root, runId);
          write(
            "package/resources/app/package.json",
            JSON.stringify({
              runId: fault === "stale" ? previous : runId,
            }),
          );
          const prefix = "package/resources/app/dist";
          for (const entry of [
            "main/index.cjs",
            "preload/index.cjs",
            "renderer/index.html",
            "workers/index.cjs",
          ])
            write(`${prefix}/${entry}`, "fixture");
          if (fault === "preload") rmSync(join(root, prefix, "preload/index.cjs"));
          checkPackage(join(root, "package"), runId);
          return receipt;
        }
        case "docs": {
          write(
            "README.md",
            "[Docs](docs/README.md) [Rules](AGENTS.md) [Plugins](workspace/plugins/README.md)",
          );
          write("docs/README.md", fault === "link" ? "[Up](../missing.md)" : "[Up](../README.md)");
          write("AGENTS.md", "# Rules");
          write("workspace/plugins/README.md", "# Plugins");
          const test = fileURLToPath(new URL("../contracts/docs.test.mjs", import.meta.url));
          const child = spawnSync(process.execPath, ["--test", test], {
            cwd: root,
            env: { HOME: root, PATH: "/usr/bin:/bin" },
          });
          return {
            ...receipt,
            exitCode: child.status ?? 1,
            expected: [step],
            cases: [{ id: step, status: "pass" }],
          };
        }
        default:
          if (step === "ui") {
            if (fault === "missing-receipt") return undefined;
            if (fault === "no-cases") return receipt;
            if (fault === "foreign-step") receipt.step = "unit";
            if (fault === "foreign-run") receipt.runId = previous;
          }
          return caseSuites.includes(step)
            ? { ...receipt, expected: [step], cases: [{ id: step, status: "pass" }] }
            : receipt;
      }
    },
    cleanup() {
      rmSync(root, { recursive: true });
      return { remaining: fault === "cleanup" ? ["container"] : [], errors: [] };
    },
  };
}
