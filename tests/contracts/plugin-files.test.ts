import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rename, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, vi } from "vitest";
import hostname from "../../plugins/hostname/plugin.json";
import { createSdk } from "../../src/application/plugins/sdk";
import { createApproval } from "../../src/application/approval";
import { createExecution } from "../../src/application/execute";
import {
  createCompiledPluginInvoker,
  createToolInvoker,
  createToolPreparation,
} from "../../src/application/plugins/invoke";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import { evaluate, type Facts } from "../../src/domain/policy";
import { templateKey } from "../../src/domain/action";
import { createPluginRuntime } from "../../src/host/plugins/runtime";
import { pluginLimits, watchPlugins } from "../../src/host/plugins/watch";
import { sdkFixture } from "../fixtures/sdk";
import { prod } from "../fixtures/session";
import { version, versionDirectory, versionedId } from "../fixtures/plugins/versions";

test("publishes and runs verified TypeScript in the original chat", async ({ onTestFinished }) => {
  const f = await sdkFixture();
  const files = await versionDirectory();
  let workerDir = resolve(process.env.SD_OUT ?? ".", "dist", "workers");
  if (!existsSync(join(workerDir, "sandbox.node"))) {
    const output = await mkdtemp(join(tmpdir(), "sd-refresh-runtime-"));
    onTestFinished(() => rm(output, { recursive: true, force: true }));
    workerDir = join(output, "dist", "workers");
    const { build } = await import("vite");
    await build({ mode: "workers", build: { outDir: workerDir } });
    execFileSync(process.execPath, ["scripts/build-plugin-sandbox.mjs"], {
      env: { PATH: process.env.PATH, SD_OUT: output },
    });
  }
  const runtime = createPluginRuntime({
    node: process.execPath,
    worker: join(workerDir, "index.cjs"),
    sandbox: join(workerDir, "sandbox.node"),
  });
  const report = vi.fn();
  const first = version(
    1,
    `
    import { request } from "@server-debugger/sdk";
    export default async (args: { wait?: boolean }) => {
      if (args.wait) await request({ op: "form", schema: {
        title: "fixture", fields: [{ id: "name", label: "Name", type: "text",
          privacy: "public", required: true }],
      } });
      return "code1";
    };
  `,
  );
  const withSchema = {
    ...first,
    manifest: {
      ...first.manifest,
      input: { wait: { type: "boolean", required: false } },
      capabilities: ["form" as const],
    },
  };
  await files.write("plugin.json", JSON.stringify(withSchema.manifest));
  const watch = watchPlugins({
    projectRoot: files.root,
    catalog: f.catalog,
    report,
    runPlugin: runtime.runPlugin,
    intervalMs: 20,
  });
  let formReady = Promise.withResolvers<void>();
  const sdk = createSdk({
    ...f.ports,
    describe: f.catalog.describeProgram,
    run: createCompiledPluginInvoker(f.catalog.acquire, pluginLimits, runtime.runPlugin),
    forms: {
      ...f.ports.forms,
      async publish(scope, prompt) {
        await f.ports.forms.publish(scope, prompt);
        formReady.resolve();
      },
      timeoutMs: 4000,
    },
  });
  const current = () => f.catalog.describe(f.scope, versionedId);
  try {
    await watch.ready;
    expect(current()).toBeUndefined();
    expect(report).toHaveBeenCalledWith(versionedId, "UNREADABLE");
    await files.install(withSchema);
    await vi.waitFor(() => expect(current()?.description).toBe("schema1"), { timeout: 5000 });
    const revision = current()!.revision;
    const firstCall = sdk.begin(f.scope, f.key, versionedId, revision)!;
    const running = sdk.run(firstCall, { wait: true });
    await Promise.race([
      formReady.promise,
      running.then(() => {
        throw new Error("Worker ended before opening the form");
      }),
    ]);

    await files.install(version(2, "export default () => missingName;"));
    await vi.waitFor(() => expect(report).toHaveBeenCalledWith(versionedId, "TYPE_ERROR"));
    expect(current()?.revision).toBe(revision);

    await files.install(version(3));
    await vi.waitFor(() => expect(current()?.description).toBe("schema3"), { timeout: 5000 });
    expect(sdk.begin(f.scope, f.key, versionedId, revision)).toBeUndefined();
    await expect(running).resolves.toEqual({ ok: true, stdout: "code1" });
    expect(f.dismiss).toHaveBeenCalledOnce();
    const newest = sdk.begin(f.scope, f.key, versionedId, current()!.revision)!;
    await expect(sdk.run(newest, {})).resolves.toEqual({ ok: true, stdout: "code3" });
    await files.install(withSchema);
    await vi.waitFor(() => expect(current()?.description).toBe("schema1"));
    formReady = Promise.withResolvers<void>();
    const beforeRemoval = sdk.begin(f.scope, f.key, versionedId, current()!.revision)!;
    const removing = sdk.run(beforeRemoval, { wait: true });
    await Promise.race([
      formReady.promise,
      removing.then(() => {
        throw new Error("Worker ended before opening the second form");
      }),
    ]);
    await files.removeBundle();
    await vi.waitFor(() => expect(current()).toBeUndefined());
    await expect(removing).resolves.toEqual({ ok: true, stdout: "code1" });
    expect(f.dismiss).toHaveBeenCalledTimes(2);
    expect(runtime.liveWorkers).toBe(0);
  } finally {
    await Promise.all([watch.close(), runtime.close()]);
    await files.close();
    await f.session.close();
  }
}, 12_000);

test("reload keeps template grants and discards unanswered decisions on update or removal", async () => {
  const f = await sdkFixture();
  const id = "hostname.fixture";
  const files = await versionDirectory(id);
  await files.write("plugin.json", JSON.stringify({ ...hostname, id }));
  const watch = watchPlugins({
    projectRoot: files.root,
    catalog: f.catalog,
    report: vi.fn(),
    intervalMs: 60_000,
  });
  const current = () => f.catalog.describe(f.scope, id);
  const grants = new Set<string>();
  const facts = (): Facts => ({
    targetIds: new Set([prod.id]),
    grants: { serverIds: new Set([prod.id]), containerDecisions: new Map() },
    resourceAccess: () => "deny",
    isTemplateAllowed: (key) => grants.has(key),
  });
  let shown = Promise.withResolvers<ApprovalPrompt>();
  const publish = vi.fn((prompt: ApprovalPrompt) => shown.resolve(prompt));
  const approval = createApproval({
    current: (scope) => f.session.current(scope),
    binding: () => ({ documentId: 1, routeRevision: 1 }),
    evaluate: (plan) => evaluate(plan, facts()),
    revise: () => undefined,
    publish,
    maxPending: 3,
    timeoutMs: 2000,
  });
  const entered = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<{ status: "ok" }>();
  const start = vi.fn(() => Promise.resolve({ status: "ok" as const }));

  const prepare = createToolPreparation(f.catalog, { resolveTarget: () => prod, facts });
  const invoke = createToolInvoker(
    f.catalog,
    createExecution({
      session: f.session,
      audit: f.audit,
      approval,
      maxPending: 3,
      authorizeReplay: () => true,
      prepareAction: prepare,
      executor: { start },
    }),
  );
  function call(callId: string) {
    return {
      toolId: id,
      revision: current()!.revision,
      key: { ...f.key, callId },
      args: { target: prod.alias },
    };
  }
  try {
    await watch.ready;
    const pending = invoke(f.scope, call("old"));
    const old = await shown.promise;
    const initial = await prepare(f.scope, {
      ...call("review"),
      input: { toolId: id, revision: current()!.revision, args: { target: prod.alias } },
      key: { ...f.key, actionId: "tool" },
      utilityVersion: hostname.version,
    });
    if (initial.plan.action.kind !== "ssh" || initial.plan.action.command.kind !== "template")
      throw new Error("Expected an SSH template");
    grants.add(templateKey(initial.plan.action.command.template));

    const migrated = { ...hostname, id, description: "Changed description" };
    await files.write("plugin.json", JSON.stringify(migrated));
    await watch.scan();
    expect(() => approval.decide(old.id, { kind: "allow" })).toThrow("no longer active");
    await expect(pending).resolves.toMatchObject({ status: "denied" });
    expect(start).not.toHaveBeenCalled();
    await expect(invoke(f.scope, call("same-template"))).resolves.toMatchObject({ status: "ok" });
    expect(publish).toHaveBeenCalledOnce();

    const widened = {
      ...migrated,
      input: {
        target: { ...hostname.input.target, maxLength: hostname.input.target.maxLength + 1 },
      },
    };
    start.mockImplementationOnce(() => {
      entered.resolve();
      return complete.promise;
    });
    const started = invoke(f.scope, call("started-before-update"));
    await Promise.race([
      entered.promise,
      started.then(() => {
        throw new Error("Expected granted action to start");
      }),
    ]);
    shown = Promise.withResolvers<ApprovalPrompt>();
    await files.write("plugin.json", JSON.stringify(widened));
    await watch.scan();
    complete.resolve({ status: "ok" });
    await expect(started).resolves.toMatchObject({ status: "ok" });
    const waiting = invoke(f.scope, call("wider-template"));
    const prompt = await shown.promise;
    expect(publish).toHaveBeenCalledTimes(2);
    const pluginRoot = join(files.root, "plugins");
    const replacement = join(files.root, "previous-plugins");
    const beforeRemoval = current()!.revision;
    await rename(pluginRoot, replacement);
    await symlink(replacement, pluginRoot);
    await watch.scan();
    expect(current()?.revision).toBe(beforeRemoval);
    expect(approval.pendingCount()).toBe(1);
    await unlink(pluginRoot);
    await watch.scan();
    expect(() => approval.decide(prompt.id, { kind: "allow" })).toThrow("no longer active");
    await expect(waiting).resolves.toMatchObject({ status: "denied" });
    expect(start).toHaveBeenCalledTimes(2);
    expect(current()).toBeUndefined();

    await rename(replacement, pluginRoot);
    await watch.scan();
    expect(current()).toMatchObject({ description: widened.description });
    expect(current()!.revision).not.toBe(beforeRemoval);
  } finally {
    complete.resolve({ status: "ok" });
    await watch.close();
    await files.close();
    await f.session.close();
  }
});
