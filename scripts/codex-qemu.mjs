import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readWorkspaceInput, workspaceMounts } from "../tests/environment/inputs.mjs";
import {
  announceCodexCompatibility,
  codexSettings,
  localDirectory,
  localSettings,
} from "./local-settings.mjs";

const settings = localSettings();
settings.requireRunnerUser();
const { version, qemu: runner } = await codexSettings(settings);
const [uid, gid] = settings.user.split(":");
const cache = `server-debugger-pnpm-10.24.0-${settings.tag}`;
const verificationId = process.env.SD_VERIFY_RUN;
if (verificationId && !/^[a-f0-9-]{36}$/.test(verificationId))
  throw new Error("Invalid verification ID");
const image = verificationId
  ? `server-debugger-codex:verify-${verificationId}`
  : `server-debugger-codex:case-${process.pid}`;

const directory = localDirectory();
if (!verificationId) announceCodexCompatibility(directory, version);
const scratch = mkdtempSync(join(directory, "sd-codex-qemu-"));
const env = { PATH: "/usr/bin:/bin", HOME: scratch, DOCKER_BUILDKIT: "1" };
function docker(...args) {
  const started = performance.now();
  try {
    execFileSync("/usr/bin/docker", ["--host=unix:///var/run/docker.sock", ...args], {
      env,
      stdio: "inherit",
    });
  } finally {
    if (process.env.SD_TEST_CHECK)
      console.log(JSON.stringify({ operation: args[0], durationMs: performance.now() - started }));
  }
}
let built = false;
try {
  const inspect = [
    "--host=unix:///var/run/docker.sock",
    "image",
    "inspect",
    "--format",
    '{{.Os}}/{{.Architecture}} {{index .Config.Labels "server-debugger.runner-user"}} {{index .Config.Labels "server-debugger.codex-version"}}',
    runner,
  ];
  let prepared;
  try {
    prepared = execFileSync("/usr/bin/docker", inspect, { env, encoding: "utf8" }).trim();
  } catch {
    // A missing tag and a tag pointing to a mismatched image require the same preparation.
  }
  if (prepared !== `linux/amd64 ${settings.user} ${version}`)
    throw new Error(`QEMU image ${runner} is unavailable. Run make prepare-codex.`);

  const input = join(scratch, "input");
  execFileSync(
    process.execPath,
    [
      "scripts/prepare-inputs.mjs",
      input,
      "package.json",
      "pnpm-lock.yaml",
      "tests/fixtures/codex/qemu.ts",
      "tests/fixtures/codex/provider.ts",
      "tests/fixtures/codex/restricted.ts",
      "docker/codex/codex-qemu.sh",
      "docker/codex/codex-qemu-init.sh",
    ],
    { env, stdio: "inherit" },
  );
  workspaceMounts(process.cwd(), (path, contents) => {
    if (!/^src\/(application|contracts|domain|host\/codex)\//.test(path)) return;
    const target = join(input, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents, { flag: "wx" });
  });
  const recipe = join(scratch, "snapshot.Dockerfile");
  writeFileSync(recipe, readWorkspaceInput("docker/codex/snapshot.Dockerfile"), { flag: "wx" });
  docker(
    "build",
    "--network=none",
    "--builder",
    "default",
    "--platform",
    "linux/amd64",
    "--build-arg",
    `CODEX_QEMU_IMAGE=${runner}`,
    "-f",
    recipe,
    "-t",
    image,
    input,
  );
  built = true;
  docker(
    "run",
    "--rm",
    "--pull=never",
    "--network=none",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    ...(verificationId ? ["--label", `server-debugger.verify=${verificationId}`] : []),
    `--user=${uid}:${gid}`,
    "--env",
    `SD_QEMU_RUNNER_USER=${uid}:${gid}`,
    "--env",
    `CODEX_VERSION=${version}`,
    "--mount",
    `type=volume,source=${cache},target=/home/node/tmp`,
    "--tmpfs",
    `/home/node/out:exec,uid=${uid},gid=${gid},mode=0700`,
    "--tmpfs",
    `/workspace/node_modules:exec,uid=${uid},gid=${gid},mode=0700`,
    image,
    "sh",
    "-ec",
    "pnpm install --offline --frozen-lockfile --ignore-scripts --store-dir=/home/node/tmp && sh docker/codex/codex-qemu.sh",
  );
} finally {
  try {
    if (built) docker("image", "rm", image);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
