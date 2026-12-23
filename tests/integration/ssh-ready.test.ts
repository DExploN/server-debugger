import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const config = "/home/node/.ssh/config";
const fixtures = "/home/tester/fixtures";

await test("runner separates marked SSH actions from readiness probes", async () => {
  const scenario = process.env.SD_SSH_READY;
  assert.ok(scenario === "ready-one" || scenario === "ready-two", "expected SSH runner scenario");
  assert.equal(process.env.HOME, "/home/node");
  assert.equal(process.env.SD_OUT, "/output");

  const hosts = await readFile(config, "utf8");
  const aliases = new Set(
    Array.from(hosts.matchAll(/^\s*Host[ \t]+([^\r\n#]+)/gim), ([, names]) =>
      names!.trim().split(/\s+/),
    ).flat(),
  );
  assert.deepEqual(
    [...aliases],
    scenario === "ready-one" ? ["test-prod"] : ["test-prod", "test-stage"],
  );

  const sshArgs = ["-F", config, "-T", "-S", "none"];
  for (const alias of aliases) {
    const { stdout } = await exec("/usr/bin/ssh", ["-G", ...sshArgs, "--", alias], {
      timeout: 10_000,
    });
    assert.match(
      stdout,
      /^stricthostkeychecking true$/m,
      `expected strict host checking for ${alias}`,
    );
  }

  const ssh = (alias: string, command: string, options: string[] = []) =>
    exec("/usr/bin/ssh", [...sshArgs, ...options, "--", alias, command], { timeout: 10_000 });

  const control = randomUUID();
  const clean = randomUUID();
  const osDenied = randomUUID();
  const controlAlias = scenario === "ready-two" ? "test-stage" : "test-prod";
  await assert.rejects(ssh(controlAlias, `${fixtures}/streams.sh ${control}`), {
    code: 7,
    stdout: "output\n",
    stderr: "problem\n",
  });
  await assert.rejects(
    ssh(controlAlias, `${fixtures}/streams.sh ${clean}`, [
      "-o",
      "UserKnownHostsFile=/dev/null",
      "-o",
      "GlobalKnownHostsFile=/dev/null",
    ]),
    { code: 255, stdout: "", stderr: /Host key verification failed/ },
  );
  await assert.rejects(
    ssh("test-prod", `${fixtures}/append-wait.sh ${osDenied} /home/tester/root-only`),
    { code: 1, stdout: "", stderr: /Permission denied/i },
  );

  // The controller reads this manifest and checks the markers independently on the servers.
  await writeFile("/output/ssh-ready.json", JSON.stringify({ control, clean, osDenied }), {
    flag: "wx",
  });
});
