import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  codexSettings,
  integrationImages,
  localSettings,
  recordCodexCompatibility,
} from "../../scripts/local-settings.mjs";
import { verify } from "../../scripts/verify.mjs";
import { selectCodexVersion } from "../../src/host/codex/version.ts";
import { dockerInputs } from "../environment/inputs.mjs";
import { fixture as verifyFixture } from "../fixtures/verify.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "sd-local-settings-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

await test("build settings select an exact UID and GID pair without evaluating dotenv", (t) => {
  const root = fixture(t);
  const file = join(root, ".env");
  const actual = `${process.getuid()}:${process.getgid()}`;
  assert.equal(localSettings(root).user, actual);
  for (const id of [1000, 1001]) {
    writeFileSync(file, `HOST_UID=${id}\nHOST_GID=${id}\nCOMPOSE_PROJECT_NAME=$(exit 2)\n`);
    const settings = localSettings(root);
    assert.equal(settings.user, `${id}:${id}`);
    assert.deepEqual(integrationImages(settings.tag), [
      `server-debugger-integration:${id}-${id}`,
      `server-debugger-ssh:${id}-${id}`,
    ]);
    if (settings.user === actual) settings.requireRunnerUser();
    else assert.throws(() => settings.requireRunnerUser(), /differs from the current user/);
  }
  for (const invalid of [
    "HOST_UID=1001",
    "HOST_GID=1001",
    "HOST_UID=-1\nHOST_GID=1001",
    "HOST_UID=1001\nHOST_GID=0",
    "HOST_UID=$(id -u)\nHOST_GID=1001",
    "HOST_UID=1001\nHOST_GID=4294967295",
  ]) {
    writeFileSync(file, invalid);
    assert.throws(() => localSettings(root), /positive numeric IDs/);
  }
});

await test("the generated desktop launcher ignores obsolete model keys and forwards launch settings", (t) => {
  const root = fixture(t);
  const file = join(root, ".env");
  const script = fileURLToPath(new URL("../../scripts/local-settings.mjs", import.meta.url));
  const build = "server-debugger-build.test";
  const packaged = join(root, ".local/builds", build, "package");
  mkdirSync(join(packaged, "resources"), { recursive: true });
  mkdirSync(join(root, "scripts"));
  copyFileSync(script, join(root, "scripts/local-settings.mjs"));
  symlinkSync(process.execPath, join(packaged, "resources/node"));
  writeFileSync(
    join(packaged, "start"),
    '#!/bin/sh\nexec "$(dirname "$0")/resources/node" -e \'console.log(JSON.stringify(process.env))\'\n',
    { mode: 0o700 },
  );
  const launcher = join(root, ".local/start");
  writeFileSync(launcher, execFileSync(process.execPath, [script, "launcher", build]), {
    mode: 0o700,
  });
  const marker = join(root, "ran");
  writeFileSync(join(root, "codex"), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o700 });
  const env = { PATH: root + ":" + process.env.PATH };
  const main = (overrides) =>
    JSON.parse(execFileSync(launcher, { encoding: "utf8", env: { ...env, ...overrides } }));
  assert.equal(main().SD_CODEX_MODEL, undefined);
  assert.equal(main().SD_PLUGIN_PROJECT, root);
  assert.equal(main().SD_CODEX_LOCAL, undefined);
  assert.equal(existsSync(marker), false);
  writeFileSync(
    file,
    "CODEX_VERSION=0.178.0\nSD_CODEX_LOCAL=/opt/Codex Tools/codex\nSD_PLUGIN_PROJECT=/literal/$(exit 2)\nSD_CODEX_MODEL=gpt-6.2-sol\nSD_CODEX_MODEL=ignored\n",
  );
  const settings = main();
  assert.equal(settings.CODEX_VERSION, "0.178.0");
  assert.equal(settings.SD_CODEX_LOCAL, "/opt/Codex Tools/codex");
  assert.equal(main({ SD_CODEX_LOCAL: "/explicit" }).SD_CODEX_LOCAL, "/explicit");
  assert.equal(main({ SD_CODEX_LOCAL: "" }).SD_CODEX_LOCAL, "");
  assert.equal(settings.SD_PLUGIN_PROJECT, "/literal/$(exit 2)");
  assert.equal(settings.SD_CODEX_MODEL, undefined);
  assert.equal(main({ SD_CODEX_MODEL: "gpt-6.3-astra" }).SD_CODEX_MODEL, "gpt-6.3-astra");
  assert.equal(main({ SD_CODEX_MODEL: "" }).SD_CODEX_MODEL, "");
});

await test("Codex version selection distinguishes a new image from verified compatibility", async (t) => {
  const root = fixture(t);
  const previous = "0.179.0";
  const version = "0.180.0";
  assert.equal(await selectCodexVersion("auto", async () => version), version);
  assert.equal(
    await selectCodexVersion(version, async () => assert.fail("unexpected PATH lookup")),
    version,
  );
  await assert.rejects(selectCodexVersion("latest"), /exact version/);
  await assert.rejects(
    selectCodexVersion("auto", async () => {
      throw Object.assign(new Error("missing"), { code: "ENOENT" });
    }),
    /CLI not found.*CODEX_VERSION/,
  );
  await assert.rejects(
    selectCodexVersion("auto", async () => "unknown"),
    /valid release/,
  );
  if (process.platform === "linux" && process.arch === "x64") {
    const before = await codexSettings({ tag: "1000-1000", version: previous });
    const after = await codexSettings({ tag: "1000-1000", version });
    assert.notEqual(before.probe, after.probe);
    assert.equal(after.qemu, "server-debugger-codex:qemu-0.180.0-linux-amd64-1000-1000");
  }
  recordCodexCompatibility(root, previous);
  const input = verifyFixture();
  const confirmCodex = () => recordCodexCompatibility(root, version);
  const receipt = () => JSON.parse(readFileSync(join(root, "codex-compatibility.json"), "utf8"));
  const failed = await verify({
    ...input,
    confirmCodex,
    run(step) {
      const result = input.run(step);
      return step === "codex-qemu" ? { ...result, exitCode: 1 } : result;
    },
  });
  assert.ok(failed.failed.includes("codex-qemu"));
  assert.deepEqual(receipt(), {
    version: previous,
    platform: "linux/amd64",
  });
  assert.equal((await verify({ ...verifyFixture(), confirmCodex })).exitCode, 0);
  assert.equal(receipt().version, version);
});

await test("Docker input snapshots omit unrelated local files", (t) => {
  const root = fixture(t);
  const destination = join(root, "snapshot");
  for (const file of [
    ...dockerInputs,
    "docker/ssh/credentials.json",
    "docker/codex/.npmrc",
    ".env",
  ]) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file);
  }
  execFileSync(
    process.execPath,
    [
      fileURLToPath(new URL("../../scripts/prepare-inputs.mjs", import.meta.url)),
      destination,
      "--docker",
    ],
    { cwd: root },
  );
  assert.equal(
    readFileSync(join(destination, "docker/ssh/sshd_config"), "utf8"),
    "docker/ssh/sshd_config",
  );
  for (const file of ["docker/ssh/credentials.json", "docker/codex/.npmrc", ".env"])
    assert.equal(existsSync(join(destination, file)), false);
});
