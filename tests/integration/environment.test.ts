import assert from "node:assert/strict";
import { lstat, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

await test("runner has isolated writable directories and read-only workspace inputs", async () => {
  const uid = process.getuid?.();
  assert.ok(uid && process.geteuid?.(), "runner must have nonzero real and effective UIDs");
  assert.ok(
    process.getgid?.() && process.getegid?.(),
    "runner must have nonzero real and effective GIDs",
  );
  assert.equal(process.getgroups?.().includes(0), false, "runner must not belong to group 0");
  const status = await readFile("/proc/self/status", "utf8");
  assert.match(status, /^CapEff:\s+0+$/m);
  assert.match(status, /^CapPrm:\s+0+$/m);
  assert.equal(process.env.HOME, "/home/node");
  assert.equal(process.env.SD_OUT, "/output");

  const writeDenied = { code: /^(EACCES|EPERM|EROFS)$/ };
  await assert.rejects(async () => {
    const directory = await mkdtemp("/workspace/environment-");
    await rm(directory, { recursive: true });
  }, writeDenied);
  await assert.rejects(async () => {
    const input = await open("/workspace/package.json", "r+");
    await input.close();
  }, writeDenied);

  for (const path of [
    "/workspace/.git",
    "/workspace/.env",
    "/workspace/.run",
    "/workspace/.ides",
    "/workspace/.worktrees",
    "/workspace/private",
    "/home/node/.ssh",
    "/home/node/.docker",
    "/home/node/.codex",
    "/var/run/docker.sock",
    `/run/user/${uid}/docker.sock`,
  ]) {
    await assert.rejects(lstat(path), { code: "ENOENT" }, `${path} must be absent`);
  }

  for (const parent of ["/home/node", "/tmp", "/output"]) {
    const directory = await mkdtemp(join(parent, "environment-"));
    try {
      const probe = join(directory, "probe");
      await writeFile(probe, "ok", { flag: "wx" });
      assert.equal(await readFile(probe, "utf8"), "ok");
    } finally {
      await rm(directory, { recursive: true });
    }
  }

  await writeFile("/output/environment.ok", "ok", { flag: "wx" });
});
