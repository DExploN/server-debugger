import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { PluginInvocation } from "../../src/contracts/plugin-runtime";
import { fixture, fixtures, target, workRoot } from "./ssh-exec-fixture.ts";

const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(
      /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier) ? `${specifier}.ts` : specifier,
      context,
    );
  },
});

const [
  { createSdk },
  { createResults },
  { createCompiledPluginInvoker },
  { buildPlugin },
  { createPluginRuntime },
] = await Promise.all([
  import("../../src/application/plugins/sdk"),
  import("../../src/application/results"),
  import("../../src/application/plugins/invoke"),
  import("../../src/host/plugins/build"),
  import("../../src/host/plugins/runtime"),
]).finally(() => hook.deregister());

await test(
  "stopping a compiled SDK invocation before and after the write barrier",
  { timeout: 45_000 },
  async (t) => {
    const phase = process.env.SD_PLUGIN_STOP_PHASE;
    const marker = process.env.SD_PLUGIN_STOP_MARKER;
    assert.ok(phase === "before" || phase === "after");
    assert.ok(marker && /^[a-z0-9-]+$/.test(marker));
    const evidence = `/output/plugin-stop-${marker}`;
    const command = `${fixtures}/append-wait.sh ${marker} ${workRoot}/${marker}`;
    const approval = Promise.withResolvers<void>();
    const connection = Promise.withResolvers<ChildProcess>();
    const f = await fixture(
      t,
      (file, args, options) => {
        const process = spawn(file, [...args], options);
        if (args.at(-1) === command) connection.resolve(process);
        return process;
      },
      command,
      {
        live: true,
        ...(phase === "before" && { waitForDecision: () => approval.resolve() }),
      },
    );
    const ctxKey = {
      profileId: "ssh-exec",
      sessionId: f.scope.sessionId,
      chatId: f.scope.chatId,
      dialogId: "plugin-stop",
      turnId: "turn-1",
      callId: marker,
    };
    const declaration = {
      id: "compiled",
      revision: "1",
      input: {},
      capabilities: ["ssh-proposal", "form"] as const,
    };
    const access = { revision: {}, capabilities: declaration.capabilities };
    const form = Promise.withResolvers<void>();
    const liveForms = new Set<string>();
    const binding = {};
    const runtime = createPluginRuntime({
      node: process.execPath,
      worker: resolve(process.env.SD_OUT ?? ".", "dist/workers/index.cjs"),
      sandbox: resolve(process.env.SD_OUT ?? ".", "dist/workers/sandbox.node"),
    });
    const bundle = await buildPlugin({
      entry: "plugin.ts",
      files: {
        "plugin.ts": new TextEncoder().encode(`
      import { request } from "@server-debugger/sdk";
      export default async (args: { command: string; target: string; ask: boolean }) => {
        const write = request({ op: "proposeSsh", target: args.target, command: args.command, purpose: "Write a test marker", details: "Run the fixture marker script" });
        if (args.ask) {
          await request({ op: "form", schema: { title: "Synthetic", fields: [
            { id: "text", label: "Text", type: "text", privacy: "public", required: true }
          ] } });
        }
        return await write;
      };
    `),
      },
    });
    const limits = {
      bundleBytes: 8192,
      responseBytes: 4096,
      memoryBytes: 2 * 1024 * 1024,
      cpuMs: 75,
      calls: 2,
      parallel: 2,
    };
    const stop = new AbortController();
    t.after(() => stop.abort());
    t.after(() => runtime.close());

    function cancellable(host: PluginInvocation): PluginInvocation {
      return {
        ...host,
        current: () => host.current() && !stop.signal.aborted,
        subscribe(notify) {
          const unsubscribe = host.subscribe(notify);
          stop.signal.addEventListener("abort", notify, { once: true });
          return () => {
            unsubscribe();
            stop.signal.removeEventListener("abort", notify);
          };
        },
      };
    }

    const health = await buildPlugin({
      entry: "health.ts",
      files: { "health.ts": new TextEncoder().encode('export default () => "ok";') },
    });
    const action = Promise.withResolvers<Awaited<ReturnType<typeof f.invoke>>>();
    const actual = createCompiledPluginInvoker(
      (id, revision) =>
        revision !== "1"
          ? undefined
          : id === declaration.id
            ? bundle
            : id === "health"
              ? health
              : undefined,
      limits,
      (selected, host, caps) =>
        runtime.runPlugin(selected, host.args.ask ? cancellable(host) : host, caps),
    );
    const sdk = createSdk({
      session: f.session,
      catalog: f.catalog,
      invokeTool: async (...args) => {
        const reply = await f.invoke(...args);
        action.resolve(reply);
        return reply;
      },
      files: { copy: () => Promise.resolve({ status: "denied" }) },
      results: createResults(f.session),
      forms: {
        binding: () => binding,
        publish: (_scope, prompt) => {
          liveForms.add(prompt.id);
          form.resolve();
        },
        dismiss: (_scope, id) => {
          liveForms.delete(id);
        },
        timeoutMs: 20_000,
        maxPending: 2,
        now: Date.now,
      },
      maxCalls: 2,
      maxDepth: 0,
      access: () => access,
      authorize: (scope, key) => scope.sessionId === key.sessionId && scope.chatId === key.chatId,
      describe: (_scope, id) =>
        id === declaration.id
          ? declaration
          : id === "health"
            ? { ...declaration, id, capabilities: [] }
            : undefined,
      onChange: () => () => {},
      run: actual,
      showTable() {},
    });
    const ctx = sdk.begin(f.scope, ctxKey, declaration.id, declaration.revision);
    assert.ok(ctx);
    const pending = sdk.run(ctx, { command, target: target.alias, ask: true });

    function beforeDeadline<T>(task: Promise<T>, label: string) {
      const timer = AbortSignal.timeout(5000);
      return Promise.race([
        task,
        new Promise<never>((_, reject) =>
          timer.addEventListener("abort", () => reject(new Error(label)), { once: true }),
        ),
      ]);
    }

    const firstEvent = phase === "before" ? approval.promise : connection.promise;
    await beforeDeadline(
      Promise.race([
        Promise.all([firstEvent, form.promise]),
        pending.then(() => assert.fail("Worker stopped before barrier")),
      ]),
      "Worker did not reach the barrier",
    );
    assert.equal(liveForms.size, 1);
    assert.equal(f.pendingApprovals(), Number(phase === "before"));
    if (phase === "after") {
      const deadline = Date.now() + 15_000;
      for (;;) {
        const receipt = await readFile(`/evidence/plugin-stop-${marker}.drop`, "utf8").catch(
          (error: unknown) => {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          },
        );
        if (receipt !== undefined) {
          assert.equal(receipt, `${marker}\n`);
          break;
        }
        assert.ok(Date.now() < deadline);
        await delay(25);
      }
    }

    stop.abort();
    const workerReply = await beforeDeadline(pending, "Worker did not stop");
    assert.deepEqual(workerReply, { ok: false, code: "STOPPED" });
    assert.equal(runtime.liveWorkers, 0);
    assert.equal(liveForms.size, 0);
    if (phase === "after") {
      const ssh = await connection.promise;
      assert.ok(ssh.kill("SIGKILL"));
    }
    const execution = await beforeDeadline(action.promise, "Action did not settle");
    assert.equal(execution.status, phase === "after" ? "unknown" : "denied");
    assert.equal(f.pendingApprovals(), 0);
    if (phase === "after") {
      const redelivered = sdk.begin(f.scope, ctxKey, declaration.id, declaration.revision);
      assert.ok(redelivered);
      const replayed = await beforeDeadline(
        sdk.run(redelivered, {
          command,
          target: target.alias,
          ask: false,
        }),
        "Replayed action did not settle",
      );
      assert.deepEqual(replayed, { ok: true, stdout: '{"ok":true,"status":"unknown"}' });
      assert.deepEqual(f.attempts, [command]);
      assert.equal(f.prompts.length, 1);
      assert.deepEqual(
        (await f.audit.entries({})).map(({ status }) => status),
        ["unknown"],
      );
    } else {
      assert.deepEqual(f.attempts, []);
      assert.deepEqual(await f.audit.entries({}), []);
    }
    const other = f.session.scope(f.session.openChat("Other"));
    const otherCtx = sdk.begin(
      other,
      { ...ctxKey, chatId: other.chatId },
      "health",
      declaration.revision,
    );
    assert.ok(otherCtx);
    const otherReply = await beforeDeadline(sdk.run(otherCtx, {}), "Other chat did not settle");
    assert.deepEqual(otherReply, { ok: true, stdout: "ok" });
    await writeFile(
      `${evidence}.json`,
      JSON.stringify({
        phase,
        marker,
        worker: workerReply.code,
        execution: execution.status,
        prompts: f.prompts.length,
        workers: runtime.liveWorkers,
        forms: liveForms.size,
        pendingApprovals: f.pendingApprovals(),
        other: otherReply.stdout,
      }),
      { flag: "wx" },
    );
  },
);
