import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { integrationImages } from "../../scripts/local-settings.mjs";

await test(
  "Docker timeout and abort stop a CLI ignoring SIGTERM",
  { timeout: 6_000 },
  async (t) => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "server-debugger-engine-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, ".run"));
    mkdirSync(join(root, "docker"));
    const [runner, server] = integrationImages();
    const digest = (text) => createHash("sha256").update(text).digest("hex");
    const pins = JSON.stringify({ runner: "server-debugger-integration", server: "server-debugger-ssh" });
    const lockfile = "lockfileVersion: '9.0'";
    const id = `sha256:${digest("image")}`;
    writeFileSync(join(root, "pnpm-lock.yaml"), lockfile);
    writeFileSync(join(root, "docker/images.json"), pins);
    writeFileSync(
      join(root, ".run/engine.json"),
      JSON.stringify({ endpoint: "unix:///var/run/docker.sock", id: "test-engine" }),
      { mode: 0o600 },
    );
    const state = {
      lockSha256: digest(lockfile),
      user: `${process.getuid()}:${process.getgid()}`,
      pinsSha256: digest(pins),
      resolverId: id,
      images: { [runner]: id, [server]: id },
    };
    const saveState = (user) =>
      writeFileSync(join(root, ".run/images.json"), JSON.stringify({ ...state, user }), {
        mode: 0o600,
      });

    const realExecFile = childProcess.execFile;
    const abort = new AbortController();
    let child;
    let ready = false;
    let suppressClose = false;
    function fakeExecFile(_file, _args, options, callback) {
      child = realExecFile(
        process.execPath,
        [
          "-e",
          "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)",
        ],
        options,
        callback,
      );
      if (suppressClose) {
        const once = child.once.bind(child);
        child.once = (event, listener) => (event === "close" ? child : once(event, listener));
      }
      child.stdout.once("data", () => {
        ready = true;
        if (options.signal) abort.abort();
      });
      return child;
    }
    fakeExecFile[promisify.custom] = (...args) => {
      const promise = new Promise((resolve, reject) => {
        fakeExecFile(...args, (error, stdout) => (error ? reject(error) : resolve({ stdout })));
      });
      return Object.assign(promise, { child });
    };
    childProcess.execFile = fakeExecFile;
    syncBuiltinESMExports();
    t.after(() => {
      if (child?.signalCode === null && child.exitCode === null) child.kill("SIGKILL");
      childProcess.execFile = realExecFile;
      syncBuiltinESMExports();
    });

    const { createEngineController } = await import("../environment/control.mjs");
    const operations = [];
    saveState(state.user === "1000:1000" ? "1001:1001" : "1000:1000");
    assert.throws(() => createEngineController(root), /make prepare-integration/);
    assert.equal(child, undefined);
    saveState(state.user);
    const { docker } = createEngineController(root, (operation) => operations.push(operation));
    await assert.rejects(docker(["info"], { timeout: 1_000 }), { signal: "SIGKILL" });
    assert.equal(ready, true);
    assert.equal(child.signalCode, "SIGKILL");
    await assert.rejects(docker(["info"], { signal: abort.signal }), { code: "ABORT_ERR" });
    assert.equal(child.signalCode, "SIGKILL");

    await assert.rejects(docker(["info"], { signal: abort.signal }), { name: "AbortError" });
    suppressClose = true;
    await assert.rejects(docker(["info"], { timeout: 100 }), { code: "DOCKER_STOP" });
    assert.equal(child.signalCode, "SIGKILL");
    assert.deepEqual(operations, ["info", "info", "info"]);
  },
);
