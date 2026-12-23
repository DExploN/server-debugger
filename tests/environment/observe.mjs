import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { expectedProtectedBytes } from "./seed.mjs";

const fixtures = "/home/tester/fixtures";
const startsDir = `${fixtures}/.starts`;
const servers = ["server-1", "server-2"];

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
      const records = await run.exec(service, [
        "sh",
        "-ec",
        'test -d "$1"; if test -e "$2" || test -L "$2"; then cat "$2"; fi',
        "sh",
        startsDir,
        `${startsDir}/${marker}`,
      ]);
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
    await run.exec("test-runner", ["cat", "/output/ssh-ready.json"]),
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
