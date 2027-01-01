import hostname from "../../src/main/stock-plugins/hostname/plugin.json";
import { toolResponse } from "../../src/application/agent/tools";
import { attachDynamicTools } from "../../src/host/codex/dynamic";
import { openDiagnosticPlugins } from "../../src/main/plugins";
import { threadId, toolPeer, turnId } from "../fixtures/codex/tool-call";
import { version, versionDirectory, versionedId } from "../fixtures/plugins/versions";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from "vitest";
import { buildPlugin } from "../../src/host/plugins/build";
import { createPluginRuntime } from "../../src/host/plugins/runtime";
import { createCompiledPluginInvoker } from "../../src/application/plugins/invoke";
import { exceedsPluginBudget } from "../../src/contracts/plugin-runtime";
import { sdkFixture, publicRow } from "../fixtures/sdk";
import { prod } from "../fixtures/session";
import { deniedGlobals, syntheticMarker } from "../fixtures/plugins/probes";

let runtime: ReturnType<typeof createPluginRuntime>;
let temporaryBuild: string | undefined;
let sandbox: string;
let mainGraph: string;

beforeAll(async () => {
  const dist = resolve(process.env.SD_OUT ?? ".", "dist");
  let worker = join(dist, "workers/index.cjs");
  mainGraph = join(dist, "main/graph.json");
  if (!existsSync(worker)) {
    temporaryBuild = await mkdtemp(join(tmpdir(), "sd-plugin-worker-"));
    const { build } = await import("vite");
    const workerDirectory = join(temporaryBuild, "dist/workers");
    await build({ mode: "workers", build: { outDir: workerDirectory } });
    const mainDirectory = join(temporaryBuild, "dist/main");
    await build({ mode: "main", build: { outDir: mainDirectory } });
    mainGraph = join(mainDirectory, "graph.json");
    const buildSandbox = spawnSync(process.execPath, ["scripts/build-plugin-sandbox.mjs"], {
      env: { PATH: process.env.PATH, SD_OUT: temporaryBuild },
      encoding: "utf8",
    });
    if (buildSandbox.status !== 0) throw new Error(buildSandbox.stderr);
    worker = join(workerDirectory, "index.cjs");
  }
  sandbox = resolve(worker, "../sandbox.node");
  runtime = createPluginRuntime({ node: process.execPath, worker, sandbox });
});

afterAll(async () => {
  if (temporaryBuild) await rm(temporaryBuild, { recursive: true, force: true });
});
const limits = {
  calls: 3,
  parallel: 2,
  cpuMs: 50,
  bundleBytes: 8192,
  responseBytes: 256,
  memoryBytes: 2 * 1024 * 1024,
};
const encoder = new TextEncoder();

function invocation() {
  const controller = new AbortController();
  return {
    args: { number: 21 },
    current: () => !controller.signal.aborted,
    subscribe(stop: () => void) {
      controller.signal.addEventListener("abort", stop, { once: true });
      return () => controller.signal.removeEventListener("abort", stop);
    },
    handleSdk: vi.fn(async (_message: unknown) => ({ ok: true }) as const),
    revoke: vi.fn(),
    stop: () => controller.abort(),
  };
}

function compile(source: string) {
  return buildPlugin({ entry: "index.ts", files: { "index.ts": encoder.encode(source) } });
}

test("host resources and quotas", async () => {
  const ctx = invocation();
  const guest = await compile(`
    import { request } from "@server-debugger/sdk";
    export default async (args: { number: number }) => {
      await request({ op: "read", resultId: "synthetic" });
      return args.number * 2;
    };
  `);
  await expect(runtime.runPlugin(guest, ctx, limits)).resolves.toEqual({ ok: true, stdout: "42" });
  expect(ctx.handleSdk).toHaveBeenCalledExactlyOnceWith({ op: "read", resultId: "synthetic" });
  expect(ctx.revoke).toHaveBeenCalledOnce();
  expect(runtime.liveWorkers).toBe(0);

  const browser = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { JSDOM } from "jsdom";
    const { window } = new JSDOM("");
    process.stdout.write(JSON.stringify(${JSON.stringify(deniedGlobals.window)}
      .filter(name => Reflect.has(window, name))));
    window.close();
  `,
    ],
    { env: {}, encoding: "utf8" },
  );
  expect([browser.status, JSON.parse(browser.stdout)]).toEqual([0, deniedGlobals.window]);
  // The trusted CommonJS loader exposes require. Electron is an import of the main bundle.
  const node = spawnSync(
    process.execPath,
    [
      "-p",
      `JSON.stringify(${JSON.stringify(deniedGlobals.node)}
    .filter(name => Reflect.has(globalThis, name)))`,
    ],
    { env: {}, encoding: "utf8" },
  );
  expect([node.status, JSON.parse(node.stdout)]).toEqual([0, deniedGlobals.node]);
  expect(await readFile(mainGraph, "utf8")).toContain('"electron"');
  const expected = Object.values(deniedGlobals).flat();
  const probe = await compile(`
    export default () => JSON.stringify(${JSON.stringify(expected)}
      .filter(name => !Reflect.has(globalThis, name)));
  `);
  const reply = await runtime.runPlugin(probe, invocation(), { ...limits, responseBytes: 1024 });
  expect(reply).toEqual({ ok: true, stdout: JSON.stringify(expected) });
});

test("enforces exact byte, call and concurrency boundaries", async () => {
  const text = await compile('export default () => "x".repeat(16)');
  await expect(
    runtime.runPlugin(text, invocation(), { ...limits, responseBytes: 16 }),
  ).resolves.toEqual({
    ok: true,
    stdout: "x".repeat(16),
  });
  await expect(
    runtime.runPlugin(text, invocation(), { ...limits, responseBytes: 15 }),
  ).resolves.toEqual({
    ok: false,
    code: "RESPONSE_LIMIT",
  });
  const ctx = invocation();
  const bundleBytes = Buffer.byteLength(JSON.stringify(text));
  const sizedLimits = { ...limits, bundleBytes };
  await expect(runtime.runPlugin(text, ctx, sizedLimits)).resolves.toMatchObject({ ok: true });
  await expect(
    runtime.runPlugin(text, invocation(), {
      ...sizedLimits,
      bundleBytes: sizedLimits.bundleBytes - 1,
    }),
  ).resolves.toEqual({
    ok: false,
    code: "BUNDLE_LIMIT",
  });

  for (const kind of ["serial", "parallel"]) {
    const guest = await compile(`
      import { request } from "@server-debugger/sdk";
      export default async ({ count }: { count: number }) => {
        const work = () => request({ op: "read", resultId: "synthetic" });
        ${
          kind === "serial"
            ? "for (let i = 0; i < count; i++) await work();"
            : "await Promise.all(Array.from({ length: count }, work));"
        }
        return 42;
      };
    `);
    const two = { ...invocation(), args: { count: 2 } };
    const three = { ...invocation(), args: { count: 3 } };
    const cap = { ...limits, calls: kind === "serial" ? 2 : 3 };
    if (kind === "parallel") {
      const entered = Promise.withResolvers<void>();
      const open = Promise.withResolvers<{ readonly ok: true }>();
      let waiting = 0;
      two.handleSdk.mockImplementation(() => {
        if (++waiting === 2) entered.resolve();
        return open.promise;
      });
      const pending = runtime.runPlugin(guest, two, cap);
      await Promise.race([
        entered.promise,
        pending.then(() => {
          throw new Error("Two concurrent SDK calls did not reach the broker");
        }),
      ]);
      expect(runtime.liveWorkers).toBe(1);
      open.resolve({ ok: true });
      await expect(pending).resolves.toEqual({ ok: true, stdout: "42" });
    } else {
      await expect(runtime.runPlugin(guest, two, cap)).resolves.toEqual({ ok: true, stdout: "42" });
    }
    expect(two.handleSdk).toHaveBeenCalledTimes(2);
    await expect(runtime.runPlugin(guest, three, cap)).resolves.toEqual({
      ok: false,
      code: "BUDGET",
    });
    expect(three.handleSdk).toHaveBeenCalledTimes(2);
  }
  expect(runtime.liveWorkers).toBe(0);
});

test("reaps CPU exhaustion before admitting SDK work and preserves another chat", async () => {
  const guest = await compile(`
    import { request } from "@server-debugger/sdk";
    export default async () => {
      let acc = 0;
      for (let i = 0; i < 10000000; ++i) acc += Math.sqrt(i);
      await request({ op: "read", resultId: "synthetic" });
      return acc;
    };
  `);
  expect([exceedsPluginBudget(50_000, 50_000), exceedsPluginBudget(50_001, 50_000)]).toEqual([
    false,
    true,
  ]);
  const limited = invocation();
  const f = await sdkFixture();
  const other = f.sdk.begin(
    f.foreign,
    { ...f.key, chatId: f.foreign.chatId, callId: "health" },
    "root",
    "v1",
  );
  assert.ok(other);
  limited.revoke.mockImplementation(() => f.sdk.end(f.root));
  await expect(runtime.runPlugin(guest, limited, { ...limits, cpuMs: 1 })).resolves.toEqual({
    ok: false,
    code: "COMPUTE_LIMIT",
  });
  expect(limited.handleSdk).not.toHaveBeenCalled();
  expect(limited.revoke).toHaveBeenCalledOnce();
  expect(runtime.liveWorkers).toBe(0);
  const command = await f.sdk.handleSdk(other, { op: "commandRevision", toolId: hostname.id });
  assert.ok(command.ok && command.revision);
  expect(
    await f.sdk.handleSdk(other, {
      op: "ssh",
      toolId: hostname.id,
      revision: command.revision,
      args: { target: prod.alias, args: [] },
    }),
  ).toMatchObject({ ok: true, stdout: publicRow });
  expect(f.sshStarts).toHaveBeenCalledTimes(1);
});

test(
  "distinguishes the exact guest allocation boundary from one more byte",
  { timeout: 20_000 },
  async () => {
    const memory = await compile(`
    export default ({ bytes }: { bytes: number }) => new Uint8Array(bytes).length;
  `);
    function attempt(bytes: number) {
      const ctx = { ...invocation(), args: { bytes } };
      return runtime.runPlugin(memory, ctx, { ...limits, cpuMs: 1000 }).then((reply) => {
        expect(ctx.revoke).toHaveBeenCalledOnce();
        expect(ctx.handleSdk).not.toHaveBeenCalled();
        expect(runtime.liveWorkers).toBe(0);
        return reply;
      });
    }
    let pass = 0;
    let fail = limits.memoryBytes;
    await expect(attempt(fail)).resolves.toEqual({ ok: false, code: "MEMORY_LIMIT" });
    while (fail - pass > 1) {
      const midpoint = Math.floor((pass + fail) / 2);
      const result = await attempt(midpoint);
      if (result.ok) pass = midpoint;
      else {
        expect(result.code).toBe("MEMORY_LIMIT");
        fail = midpoint;
      }
    }
    expect(pass).toBeGreaterThan(0);
    await expect(attempt(pass)).resolves.toEqual({ ok: true, stdout: String(pass) });
    await expect(attempt(pass + 1)).resolves.toEqual({ ok: false, code: "MEMORY_LIMIT" });
  },
);

test("runs real compiled descendants at maxDepth and denies the next before starting it", async () => {
  const root = await compile(`
    import { request } from "@server-debugger/sdk";
    export default async () => {
      const child = await request({ op: "invoke", toolId: "child", args: {} });
      return JSON.parse((child as { stdout: string }).stdout);
    };
  `);
  const leaf = await compile('export default () => "unexpected";');
  const atLimit = await compile(`
    import { request } from "@server-debugger/sdk";
    export default async () => {
      const toolId = "hostname";
      const description = await request({ op: "commandRevision", toolId }) as { revision?: string };
      if (!description.revision || description.revision === "1") return { ok: false };
      return request({ op: "ssh", toolId, revision: description.revision, args: { target: ${JSON.stringify(prod.alias)}, args: [] } });
    };
  `);
  const beyond = await compile(`
    import { request } from "@server-debugger/sdk";
    export default () => request({ op: "invoke", toolId: "leaf", args: {} });
  `);
  for (const child of [atLimit, beyond]) {
    const f = await sdkFixture({ maxDepth: 1 });
    expect(
      await f.catalog.refresh(
        "hostname",
        async () => ({ raw: { ...hostname, description: "First replacement" } }),
        async () => true,
      ),
    ).toBe("published");
    const starts: string[] = [];
    const bundles = new Map([
      ["root", root],
      ["child", child],
      ["leaf", leaf],
    ]);
    f.ports.run = createCompiledPluginInvoker(
      (id, revision) => {
        starts.push(id);
        return revision === "v1" ? bundles.get(id) : undefined;
      },
      { ...limits, responseBytes: 4096 },
      (bundle, invocation, profile) => runtime.runPlugin(bundle, invocation, profile),
    );
    const result = await f.sdk.run(f.root, {});
    expect(result).toEqual({
      ok: true,
      stdout: JSON.stringify(
        child === atLimit
          ? { ok: true, status: "ok", stdout: publicRow }
          : { ok: false, code: "DEPTH" },
      ),
    });
    expect(starts).toEqual(["root", "child"]);
    expect(f.sshStarts).toHaveBeenCalledTimes(Number(child === atLimit));
    if (child === atLimit) {
      const previous = f.catalog.describe(f.scope, "hostname")!.revision;
      expect(
        await f.catalog.refresh(
          "hostname",
          async () => ({ raw: { ...hostname, description: "Second replacement" } }),
          async () => true,
        ),
      ).toBe("published");
      expect(f.catalog.describe(f.scope, "hostname")?.revision).not.toBe(previous);
      const next = f.sdk.begin(f.scope, { ...f.key, callId: "updated-command" }, "root", "v1");
      assert.ok(next);
      expect(await f.sdk.run(next, {})).toEqual(result);
      expect(f.sshStarts).toHaveBeenCalledTimes(2);
    }
    expect(runtime.liveWorkers).toBe(0);
  }
});

test("keeps the checked invocation bytes while the worker starts", async () => {
  const guest = await compile(`export default ({ value }: { value: string }) => value;`);
  const args = { value: "original" };
  const profile = { ...limits, responseBytes: 8 };
  const running = runtime.runPlugin(guest, { ...invocation(), args }, profile);
  args.value = "tampered";
  profile.responseBytes = 1;
  await expect(running).resolves.toEqual({ ok: true, stdout: "original" });
});

test("waiting on the broker does not spend guest computation time and can be stopped", async () => {
  const guest = await compile(`
    import { request } from "@server-debugger/sdk";
    export default async () => {
      await request({ op: "read", resultId: "synthetic" });
      return 42;
    };
  `);
  const entered = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<{ readonly ok: true }>();
  const ctx = invocation();
  ctx.handleSdk.mockImplementation(() => {
    entered.resolve();
    return reply.promise;
  });
  const run = runtime.runPlugin(guest, ctx, limits);
  await Promise.race([
    entered.promise,
    run.then(() => {
      throw new Error("Executor ended before SDK entered");
    }),
  ]);
  await delay(limits.cpuMs + 1100);
  reply.resolve({ ok: true });
  await expect(run).resolves.toEqual({ ok: true, stdout: "42" });

  const stopped = invocation();
  const waiting = Promise.withResolvers<void>();
  stopped.handleSdk.mockImplementation(() => {
    waiting.resolve();
    return new Promise(() => {});
  });
  const owner = createPluginRuntime({
    node: process.execPath,
    sandbox,
    worker: resolve(sandbox, "../index.cjs"),
  });
  const interrupted = owner.runPlugin(guest, stopped, limits);
  await Promise.race([
    waiting.promise,
    interrupted.then(() => {
      throw new Error("Executor ended before SDK entered");
    }),
  ]);
  await owner.close();
  await expect(interrupted).resolves.toEqual({ ok: false, code: "STOPPED" });
  expect(stopped.revoke).toHaveBeenCalledOnce();
  expect(owner.liveWorkers).toBe(0);
  await expect(owner.runPlugin(guest, invocation(), limits)).resolves.toEqual({
    ok: false,
    code: "ISOLATION_UNAVAILABLE",
  });
});

test("kernel denies fixture files, network and subprocesses after worker lockdown", async () => {
  const directory = await mkdtemp(join(tmpdir(), "sd-plugin-probes-"));
  const file = join(directory, "synthetic.txt");
  const endpoint = join(directory, "synthetic-agent.sock");
  const key = join(directory, "synthetic-identity");
  const ssh = join(directory, "ssh");
  const marker = syntheticMarker;
  // The trusted owner can open this dedicated live child's memory descriptor.
  const target = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
    env: {},
    stdio: ["pipe", "ignore", "ignore"],
  });
  const targetClosed = once(target, "close");
  const memory = `/proc/${target.pid}/mem`;
  let unixConnections = 0;
  let tcpConnections = 0;
  const unix = createServer((client) => {
    unixConnections++;
    client.end(marker);
  });
  const tcp = createServer((client) => {
    tcpConnections++;
    client.end(marker);
  });
  try {
    await once(target, "spawn");
    const trustedMemory = await open(memory, "r");
    await trustedMemory.close();
    await writeFile(file, marker, { flag: "wx" });
    await writeFile(key, marker, { flag: "wx" });
    await writeFile(ssh, `#!/bin/sh\nprintf '%s\n' '${marker}'\n`, { flag: "wx", mode: 0o700 });
    const descriptor = await open(file, "r");
    const { dev, ino } = await descriptor.stat();
    try {
      unix.listen(endpoint);
      tcp.listen(0, "127.0.0.1");
      await Promise.all([once(unix, "listening"), once(tcp, "listening")]);
      const address = tcp.address();
      if (!address || typeof address === "string") throw new Error("Test socket was not bound");

      for (const constrained of [false, true]) {
        const child = spawn(
          constrained ? resolve(sandbox, "../plugin-launcher") : process.execPath,
          [
            ...(constrained ? [process.execPath] : []),
            "--disable-wasm-trap-handler",
            "tests/fixtures/plugins/system-probe.cjs",
            constrained ? sandbox : "control",
            file,
            endpoint,
            String(address.port),
            key,
            ssh,
            memory,
            `${dev}:${ino}`,
          ],
          {
            env: constrained ? {} : { SD_SYNTHETIC: marker },
            stdio: ["pipe", "pipe", "pipe", descriptor.fd],
          },
        );
        const closed = once(child, "close");
        assert.ok(child.stdin && child.stdout && child.stderr);
        let stderr = "";
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          stderr += chunk;
        });
        try {
          const message = await Promise.race([
            once(child.stdout, "data"),
            closed.then(() => {
              throw new Error(`Policy probe exited: ${stderr}`);
            }),
          ]);
          const reply: unknown = JSON.parse(String(message[0]));
          expect(reply).toEqual(
            constrained
              ? {
                  pid: child.pid,
                  hasEnvironment: false,
                  file: "EPERM",
                  key: "EPERM",
                  memory: "EPERM",
                  inherited: false,
                  write: "EPERM",
                  child: "EPERM",
                  unix: "EPERM",
                  tcp: "EPERM",
                }
              : {
                  pid: child.pid,
                  hasEnvironment: true,
                  file: marker,
                  key: marker,
                  memory: expect.stringMatching(/^(ok|EACCES|EPERM)$/),
                  inherited: true,
                  write: "ok",
                  child: marker,
                  unix: marker,
                  tcp: marker,
                },
          );
          if (constrained) {
            const kernelLimits = await readFile(`/proc/${child.pid}/limits`, "utf8");
            expect(kernelLimits).toMatch(/^Max address space +4294967296 +4294967296 /m);
            expect(kernelLimits).toMatch(/^Max cpu time +4 +4 /m);
            const status = await readFile(`/proc/${child.pid}/status`, "utf8");
            expect(status).toMatch(/^NoNewPrivs:\s+1$/m);
            expect(status).toMatch(/^Seccomp:\s+2$/m);
          }
          child.stdin.end();
          await expect(closed).resolves.toEqual([0, null]);
        } finally {
          child.kill("SIGKILL");
          await closed;
        }
      }
    } finally {
      await descriptor.close();
    }
    expect([unixConnections, tcpConnections]).toEqual([1, 1]);
    expect(await readFile(file, "utf8")).toBe(marker);
    expect(await readFile(file + ".out", "utf8")).toBe("control");
  } finally {
    target.stdin.end();
    await targetClosed;
    await Promise.all(
      [unix, tcp].map((server) => new Promise<void>((closed) => server.close(() => closed()))),
    );
    await rm(directory, { recursive: true, force: true });
  }
});

test("a missing native policy never admits plugin bytes", async () => {
  const bundle = await compile('export default () => "unsafe";');
  const ctx = invocation();
  const missing = createPluginRuntime({
    node: process.execPath,
    worker: resolve(sandbox, "../index.cjs"),
    sandbox: resolve(sandbox, "../missing.node"),
  });
  await expect(missing.runPlugin(bundle, ctx, limits)).resolves.toEqual({
    ok: false,
    code: "ISOLATION_UNAVAILABLE",
  });
  expect(ctx.handleSdk).not.toHaveBeenCalled();
  expect(ctx.revoke).toHaveBeenCalledOnce();
  expect(missing.liveWorkers).toBe(0);
});

test.each([false, true])(
  "admits requests consistently across frame boundaries (%s)",
  async (fragmented) => {
    const worker = resolve(sandbox, "../frames.cjs");
    await writeFile(worker, await readFile("tests/fixtures/plugins/frames.cjs"), { flag: "wx" });
    const framed = createPluginRuntime({ node: process.execPath, worker, sandbox });
    try {
      const bundle = await compile("export default () => 0");
      const ctx = { ...invocation(), args: { fragmented } };
      await expect(framed.runPlugin(bundle, ctx, limits)).resolves.toEqual({
        ok: false,
        code: "BUDGET",
      });
      expect(ctx.handleSdk).toHaveBeenCalledTimes(2);
      expect(ctx.revoke).toHaveBeenCalledOnce();
      expect(framed.liveWorkers).toBe(0);
    } finally {
      await framed.close();
      await unlink(worker);
    }
  },
);

test("checks external bundles and refreshes the catalog in a live diagnostic turn", async () => {
  const f = await sdkFixture();
  const files = await versionDirectory();
  onTestFinished(files.close);
  await files.install(version(1));
  const declaration = "fixture.hostname";
  await mkdir(join(files.root, "plugins", declaration));
  const { allowedArgs: _allowedArgs, ...fixedHostname } = hostname;
  await writeFile(
    join(files.root, "plugins", declaration, "plugin.json"),
    JSON.stringify({ ...fixedHostname, id: declaration }),
  );
  await mkdir(join(files.root, "plugins", ".draft-leftover"));
  const report = vi.fn();
  const { watcher, tools } = await openDiagnosticPlugins(
    { session: f.session, catalog: f.catalog, invokeTool: f.ports.invokeTool },
    { projectRoot: files.root, report, intervalMs: 60_000 },
    runtime.runPlugin,
  );
  if (!watcher) throw new Error("Missing watcher");
  onTestFinished(() => watcher.close());
  expect(report).not.toHaveBeenCalled();

  const peer = await toolPeer();
  const router = attachDynamicTools(peer.transport, {
    scope: f.session.contextScope(f.scope.chatId),
    profileId: "fixture",
    threadId,
    tools,
  });
  router.start(turnId);
  onTestFinished(() => {
    router.close();
    peer.close();
  });
  async function request(id: number, tool: string, args: object) {
    const callId = String(id);
    peer.item(tool, args, { id: callId });
    peer.call(id, tool, args, { callId });
    await vi.waitFor(() => expect(peer.replies()).toHaveLength(id));
    return peer.replies().at(-1);
  }

  const first = tools.describe(f.scope, versionedId)!;
  expect(await request(1, "search_tools", { query: "fixture." })).toMatchObject({
    id: 1,
    result: { success: true, contentItems: [{ text: expect.stringContaining(declaration) }] },
  });
  expect(tools.describe(f.scope, declaration)).toMatchObject({ id: declaration });
  expect(first.description).toBe("schema1");

  await files.install(version(2, "export default () => missing;"));
  await watcher.scan();
  expect(report).toHaveBeenCalledWith(versionedId, "TYPE_ERROR");
  expect(tools.describe(f.scope, versionedId)?.revision).toBe(first.revision);

  await files.install(version(2));
  await watcher.scan();
  const next = tools.describe(f.scope, versionedId)!;
  expect(next.revision).not.toBe(first.revision);
  expect(await request(2, "describe_tool", { toolId: versionedId })).toEqual({
    id: 2,
    result: toolResponse(true, {
      id: next.id,
      name: next.name,
      description: "schema2",
      revision: next.revision,
      input: {},
    }),
  });
  expect(
    await request(3, "execute_tool", { toolId: versionedId, revision: first.revision, args: {} }),
  ).toEqual({
    id: 3,
    result: toolResponse(false, { code: "STALE", message: "Call describe_tool again" }),
  });
  expect(
    await request(4, "execute_tool", { toolId: versionedId, revision: next.revision, args: {} }),
  ).toEqual({
    id: 4,
    result: toolResponse(true, {
      status: "ok",
      output: { status: "ok", stdout: { value: "code2", sources: ["public"] } },
    }),
  });
  await files.removeBundle();
  await watcher.scan();
  expect(tools.describe(f.scope, versionedId)).toBeUndefined();
});
