import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { generateKey, writeFile } from "./ssh.mjs";

const runner = "test-runner";
const server = "server-1";
const clientDir = "/home/node/.ssh";
const serverDir = "/home/tester/.ssh";
const knownHosts = `${clientDir}/known_hosts`;
const authorizedKeys = `${serverDir}/authorized_keys`;
const logPath = `${serverDir}/trust.log`;
const markerPath = `${serverDir}/trust-marker`;
const startsDir = "/home/tester/fixtures/.starts";
const commandPath = `${serverDir}/trust-hostname`;

export async function prepareTrustServer(run) {
  await run.exec(server, ["install", "-d", "-m", "0700", serverDir, startsDir]);
  await writeFile(
    run,
    server,
    commandPath,
    `#!/bin/sh
set -eu
test "\${SSH_ORIGINAL_COMMAND-}" = /usr/bin/hostname
read -r marker < "${markerPath}"
printf '%s\\n' "$marker" >> "${startsDir}/$marker"
exec /usr/bin/hostname
`,
  );
  await run.exec(server, ["chmod", "700", commandPath]);
  return ["-E", logPath, "-o", "LogLevel=VERBOSE", "-o", `ForceCommand=${commandPath}`];
}

export async function runTrustCases(run, test) {
  const read = (service, path) => run.exec(service, ["cat", path]);
  const enrolledHost = await read(runner, knownHosts);
  const enrolledClient = await read(server, authorizedKeys);
  const otherKey = await generateKey(run, runner, `${clientDir}/unrelated_ed25519`);
  const [, fingerprint] = (
    await run.exec(runner, ["ssh-keygen", "-lf", `${clientDir}/id_ed25519.pub`])
  ).split(/\s+/);
  assert.match(fingerprint, /^SHA256:[A-Za-z0-9+/]+$/);
  const hostname = (await run.exec(server, ["/usr/bin/hostname"])).trimEnd();

  for (const [name, host, client, starts] of [
    ["trusted", enrolledHost, enrolledClient, 1],
    ["missing", "", enrolledClient, 0],
    ["replaced", `${server} ${otherKey}\n`, enrolledClient, 0],
    ["bad-client", enrolledHost, `${otherKey}\n`, 0],
  ]) {
    const marker = randomUUID();
    const logBefore = name === "bad-client" ? await read(server, logPath) : "";
    let failure;
    try {
      if (host !== enrolledHost) await writeFile(run, runner, knownHosts, host);
      if (client !== enrolledClient) await writeFile(run, server, authorizedKeys, client);
      await writeFile(run, server, markerPath, `${marker}\n`);
      await test([
        `SD_SSH_TRUST_CASE=${name}`,
        `SD_SSH_TRUST_MARKER=${marker}`,
        `SD_SSH_TRUST_HOSTNAME=${hostname}`,
      ]);
      assert.deepEqual(JSON.parse(await read(runner, `/output/ssh-trust-${name}.json`)), {
        marker,
      });
      const records = await run.exec(server, [
        "sh",
        "-ec",
        'test -d "$1"; if test -e "$2" || test -L "$2"; then cat "$2"; fi',
        "sh",
        startsDir,
        `${startsDir}/${marker}`,
      ]);
      assert.equal(records, `${marker}\n`.repeat(starts), `hostname starts in ${name}`);
      assert.equal(await read(runner, knownHosts), host, `known_hosts changed in ${name}`);
      assert.equal(
        await read(server, authorizedKeys),
        client,
        `authorized_keys changed in ${name}`,
      );
      if (name === "bad-client") {
        const log = await read(server, logPath);
        assert.ok(log.startsWith(logBefore), "sshd log changed during the test");
        const attempts = log
          .slice(logBefore.length)
          .split("\n")
          .filter((line) => /^(?:Failed|Accepted|Postponed|Partial) publickey /.test(line));
        assert.deepEqual(
          attempts.map((line) => line.match(/^Failed publickey for tester .*: ED25519 (\S+)/)?.[1]),
          [fingerprint],
          "expected exactly one refused public key for tester",
        );
      }
    } catch (error) {
      failure = error;
    }
    try {
      const restored = await Promise.allSettled([
        writeFile(run, runner, knownHosts, enrolledHost),
        writeFile(run, server, authorizedKeys, enrolledClient),
      ]);
      const failures = restored.filter(({ status }) => status === "rejected");
      if (failures.length) {
        throw new AggregateError(
          failures.map(({ reason }) => reason),
          "SSH fixture restoration failed",
        );
      }
      assert.equal(await read(runner, knownHosts), enrolledHost);
      assert.equal(await read(server, authorizedKeys), enrolledClient);
    } catch (error) {
      if (failure)
        throw new AggregateError([failure, error], `SSH fixture restoration failed in ${name}`);
      throw error;
    }
    if (failure) throw failure;
  }
}
