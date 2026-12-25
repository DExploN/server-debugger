import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";

const runner = "test-runner";
const publicKey = (byte) =>
  `ssh-ed25519 ${Buffer.concat([
    Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
    Buffer.alloc(32, byte),
  ]).toString("base64")}`;
const publicKeys = {
  [runner]: publicKey(1),
  "server-1": publicKey(2),
  "server-2": publicKey(3),
};

async function checkTrust(t) {
  const { prepareSsh } = await import("../environment/ssh.mjs");

  for (const aliases of [["test-prod"], ["test-prod", "test-stage"]]) {
    await t.test(aliases.join(", "), async () => {
      const servers = aliases.map((_, index) => `server-${index + 1}`);
      const generated = new Set();
      const authorized = new Map();
      const loginsAfterTrust = [];
      const expectedHosts = servers.map((server) => `${server} ${publicKeys[server]}`);
      let knownHosts = [];
      let config = "";

      const run = {
        async exec(service, argv, { input } = {}) {
          assert.ok(
            service === runner || servers.includes(service),
            `unexpected service ${service}`,
          );
          const command = basename(argv[0]);
          const args = argv.slice(1).join(" ");
          const data = String(input ?? "");
          assert.notEqual(command, "ssh-keyscan", "host keys come from the containers");
          if (command === "ssh-keygen" || /\bssh-keygen\b/.test(args)) {
            generated.add(service);
          }
          if (command === "cat" && input === undefined) {
            if (args.endsWith(".pub")) {
              assert.ok(generated.has(service), `${service} public key read before generation`);
              return `${publicKeys[service]}\n`;
            }
            assert.doesNotMatch(args, /(?:id_ed25519|ssh_host_ed25519_key)$/, "private key read");
          }
          assert.doesNotMatch(`${args}\n${data}`, /PRIVATE KEY/, "private key transfer");
          if (data) {
            const payload = data.trim();
            // Delay writes so an SSH probe cannot race an unawaited trust update.
            if (args.includes("authorized_keys")) {
              assert.notEqual(service, runner);
              assert.equal(payload, publicKeys[runner]);
              await setImmediate();
              authorized.set(service, payload);
            } else if (args.includes("known_hosts")) {
              assert.equal(service, runner);
              const entries = payload.split("\n");
              assert.deepEqual(entries, expectedHosts);
              await setImmediate();
              knownHosts = entries;
            } else if (argv.at(-1) === "/home/node/.ssh/config") {
              assert.equal(service, runner);
              config = payload;
            }
          }
          if (command === "ssh" && !argv.includes("-G")) {
            assert.equal(service, runner);
            assert.ok(
              aliases.some((alias) => argv.includes(alias)),
              "login targets a configured alias",
            );
            loginsAfterTrust.push(
              servers.every((server) => authorized.get(server) === publicKeys[runner]) &&
                expectedHosts.every((entry) => knownHosts.includes(entry)),
            );
          }
          return "";
        },
      };

      const profile = await prepareSsh(run, aliases.length);
      assert.deepEqual(profile.aliases, aliases);
      assert.equal(profile.configPath, "/home/node/.ssh/config");
      assert.deepEqual(
        config
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean),
        [
          ...aliases.flatMap((alias, index) => [
            `Host ${alias}`,
            `HostName ${servers[index]}`,
            `HostKeyAlias ${servers[index]}`,
          ]),
          `Host ${aliases.join(" ")}`,
          "Port 2222",
          "User tester",
          "IdentityFile /home/node/.ssh/id_ed25519",
          "IdentitiesOnly yes",
          "IdentityAgent none",
          "BatchMode yes",
          "StrictHostKeyChecking yes",
          "UserKnownHostsFile /home/node/.ssh/known_hosts",
          "GlobalKnownHostsFile /dev/null",
          "UpdateHostKeys no",
          "ForwardAgent no",
          "ConnectTimeout 5",
        ],
      );
      for (const alias of aliases) {
        await run.exec(runner, ["ssh", "-F", profile.configPath, "--", alias, "true"]);
      }
      assert.ok(loginsAfterTrust.every(Boolean), "every login follows both trust writes");
    });
  }
}

function reportRunnerFailure(error) {
  console.error(error);
  process.exitCode = 1;
}

if (process.env.SD_SSH_PARALLEL_REPORTS === "stdin") {
  const { markers, before, after, readyIds, reports, failedRun, failure, sourceUnchanged } =
    JSON.parse(readFileSync(0, "utf8"));
  test("parallel ready-one runs isolate files across cleanup", () => {
    assert.equal(markers.length, 2);
    assert.notEqual(markers[0], markers[1]);
    assert.equal(reports.length, 2);
    assert.deepEqual(
      readyIds,
      reports.map(({ runId }) => runId),
    );
    assert.notEqual(readyIds[0], readyIds[1]);
    for (const report of reports) {
      assert.match(report.runId, /^sd-run-[a-z0-9-]+$/);
      assert.equal(report.stage, "complete");
      assert.equal(report.exitCode, 0);
      assert.equal(report.error, null);
      assert.deepEqual(report.completed, ["ready-one"]);
      assert.deepEqual(report.cleanup, { error: null, remaining: [] });
    }

    const expected = markers.map((marker) => ({ own: `${marker}\n`, other: "absent\n" }));
    assert.deepEqual(before, expected);
    assert.deepEqual(after, expected[1]);
  }).catch(reportRunnerFailure);
  test("observation failure cleans only its run and preserves inputs", () => {
    assert.match(failedRun, /^sd-run-[a-f0-9-]{36}$/);
    assert.ok(!readyIds.includes(failedRun));
    assert.equal(failure.runId, failedRun);
    assert.equal(failure.stage, "compare");
    assert.equal(failure.exitCode, 1);
    assert.equal(failure.error, "ASSERT");
    assert.deepEqual(failure.completed, []);
    assert.deepEqual(failure.cleanup, { error: null, remaining: [] });
    assert.equal(sourceUnchanged, true);
  }).catch(reportRunnerFailure);
} else {
  test("trust before first login", checkTrust).catch(reportRunnerFailure);
}
