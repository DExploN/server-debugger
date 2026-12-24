import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createDiagnosticCatalog } from "../../src/application/agent/diagnostic-catalog";
import { createDevelopment } from "../../src/application/agent/development";
import { createAgentSessions } from "../../src/application/agent/session";
import { createApproval } from "../../src/application/approval";
import { createExecution } from "../../src/application/execute";
import {
  createCompiledPluginInvoker,
  createToolInvoker,
  createToolPreparation,
} from "../../src/application/plugins/invoke";
import type { ExecutionPorts } from "../../src/application/ports";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import { isDevThread } from "../../src/contracts/development";
import { hasFields } from "../../src/contracts/shape";
import { evaluate, type Facts } from "../../src/domain/policy";
import { openAgent, verifyDevelopment, verifyDiagnostic } from "../../src/host/codex/isolation";
import { createPluginRuntime } from "../../src/host/plugins/runtime";
import { pluginLimits, watchPlugins } from "../../src/host/plugins/watch";
import { createPluginWorkspace } from "../../src/host/plugins/workspace";
import { scriptedThread } from "../fixtures/codex/scripted-turn";
import { setup } from "../fixtures/desktop-ipc";
import { examplesPath, version, versionDirectory, versionedId } from "../fixtures/plugins/versions";
import { prod } from "../fixtures/session";
import { sdkFixture } from "../fixtures/sdk";

test("develop, validate, publish and request the new revision from the original chat", async ({
  onTestFinished,
}) => {
  const output = process.env.SD_OUT;
  if (!output) throw new Error("Build in the isolated runner before starting this test");
  const workers = join(output, "dist", "workers");
  if (!existsSync(join(workers, "sandbox.node"))) {
    const { build } = await import("vite");
    await build({ mode: "workers" });
    execFileSync(process.execPath, ["scripts/build-plugin-sandbox.mjs"], {
      env: { PATH: process.env.PATH, SD_OUT: output },
    });
  }
  const f = await sdkFixture();
  const project = await versionDirectory();
  onTestFinished(project.close);
  const runtime = createPluginRuntime({
    node: process.execPath,
    worker: join(workers, "index.cjs"),
    sandbox: join(workers, "sandbox.node"),
  });
  onTestFinished(() => runtime.close());
  await project.install(version(1));
  const siblingId = "fixture.sibling";
  const siblingDirectory = join(project.root, "plugins", siblingId);
  const siblingManifest = {
    ...version(1).manifest,
    id: siblingId,
    description: "Other utility",
  };
  await mkdir(join(siblingDirectory, "tests"), { recursive: true });
  for (const [path, value] of Object.entries(version(1).files)) {
    await writeFile(join(siblingDirectory, path), value);
  }
  await writeFile(join(siblingDirectory, "plugin.json"), JSON.stringify(siblingManifest));
  const watch = watchPlugins({
    projectRoot: project.root,
    catalog: f.catalog,
    report: vi.fn(),
    runPlugin: runtime.runPlugin,
    intervalMs: 60_000,
  });
  onTestFinished(() => watch.close());
  await watch.ready;
  const runPlugin = vi.fn(runtime.runPlugin);
  let beforeManifest: (() => Promise<void>) | undefined;
  const workspace = createPluginWorkspace({
    projectRoot: project.root,
    stateRoot: project.root,
    catalog: f.catalog,
    installer: join(workers, "plugin-install"),
    beginInstall: watch.beginInstall,
    runPlugin,
    async beforeManifest() {
      await beforeManifest?.();
    },
  });

  const shown = Promise.withResolvers<ApprovalPrompt>();
  const facts: Facts = {
    targetIds: new Set([prod.id]),
    grants: { serverIds: new Set([prod.id]), containerDecisions: new Map() },
    resourceAccess: () => "allow",
    isTemplateAllowed: () => false,
  };
  const approval = createApproval({
    current: (scope) => f.session.current(scope),
    binding: () => ({ documentId: 1, routeRevision: 1 }),
    evaluate: (plan) => evaluate(plan, facts),
    revise: () => undefined,
    publish: shown.resolve,
    maxPending: 1,
    timeoutMs: 5000,
  });
  const start = vi.fn<ExecutionPorts["executor"]["start"]>(async () => ({ status: "ok" }));
  const execution = createExecution({
    session: f.session,
    audit: f.audit,
    approval,
    maxPending: 1,
    authorizeReplay: (scope, key) =>
      scope.chatId === key.chatId && scope.sessionId === key.sessionId,
    prepareAction: createToolPreparation(f.catalog, {
      facts: () => facts,
      resolveTarget: () => prod,
    }),
    executor: { start },
  });
  const program = createCompiledPluginInvoker(f.catalog.acquire, pluginLimits, runtime.runPlugin);
  const executedRevisions: string[] = [];
  const tools = createDiagnosticCatalog({
    session: f.session,
    catalog: f.catalog,
    invokeTool: createToolInvoker(f.catalog, execution),
    run(ctx, args, invoker) {
      executedRevisions.push(ctx.revision);
      return program(ctx, args, invoker);
    },
  });
  const diagnosticPeer = scriptedThread("diagnostic");
  const diagnostic = createAgentSessions(f.session, async (scope) =>
    verifyDiagnostic(
      await openAgent("diagnostic", diagnosticPeer.context, {
        profileId: "diagnostic-fixture",
        scope,
        tools,
      }),
    ),
  );
  const devPeer = scriptedThread("plugin-development");
  const siblingPeer = scriptedThread("other-development");
  let next = 0;
  const development = createDevelopment(
    workspace,
    async (files, authorized) => {
      const port = await openAgent(
        "development",
        (next++ === 0 ? devPeer : siblingPeer).context,
        undefined,
        files,
        authorized,
      );
      onTestFinished(port.close);
      return verifyDevelopment(port);
    },
    () => () => {},
  );
  const ipc = setup(diagnostic, development);
  const binding = await ipc.bind("development-flow");
  async function openDraft(draftId: string) {
    const reply = await ipc.invoke("startDevelopment", { ...binding, draftId });
    if (!hasFields(reply, "ok", "value") || reply.ok !== true || !isDevThread(reply.value))
      throw new Error("IPC did not open a draft");
    return reply.value;
  }

  const chat = f.scope.chatId;
  const before = diagnosticPeer.nextTurn();
  expect(
    await ipc.invoke("sendMessage", { ...binding, chatId: chat, text: "Find the utility" }),
  ).toMatchObject({ ok: true });
  await expect(
    before.call("catalog-before", "describe_tool", { toolId: versionedId }),
  ).resolves.toMatchObject({
    success: true,
    contentItems: [{ text: expect.stringContaining("schema1") }],
  });
  before.complete();
  const originalChat = diagnostic.snapshot(chat);
  expect(originalChat?.turns).toMatchObject([{ status: "completed" }]);
  const v1 = f.catalog.describe(f.scope, versionedId)!.revision;

  const thread = await openDraft(versionedId);
  const other = await openDraft(siblingId);
  const publish = () =>
    ipc.invoke("publishDraft", { ...binding, draftId: versionedId, base: thread.base });
  expect(other.threadId).not.toBe(thread.threadId);
  const task = "Добавь фильтр по коду 502 за 5 минут и верни JSON";
  const implementation = `
    import { request } from "@server-debugger/sdk";
    export default async (args: { code: number; minutes: number; target?: string }) => {
      if (args.target) await request({ op: "proposeSsh", target: args.target, command: "whoami" });
      const sample = [{ code: 502, age: 2 }, { code: 404, age: 3 }, { code: 502, age: 8 }];
      return JSON.stringify(sample.filter(row => row.code === args.code && row.age <= args.minutes));
    };
  `;
  const examples = JSON.stringify([
    {
      args: { code: 502, minutes: 5 },
      stdout: '[{"code":502,"age":2}]',
    },
    { args: { code: 502, minutes: 1 }, stdout: "[]" },
  ]);
  async function askForEdit(source: string) {
    const change = devPeer.nextTurn();
    const pending = ipc.invoke("requestChange", { ...binding, draftId: versionedId, text: task });
    await change.started;
    const inputs = { "index.ts": source, [examplesPath]: examples };
    const hashes: Record<string, string> = {};
    for (const [path, text] of Object.entries(inputs)) {
      const result = await change.call(
        `write-${devPeer.calls.length}-${path}`,
        "write_draft_file",
        { path, text },
      );
      expect(result).toMatchObject({
        success: true,
        contentItems: [{ text: expect.stringContaining("sha256") }],
      });
      const reply = result as { contentItems: [{ text: string }] };
      hashes[path] = (JSON.parse(reply.contentItems[0].text) as { sha256: string }).sha256;
    }
    const manifest = {
      ...version(2).manifest,
      input: {
        code: { type: "number", required: true, min: 100, max: 599 },
        minutes: { type: "number", required: true, min: 1, max: 60 },
        target: { type: "string", required: false, minLength: 1, maxLength: 128 },
      },
      capabilities: ["ssh-proposal"],
      files: hashes,
    };
    expect(
      await change.call(`manifest-${devPeer.calls.length}`, "write_draft_file", {
        path: "plugin.json",
        text: JSON.stringify(manifest),
      }),
    ).toMatchObject({ success: true });
    change.complete();
    expect(await pending).toEqual({ ok: true });
  }

  await askForEdit("export default () => missingName;");
  await expect(publish()).resolves.toEqual({ ok: true, value: { code: "INVALID" } });
  expect(f.catalog.describe(f.scope, versionedId)?.revision).toBe(v1);
  await askForEdit(implementation);
  expect(f.catalog.describe(f.scope, versionedId)?.description).toBe("schema1");
  const staged = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  beforeManifest = () => {
    staged.resolve();
    return resume.promise;
  };
  let authorized = true;
  const revoked = development.publishDraft(versionedId, thread.base, () => authorized);
  await staged.promise;
  authorized = false;
  resume.resolve();
  expect(await revoked).toEqual({ code: "UNAVAILABLE" });
  expect(runPlugin).not.toHaveBeenCalled();
  expect(f.catalog.describe(f.scope, versionedId)?.revision).toBe(v1);
  beforeManifest = undefined;

  const exampleRan = Promise.withResolvers<void>();
  const nextExample = Promise.withResolvers<void>();
  runPlugin.mockImplementationOnce(async (bundle, invocation, limits) => {
    const proof = await runtime.runPlugin(bundle, invocation, limits);
    exampleRan.resolve();
    await nextExample.promise;
    return proof;
  });
  authorized = true;
  const duringExamples = development.publishDraft(versionedId, thread.base, () => authorized);
  await exampleRan.promise;
  authorized = false;
  nextExample.resolve();
  expect(await duringExamples).toEqual({ code: "UNAVAILABLE" });
  expect(runPlugin).toHaveBeenCalledTimes(1);
  expect(f.catalog.describe(f.scope, versionedId)?.revision).toBe(v1);
  await expect(publish()).resolves.toEqual({ ok: true, value: "published" });
  expect(start).not.toHaveBeenCalled();
  expect(executedRevisions).toEqual([]);
  expect(await openDraft(siblingId)).toEqual(other);
  expect(await readFile(join(siblingDirectory, "plugin.json"), "utf8")).toBe(
    JSON.stringify(siblingManifest),
  );
  expect(diagnostic.snapshot(chat)).toEqual(originalChat);
  expect(diagnosticPeer.calls.filter((method) => method === "turn/start")).toHaveLength(1);

  const after = diagnosticPeer.nextTurn();
  expect(
    await ipc.invoke("sendMessage", {
      ...binding,
      chatId: chat,
      text: "Request the updated filter",
    }),
  ).toMatchObject({ ok: true });
  const described = await after.call("catalog-after", "describe_tool", { toolId: versionedId });
  expect(described).toMatchObject({
    success: true,
    contentItems: [{ text: expect.stringContaining("schema2") }],
  });
  const v2 = f.catalog.describe(f.scope, versionedId)!.revision;
  expect(v2).not.toBe(v1);
  const args = { code: 502, minutes: 5, target: prod.alias };
  await expect(
    after.call("stale", "execute_tool", { toolId: versionedId, revision: v1, args }),
  ).resolves.toMatchObject({ success: false });
  const pending = after.call("execute-v2", "execute_tool", {
    toolId: versionedId,
    revision: v2,
    args,
  });
  const prompt = await shown.promise;
  expect(start).not.toHaveBeenCalled();
  approval.decide(prompt.id, { kind: "allow" });
  expect(await pending).toMatchObject({
    success: true,
    contentItems: [{ text: expect.stringContaining("502") }],
  });
  expect(start).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      scope: expect.objectContaining({ chatId: chat }),
      action: expect.objectContaining({ command: { kind: "text", text: "whoami" } }),
    }),
  );
  expect(executedRevisions).toEqual([v2]);
  expect(diagnosticPeer.calls.filter((method) => method === "thread/start")).toHaveLength(1);
  after.complete();
}, 15_000);
