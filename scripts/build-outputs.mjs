import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const entries = {
  main: "index.cjs",
  preload: "index.cjs",
  renderer: "index.html",
  workers: "index.cjs",
};
const workerBinaries = ["plugin-install", "plugin-launcher", "sandbox.node"];

export function buildOutputs(output) {
  const hash = createHash("sha256");
  const targets = Object.entries(entries).map(([target, entry]) => {
    const directory = join(output, "dist", target);
    assert(lstatSync(directory).isDirectory(), `Invalid build directory: ${target}`);
    const graph = JSON.parse(readFileSync(join(directory, "graph.json"), "utf8"));
    assert(graph.chunks.length > 0);
    const names = [
      ...new Set([
        entry,
        "graph.json",
        ...graph.styles,
        ...graph.chunks.map(({ file }) => file),
        ...(target === "workers" && process.platform === "linux" && process.arch === "x64"
          ? workerBinaries
          : []),
      ]),
    ].sort((left, right) => left.localeCompare(right, "en"));
    for (const name of names) {
      assert(/^(?:assets\/)?[\w.-]+$/.test(name) && name !== "." && name !== "..");
      const file = join(directory, name);
      assert(lstatSync(file).isFile(), `Invalid output file: ${target}/${name}`);
      const bytes = readFileSync(file);
      hash.update(JSON.stringify([target, name, bytes.length])).update(bytes);
    }
    return { target, directory, names, externals: graph.externals };
  });
  return { targets, digest: hash.digest("hex") };
}

export function sealBuild(output, runId) {
  const receipt = { runId, digest: buildOutputs(output).digest };
  writeFileSync(join(output, "dist", "build.json"), JSON.stringify(receipt), { mode: 0o600 });
  return receipt;
}

export function checkBuild(output, runId) {
  const receipt = JSON.parse(readFileSync(join(output, "dist", "build.json"), "utf8"));
  const build = buildOutputs(output);
  assert(/^[a-f0-9-]{36}$/.test(receipt.runId), "Invalid build ID");
  assert(!runId || receipt.runId === runId, "Build belongs to another verification run");
  assert.equal(receipt.digest, build.digest, "Build outputs changed");
  return { ...build, runId: receipt.runId };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  sealBuild(resolve(process.env.SD_OUT ?? "."), process.env.SD_VERIFY_RUN ?? randomUUID());
}
