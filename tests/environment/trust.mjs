import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { noTemporarySshFiles, sshCommands } from "../fixtures/ssh-trace.mjs";
import { generateKey, writeFile } from "./ssh.mjs";

const runner = "test-runner";
const server = "server-1";
const jump = "server-2";
const clientDir = "/home/node/.ssh";
const serverDir = "/home/tester/.ssh";
const knownHosts = `${clientDir}/known_hosts`;
const authorizedKeys = `${serverDir}/authorized_keys`;
const markerPath = `${serverDir}/trust-marker`;
const startsDir = "/home/tester/fixtures/.starts";
const commandPath = `${serverDir}/trust-hostname`;
export const trustSshPath = "/opt/server-debugger-ssh/ssh";

export async function prepareTrustServer(run) {
  await run.exec(server, ["install", "-d", "-m", "0700", serverDir, startsDir]);
  await writeFile(
    run,
    server,
    commandPath,
    `#!/bin/sh
set -eu
test "\${SSH_ORIGINAL_COMMAND-}" = "exec hostname"
test -z "\${SSH_TTY-}\${SSH_AUTH_SOCK-}\${DISPLAY-}"
read -r marker < "${markerPath}"
printf '%s\\n' "$marker" >> "${startsDir}/$marker"
exec hostname
`,
  );
  await run.exec(server, ["chmod", "700", commandPath]);
  return ["-o", `ForceCommand=${commandPath}`];
}

function tracedPath(path) {
  return Buffer.from(path).toString("hex").replace(/../g, "\\x$&");
}

export async function runTrustCases(run, test) {
  const read = (service, path) => run.exec(service, ["cat", path]);
  const enrolledHost = await read(runner, knownHosts);
  const enrolledClient = await read(server, authorizedKeys);
  const enrolledJump = await read(jump, authorizedKeys);
  const otherKey = await generateKey(run, runner, `${clientDir}/unrelated_ed25519`);
  const ca = `${clientDir}/client_ca`;
  const caKey = await generateKey(run, runner, ca);
  await run.exec(runner, [
    "ssh-keygen",
    "-q",
    "-s",
    ca,
    "-I",
    "ssh-trust",
    "-n",
    "tester",
    `${clientDir}/id_ed25519.pub`,
  ]);
  const hostname = (await run.exec(server, ["/usr/bin/hostname"])).trimEnd();

  for (const [name, host, client, starts] of [
    ["trusted", enrolledHost, `cert-authority ${caKey}\n`, 1],
    [
      "replaced",
      enrolledHost.replace(new RegExp(`^${server} .*$`, "m"), `${server} ${otherKey}`),
      enrolledClient,
      0,
    ],
    ["auth", enrolledHost, otherKey + "\n", 0],
    ["jump-auth", enrolledHost, enrolledClient, 0],
    ["agent", enrolledHost, enrolledClient, 1],
    ["relative-missing", enrolledHost, enrolledClient, 0],
    ["jump-token", enrolledHost, enrolledClient, 0],
    ["unconfirmed", enrolledHost, enrolledClient, 0],
  ]) {
    const marker = randomUUID();
    let failure;
    try {
      if (host !== enrolledHost) await writeFile(run, runner, knownHosts, host);
      if (client !== enrolledClient) await writeFile(run, server, authorizedKeys, client);
      if (name === "jump-auth") await writeFile(run, jump, authorizedKeys, otherKey + "\n");
      await writeFile(run, server, markerPath, `${marker}\n`);
      const services = ["server-1", "server-2"];
      const trace = "/tmp/ssh-trust.trace";
      const before = await Promise.all(services.map((service) => read(service, trace)));
      await test([
        `SD_SSH_TRUST_BIN=${trustSshPath}`,
        `SD_SSH_TRUST_CASE=${name}`,
        `SD_SSH_TRUST_MARKER=${marker}`,
        `SD_SSH_TRUST_HOSTNAME=${hostname}`,
      ]);
      const receipt = JSON.parse(await read(runner, `/output/ssh-trust-${name}.json`));
      assert.equal(receipt.marker, marker);
      const clientTrace = await read(runner, "/output/ssh-trust.trace");
      assert.deepEqual(
        sshCommands(clientTrace, trustSshPath),
        name === "jump-token"
          ? []
          : [
              {
                alias: name === "unconfirmed" ? "test-stage" : "test-prod",
                command: "exec hostname",
              },
            ],
      );
      const duringCall = clientTrace
        .split(tracedPath("/__ssh_call_begin__"))[1]
        ?.split(tracedPath("/__ssh_call_end__"))[0];
      assert.ok(duringCall, "SSH invocation was traced");
      assert.ok(!duringCall.includes(tracedPath("/usr/bin/ssh")));
      if (name === "trusted") {
        const launches = duringCall
          .split("\n")
          .filter((line) => line.includes(`execve("${tracedPath(trustSshPath)}"`));
        assert.ok(launches.some((line) => line.includes(tracedPath("-G"))));
        assert.ok(launches.some((line) => line.includes(tracedPath("-W"))));
        assert.ok(!duringCall.includes(tracedPath("./id_ed25519-cert.pub")));
        const sshProcesses = new Set();
        const opened = new Set();
        const credentials = [
          "./id_ed25519",
          "./id_ed25519.pub",
          "./user's #certificate.pub",
          './jump "public".pub',
        ];
        for (const line of duringCall.split("\n")) {
          const [pid] = line.split(/\s+/);
          if (line.includes(`execve("${tracedPath(trustSshPath)}"`)) sshProcesses.add(pid);
          if (!/\bopen(?:at2?)?\(/.test(line)) continue;
          for (const path of credentials) {
            const relative = `"${tracedPath(path)}"`;
            const absolute = `"${tracedPath(`${clientDir}/${path.slice(2)}`)}"`;
            if (line.includes(relative) || line.includes(absolute)) {
              assert.ok(sshProcesses.has(pid), "Only OpenSSH opens client credentials");
              opened.add(path);
            }
          }
        }
        for (const path of credentials.filter((path) => path !== "./id_ed25519.pub"))
          assert.ok(opened.has(path), `OpenSSH opened ${path}`);
      }
      const audit = new Set(["logs", receipt.sessionId, receipt.chat, `${receipt.alias}.jsonl`]);
      noTemporarySshFiles(duringCall, (path) => {
        const match = /^\/proc\/self\/fd\/\d+\/([^/]+)$/.exec(path);
        return match !== null && audit.has(match[1]);
      });
      for (const [index, service] of services.entries()) {
        const after = await read(service, trace);
        const recipient = name === "unconfirmed" || name === "jump-auth" ? jump : server;
        if (name !== "jump-token" && service === recipient)
          assert.ok(after.length > before[index].length, "Expected live SSH server trace");
        noTemporarySshFiles(
          after.slice(before[index].length),
          (path) => path === `${startsDir}/${marker}`,
        );
      }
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
    } catch (error) {
      failure = error;
    }
    try {
      const restored = await Promise.allSettled([
        writeFile(run, runner, knownHosts, enrolledHost),
        writeFile(run, server, authorizedKeys, enrolledClient),
        writeFile(run, jump, authorizedKeys, enrolledJump),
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
