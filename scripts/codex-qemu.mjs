import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (process.getuid?.() !== 1000 || process.getgid?.() !== 1000) {
  throw new Error("The QEMU probe requires UID:GID 1000:1000 and that runner's prepared cache");
}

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
      "src/host/codex/process.ts",
      "src/host/codex/runtime.ts",
      "src/host/codex/isolation.ts",
      "src/host/codex/transport.ts",
      "src/host/codex/protocol.ts",
      "tests/fixtures/codex/qemu.ts",
      "tests/fixtures/codex/provider.ts",
      "tests/fixtures/codex/restricted.ts",
      "tests/environment/codex-qemu.sh",
      "tests/environment/codex-qemu-init.sh",
    ],
    { env, stdio: "inherit" },
  );
  writeFileSync(
    join(input, "Dockerfile"),
    "FROM server-debugger-codex:qemu-t30\nCOPY . /workspace/\n",
    { flag: "wx" },
  );
  function docker(...args) {
    execFileSync("/usr/bin/docker", ["--host=unix:///var/run/docker.sock", ...args], {
      env,
      stdio: "inherit",
    });
  }
  docker(
    "build",
    "--network=none",
    "--builder",
    "default",
    "-t",
    "server-debugger-codex:qemu-case-t30",
    input,
  );
  docker(
    "run",
    "--rm",
    "--pull=never",
    "--network=none",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--user=1000:1000",
    "--mount",
    "type=volume,source=server-debugger-pnpm-10.24.0-1000-1000,target=/home/node/tmp",
    "--tmpfs",
    "/home/node/out:exec,uid=1000,gid=1000,mode=0700",
    "--tmpfs",
    "/workspace/node_modules:exec,uid=1000,gid=1000,mode=0700",
    "server-debugger-codex:qemu-case-t30",
    "sh",
    "-ec",
    "pnpm install --offline --frozen-lockfile --ignore-scripts --store-dir=/home/node/tmp && sh tests/environment/codex-qemu.sh",
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
