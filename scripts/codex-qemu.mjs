import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { workspaceMounts } from "../tests/environment/inputs.mjs";

const uid = process.getuid?.();
const gid = process.getgid?.();
if (!uid || !gid) {
  throw new Error("The QEMU probe requires a non-root runner with a prepared cache");
}
const runner = process.env.SD_CODEX_QEMU_IMAGE ?? "server-debugger-codex:qemu-t30";
const cache = process.env.SD_CODEX_QEMU_CACHE ?? `server-debugger-pnpm-10.24.0-${uid}-${gid}`;
if (
  !/^server-debugger-codex:[a-zA-Z0-9_.-]+$/.test(runner) ||
  !/^server-debugger-pnpm-[a-zA-Z0-9_.-]+$/.test(cache)
) {
  throw new Error("Expected project-local QEMU image and pnpm cache names");
}
const image = runner + "-case";

const scratch = mkdtempSync(join(tmpdir(), "sd-codex-qemu-"));
try {
  const input = join(scratch, "input");
  const env = { PATH: "/usr/bin:/bin", HOME: scratch, DOCKER_BUILDKIT: "1" };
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
      "tests/environment/codex-qemu.sh",
      "tests/environment/codex-qemu-init.sh",
    ],
    { env, stdio: "inherit" },
  );
  workspaceMounts(process.cwd(), (path, contents) => {
    if (!/^src\/(application|contracts|domain|host\/codex)\//.test(path)) return;
    const target = join(input, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, contents, { flag: "wx" });
  });
  writeFileSync(join(input, "Dockerfile"), `FROM ${runner}\nCOPY . /workspace/\n`, { flag: "wx" });
  function docker(...args) {
    execFileSync("/usr/bin/docker", ["--host=unix:///var/run/docker.sock", ...args], {
      env,
      stdio: "inherit",
    });
  }
  docker("build", "--network=none", "--builder", "default", "-t", image, input);
  docker(
    "run",
    "--rm",
    "--pull=never",
    "--network=none",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    `--user=${uid}:${gid}`,
    "--env",
    `SD_QEMU_RUNNER_USER=${uid}:${gid}`,
    "--mount",
    `type=volume,source=${cache},target=/home/node/tmp`,
    "--tmpfs",
    `/home/node/out:exec,uid=${uid},gid=${gid},mode=0700`,
    "--tmpfs",
    `/workspace/node_modules:exec,uid=${uid},gid=${gid},mode=0700`,
    image,
    "sh",
    "-ec",
    "pnpm install --offline --frozen-lockfile --ignore-scripts --store-dir=/home/node/tmp && sh tests/environment/codex-qemu.sh",
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
