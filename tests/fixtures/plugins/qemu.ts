import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { resolve } from "node:path";

const started = performance.now();
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(
      /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier) ? `${specifier}.ts` : specifier,
      context,
    );
  },
});
const { createPluginRuntime } = await import("../../../src/host/plugins/runtime").finally(() =>
  hook.deregister(),
);
const runtime = createPluginRuntime({
  node: process.execPath,
  worker: resolve("dist/workers/index.cjs"),
  sandbox: resolve("dist/workers/sandbox.node"),
});
assert.deepEqual([process.getuid?.(), process.getgid?.()], [1000, 1000]);
let sdk = 0;
let revoked = 0;
const entry = "/source/index.ts";
const result = await runtime.runPlugin(
  {
    entry,
    modules: {
      [entry]: `
        import { request } from "@server-debugger/sdk";
        export default async () => {
          await request({ op: "read", resultId: "synthetic" });
          return Reflect.has(globalThis, "process") ? 0 : 42;
        };
      `,
    },
  },
  {
    args: {},
    current: () => true,
    subscribe: () => () => {},
    handleSdk(message) {
      assert.deepEqual(message, { op: "read", resultId: "synthetic" });
      sdk++;
      return Promise.resolve({ ok: true });
    },
    revoke() {
      revoked++;
    },
  },
  {
    bundleBytes: 8192,
    responseBytes: 1024,
    memoryBytes: 2 * 1024 * 1024,
    cpuMs: 1000,
    calls: 1,
    parallel: 1,
  },
);
assert.deepEqual(result, { ok: true, stdout: "42" });
assert.deepEqual([sdk, revoked, runtime.liveWorkers], [1, 1, 0]);
console.log(
  JSON.stringify({ guestPhase: "plugin runtime and SDK", durationMs: performance.now() - started }),
);
