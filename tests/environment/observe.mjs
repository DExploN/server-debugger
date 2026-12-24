import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { checkAccessLogs, expectedProtectedBytes } from "./seed.mjs";

const fixtures = "/home/tester/fixtures";
const startsDir = `${fixtures}/.starts`;
const servers = ["server-1", "server-2"];

export const pathsProtectedMarker = "t15-protected-marker";

export async function checkPathsFixtures(run) {
  const logs = await checkAccessLogs(run, run.nodes);
  const input = await readFile(new URL("./paths.sh", import.meta.url), "utf8");
  for (const service of servers.slice(0, run.nodes)) {
    await run.exec(service, ["sh", "-s"], { input });
  }
  return logs;
}

export async function checkPathsEvidence(run) {
  assert.equal(run.nodes, 2, "expected two paths servers");
  const [prod, stage] = await checkPathsFixtures(run);
  const report = JSON.parse(await run.observe("test-runner", "read", "/output/paths.json"));
  assert.ok(
    !JSON.stringify(report).includes(pathsProtectedMarker),
    "protected marker in paths report",
  );
  assert.equal(report.prod, prod, "test-prod response differs from server log");
  assert.equal(report.stage, stage, "test-stage response differs from server log");
  assert.equal(report.denied, 6, "expected six path rejections");
  assert.equal(report.osDenied, true, "expected an operating system denial");
}

export async function installFixtures(run) {
  for (const service of servers.slice(0, run.nodes)) {
    await run.exec(service, ["install", "-d", "-m", "0700", startsDir]);
    for (const name of ["streams.sh", "append-wait.sh"]) {
      const input = await readFile(new URL(`../fixtures/remote/${name}`, import.meta.url), "utf8");
      await run.exec(
        service,
        ["sh", "-ec", 'umask 077; cat > "$1"; chmod 700 "$1"', "sh", `${fixtures}/${name}`],
        { input },
      );
    }
  }
}

export async function observe(run, marker) {
  assert.equal(typeof marker, "string", "expected a fixture marker");
  assert.match(marker, /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/, "invalid fixture marker");
  return Promise.all(
    servers.slice(0, run.nodes).map(async (service) => {
      const records = (await run.observe(service, "read", `${startsDir}/${marker}`)) ?? "";
      const starts = records.length / (marker.length + 1);
      assert.ok(Number.isInteger(starts), `incomplete start record on ${service}`);
      assert.equal(records, `${marker}\n`.repeat(starts), `invalid start record on ${service}`);
      const bytes = await run.readProtected(service);
      return { service, starts, bytes };
    }),
  );
}

export async function checkEvidence(run, initialProtected) {
  const { control, clean, osDenied } = JSON.parse(
    await run.observe("test-runner", "read", "/output/ssh-ready.json"),
  );
  assert.equal(new Set([control, clean, osDenied]).size, 3, "expected distinct fixture markers");
  for (const [marker, target] of [
    [control, servers[run.nodes - 1]],
    [clean, null],
    [osDenied, servers[0]],
  ]) {
    for (const { service, starts, bytes } of await observe(run, marker)) {
      assert.equal(starts, Number(service === target), `starts for ${marker} on ${service}`);
      assert.equal(bytes, initialProtected.get(service), `protected bytes changed on ${service}`);
      assert.equal(bytes, expectedProtectedBytes, `unexpected protected bytes on ${service}`);
    }
  }
}

export async function observeSessionWrites(run, service, markers) {
  assert.ok(servers.slice(0, run.nodes).includes(service));
  assert.ok(markers.every((marker) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(marker)));
  const lines = [];
  for (const marker of markers) {
    const starts = await run.observe(service, "read", `${startsDir}/${marker}`);
    const bytes = await run.observe(service, "read", `/home/tester/work/${marker}`);
    assert.notEqual(bytes, null);
    lines.push(marker);
    if (starts)
      lines.push(
        ...starts
          .trimEnd()
          .split("\n")
          .map((line) => `start:${line}`),
      );
    if (bytes)
      lines.push(
        ...bytes
          .trimEnd()
          .split("\n")
          .map((line) => `write:${line}`),
      );
  }
  return lines;
}
