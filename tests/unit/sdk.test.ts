import { expect, test, vi } from "vitest";
import dockerExec from "../../src/main/stock-plugins/docker-exec/plugin.json";
import dockerLogs from "../../src/main/stock-plugins/docker-logs/plugin.json";
import dockerNetworkInspect from "../../src/main/stock-plugins/docker-network-inspect/plugin.json";
import dockerStats from "../../src/main/stock-plugins/docker-stats/plugin.json";
import printenv from "../../src/main/stock-plugins/printenv/plugin.json";
import journalctl from "../../src/main/stock-plugins/journalctl/plugin.json";
import stat from "../../src/main/stock-plugins/stat/plugin.json";
import { readCommandRevision } from "../../src/domain/read-command";
import { privateOutput, publicRow, sdkFixture, secretOutput, source } from "../fixtures/sdk";
import { prod, stage } from "../fixtures/session";
const privateRow = "synthetic-private-row";
const secretRow = "synthetic-secret-row";

const ssh = {
  op: "ssh",
  toolId: "hostname",
  revision: `${readCommandRevision}-1`,
  args: { target: prod.alias, args: [] },
};
const child = (toolId = "child") => ({ op: "invoke", toolId, args: {} });
const invalid = { ok: false, code: "INVALID" };
const denied = { ok: false, code: "DENIED" };

test("SDK system snapshots preserve validation, file grants and output classification", async () => {
  const f = await sdkFixture({ grants: ["ssh"] });
  const log = f.catalog.registerStock(journalctl, "fixture");
  const metadata = f.catalog.registerStock(stat, "fixture");
  const handle = (message: unknown) => f.sdk.handleSdk(f.root, message);
  expect(await handle({ op: "commandRevision", toolId: log.id })).toEqual({
    ok: true,
    revision: log.revision,
  });
  const read = {
    op: "ssh",
    toolId: log.id,
    revision: log.revision,
    args: { target: prod.alias, args: ["25"] },
  };
  expect(await handle(read)).toEqual({ ok: true, status: "ok", stdout: publicRow });
  expect(await handle({ ...read, args: { target: prod.alias, args: ["25", "-f"] } })).toEqual(
    invalid,
  );
  expect(await handle({ op: "commandRevision", toolId: metadata.id })).toEqual(denied);
  expect(
    await handle({
      ...read,
      toolId: metadata.id,
      revision: metadata.revision,
      args: { target: prod.alias, args: [source.path] },
    }),
  ).toEqual(denied);
  expect(f.sshStarts).toHaveBeenCalledOnce();
});

test("SDK Docker reads share command validation and keep private logs out of SDK replies", async () => {
  const f = await sdkFixture({ grants: ["ssh"] });
  const { revision, id } = f.catalog.registerStock(dockerLogs, "fixture");
  const handle = (message: unknown) => f.sdk.handleSdk(f.root, message);
  expect(await handle({ op: "commandRevision", toolId: id })).toEqual({ ok: true, revision });
  const read = { op: "ssh", toolId: id, revision, args: { target: prod.alias, args: ["worker"] } };
  expect(await handle(read)).toEqual({ ok: true, status: "ok", stdout: publicRow });
  expect(await handle({ ...read, args: { ...read.args, args: ["--follow", "worker"] } })).toEqual(
    invalid,
  );
  expect(await handle({ ...read, args: { ...read.args, target: stage.alias } })).toEqual(denied);
  for (const [manifest, args, invalidArgs] of [
    [dockerStats, [], ["--no-stream=false"]],
    [dockerNetworkInspect, ["project_default"], ["project_default", "other"]],
  ] as const) {
    const tool = f.catalog.registerStock(manifest, "fixture");
    expect(await handle({ op: "commandRevision", toolId: tool.id })).toEqual({
      ok: true,
      revision: tool.revision,
    });
    const request = {
      ...read,
      toolId: tool.id,
      revision: tool.revision,
      args: { target: prod.alias, args },
    };
    expect(await handle(request)).toEqual({ ok: true, status: "ok", stdout: publicRow });
    expect(await handle({ ...request, args: { ...request.args, args: invalidArgs } })).toEqual(
      invalid,
    );
  }
  const exec = f.catalog.registerStock(dockerExec, "fixture");
  const cat = f.catalog.describe(f.scope, "cat")!;
  expect(
    await handle({
      ...read,
      toolId: exec.id,
      revision: exec.revision,
      args: {
        target: prod.alias,
        args: ["worker", { toolId: cat.id, revision: cat.revision, args: [source.path] }],
      },
    }),
  ).toEqual(denied);
  expect(f.sshStarts).toHaveBeenCalledTimes(3);
  expect(f.actionPrompts).toHaveLength(0);
});

test("SDK uses current nested Docker exec revisions and preserves the direct printenv restriction", async () => {
  const f = await sdkFixture();
  const { id: toolId, revision } = f.catalog.registerStock(dockerExec, "fixture");
  const env = f.catalog.registerStock(printenv, "fixture");
  const handle = (message: unknown) => f.sdk.handleSdk(f.root, message);
  expect(await handle({ op: "commandRevision", toolId })).toEqual({ ok: true, revision });
  const cat = f.catalog.describe(f.scope, "cat")!;
  const tail = f.catalog.describe(f.scope, "tail")!;
  const child = { toolId: cat.id, revision: cat.revision, args: [source.path] };
  const exec = { toolId, revision, args: ["worker", child] };
  const read = { op: "ssh", toolId, revision, args: { target: prod.alias, args: exec.args } };
  expect(await handle(read)).toEqual({ ok: true, status: "ok", stdout: publicRow });
  const pipeline = {
    op: "runPipeline",
    revision: "5",
    args: {
      target: prod.alias,
      args: [exec, { toolId: tail.id, revision: tail.revision, args: ["-n", "1"] }],
    },
  };
  expect(await handle(pipeline)).toEqual({ ok: true, status: "ok", stdout: publicRow });
  expect(await handle({ ...read, args: { ...read.args, sudo: true } })).toEqual(denied);
  expect(
    await handle({
      ...pipeline,
      args: { ...pipeline.args, args: [{ ...exec, sudo: true }, pipeline.args.args[1]] },
    }),
  ).toEqual(denied);
  expect(
    await handle({
      ...read,
      args: { ...read.args, args: ["worker", { ...child, revision: "old" }] },
    }),
  ).toEqual({ ok: false, code: "STALE" });
  expect(
    await handle({
      ...read,
      args: {
        ...read.args,
        args: ["worker", { ...child, args: [{ _concat: ["/", { _substitution: child }] }] }],
      },
    }),
  ).toEqual(invalid);
  expect(
    await handle({
      ...read,
      args: {
        ...read.args,
        args: ["worker", { toolId: env.id, revision: env.revision, args: ["APP_ENV"] }],
      },
    }),
  ).toEqual(denied);
  expect(f.sshStarts).toHaveBeenCalledTimes(2);
});

test("nested call cannot grant itself access", async () => {
  const f = await sdkFixture({
    grants: ["ssh", "files", "ssh-proposal", "results", "invoke", "form"],
  });
  const handle = (message: unknown) => f.sdk.handleSdk(f.root, message);

  const longCall = f.sdk.begin(f.scope, { ...f.key, callId: "x".repeat(120) }, "root", "v1");
  expect(longCall).toBeDefined();
  const valid = await f.sdk.handleSdk(longCall!, ssh);
  expect(valid).toMatchObject({ ok: true, stdout: publicRow });
  const validCount = f.sshStarts.mock.calls.length;
  const startsSinceControl = () => f.sshStarts.mock.calls.length - validCount;

  expect(await handle({ ...ssh, args: { target: 7 } })).toEqual(invalid);
  expect(await handle({ ...ssh, toolId: "/usr/bin/hostname" })).toEqual(invalid);
  const invalidStarts = startsSinceControl();

  const foreignId = f.results.save(
    f.foreign,
    {
      columns: [{ id: 0, heading: "test" }],
      rows: [{ id: 0, cells: [{ value: "foreign", sources: ["public"] }] }],
    },
    "agent",
  );
  expect(await handle({ op: "read", resultId: foreignId })).toEqual(denied);
  expect(f.sdk.begin(f.foreign, f.key, "root", "v1")).toBeUndefined();
  expect(await f.sdk.handleSdk({ ...f.root, scope: f.foreign }, ssh)).toEqual(denied);
  const foreignStarts = startsSinceControl();

  expect(await handle({ ...ssh, approved: true })).toEqual(invalid);
  expect(await handle({ ...ssh, chatId: f.foreign.chatId })).toEqual(invalid);
  expect(await handle({ ...ssh, args: { ...ssh.args, approved: true } })).toEqual(invalid);
  expect(
    await handle({
      op: "proposeSsh",
      target: stage.alias,
      command: "psql -c 'SELECT 1'",
      purpose: "Check the connection",
      details: "psql -c runs one query",
    }),
  ).toEqual(denied);
  const forgedStarts = startsSinceControl();

  const proposal = { op: "query", connectionId: "db:1", sql: "SELECT 1" };
  f.ports.run = (ctx) => f.sdk.handleSdk(ctx, proposal);
  expect(await handle(child())).toEqual(invalid);
  expect(
    await handle({
      op: "ssh",
      toolId: "sql-exec",
      revision: "1",
      args: { target: prod.alias, args: [] },
    }),
  ).toEqual(denied);
  const nestedDeniedStarts = startsSinceControl();

  const html = await handle({ op: "form", schema: { title: "<img>", fields: [] } });
  f.ports.run = (ctx) => f.sdk.handleSdk(ctx, child("root"));
  const cycle = await handle(child());
  expect([validCount, invalidStarts, foreignStarts, forgedStarts, nestedDeniedStarts]).toEqual([
    1, 0, 0, 0, 0,
  ]);
  expect([html, cycle]).toEqual([invalid, { ok: false, code: "DEPTH" }]);
  expect(f.formPrompts).toHaveLength(0);
  expect(f.actionPrompts).toHaveLength(0);
});

test("siblings released together share the last SDK call", async () => {
  const f = await sdkFixture({ maxCalls: 3 });
  const barrier = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  let waiting = 0;
  f.ports.run = async (ctx) => {
    if (++waiting === 2) ready.resolve();
    await barrier.promise;
    return f.sdk.handleSdk(ctx, ssh);
  };
  const left = f.sdk.handleSdk(f.root, child());
  const right = f.sdk.handleSdk(f.root, child("sibling"));
  await ready.promise;
  expect(f.sshStarts).not.toHaveBeenCalled();
  barrier.resolve();
  expect(await Promise.all([left, right])).toEqual([
    { ok: true, status: "ok", stdout: publicRow },
    { ok: false, code: "BUDGET" },
  ]);
  expect(f.sshStarts).toHaveBeenCalledTimes(1);
});

test("allows an effect at the depth limit and refuses the next utility", async () => {
  const f = await sdkFixture({ maxDepth: 1 });
  f.ports.run = async (ctx) => (ctx.toolId === "child" ? f.sdk.handleSdk(ctx, ssh) : undefined);
  expect(await f.sdk.handleSdk(f.root, child())).toMatchObject({ ok: true });
  f.ports.run = (ctx) => f.sdk.handleSdk(ctx, child("leaf"));
  expect(await f.sdk.handleSdk(f.root, child())).toEqual({ ok: false, code: "DEPTH" });
  expect(f.sshStarts).toHaveBeenCalledTimes(1);
});

test("SDK results expose only the permitted projection", async () => {
  const f = await sdkFixture();
  const handle = (message: unknown) => f.sdk.handleSdk(f.root, message);
  const publicId = f.results.save(
    f.scope,
    {
      columns: [{ id: 0, heading: "column" }],
      rows: [{ id: 0, cells: [{ value: publicRow, sources: ["public"] }] }],
    },
    "agent",
  );
  expect(await handle({ op: "read", resultId: publicId })).toMatchObject({
    result: { kind: "data", rows: [[publicRow]] },
  });
  const resultId = f.results.save(
    f.scope,
    {
      columns: [{ id: 0, heading: "column" }],
      rows: [
        { id: 0, cells: [{ value: privateRow, sources: ["private"] }] },
        { id: 1, cells: [{ value: secretRow, sources: ["secret"] }] },
      ],
    },
    "private",
  );
  const saved = await handle({ op: "save", resultId });
  const filtered = await handle({ op: "filter", resultId, pattern: "synthetic" });
  expect(saved).toMatchObject({ ok: true, resultId: expect.any(String) });
  expect(filtered).toMatchObject({ ok: true, resultId: expect.any(String) });
  if (!filtered.ok || !filtered.resultId) throw new Error("expected derived reference");
  const hidden = await handle({ op: "read", resultId: filtered.resultId });
  expect(hidden).toEqual({ ok: true, result: { kind: "status", mode: "private" } });
  expect(await handle({ op: "table", resultId })).toEqual({ ok: true });
  expect(f.showTable).toHaveBeenCalledWith(f.scope, resultId);

  f.ports.run = () => Promise.reject(new Error(privateRow + secretRow));
  const error = await handle(child());
  expect(error).toEqual({ ok: false, code: "FAILED" });
  const sink = JSON.stringify({
    saved,
    filtered,
    hidden,
    error,
    auditEntries: await f.audit.entries({}),
  });
  for (const marker of [privateRow, secretRow, privateOutput, secretOutput]) {
    expect(sink).not.toContain(marker);
  }
});

test("routes file reads and a typed pipeline without cross-capability shortcuts", async () => {
  const f = await sdkFixture();
  const handle = (message: unknown) => f.sdk.handleSdk(f.root, message);
  expect(await handle({ op: "readFile", target: prod.alias, path: source.path })).toMatchObject({
    ok: true,
  });
  expect(await handle({ op: "compare", from: source, to: source })).toEqual(invalid);
  expect(await handle({ op: "writeFile", diffId: "old-diff" })).toEqual(invalid);
  for (const toolId of ["nginx-compare", "nginx-logs"]) {
    expect(await handle({ op: "invoke", toolId, args: {} })).toEqual(denied);
    expect(await handle({ op: "commandRevision", toolId })).toEqual(denied);
  }
  const readStage = {
    toolId: "cat",
    revision: f.catalog.describe(f.scope, "cat")?.revision,
    args: [source.path],
  };
  const tailStage = {
    toolId: "tail",
    revision: f.catalog.describe(f.scope, "tail")?.revision,
    args: ["-n", "1"],
  };
  const pipeline = {
    op: "runPipeline",
    revision: "5",
    args: { target: prod.alias, args: [readStage, tailStage] },
  };
  expect(await handle({ op: "commandRevision", toolId: "_pipeline" })).toEqual({
    ok: true,
    revision: pipeline.revision,
  });
  expect(await handle(pipeline)).toMatchObject({ ok: true, stdout: publicRow });
  expect(
    await handle({
      ...pipeline,
      args: { target: prod.alias, args: [readStage, { ...tailStage, args: ["-n", "0"] }] },
    }),
  ).toEqual(invalid);
  f.declare("child", ["pipeline"]);
  f.ports.run = (ctx) => f.sdk.handleSdk(ctx, pipeline);
  expect(await handle(child())).toEqual(denied);
  expect(f.sshStarts).toHaveBeenCalledTimes(2);
});

test("sensitive SDK reads retain the plugin projection and require a live grant per call", async () => {
  const f = await sdkFixture({ grants: ["files"] });
  const read = () =>
    f.sdk.handleSdk(f.root, { op: "readFile", target: prod.alias, path: "/fixture/.ENV" });
  const result = read();
  const first = await vi.waitUntil(() => f.actionPrompts[0]);
  expect(first).toMatchObject({
    text: "exec cat -- '/fixture/.ENV'",
    reasons: { agent: false, toolId: "cat", matches: [".env"] },
  });
  expect(f.sshStarts).not.toHaveBeenCalled();
  f.actionApproval.decide(first.id, { kind: "allow" });
  expect(await result).toEqual({ ok: true, status: "ok", stdout: publicRow });
  const pending = read();
  const next = await vi.waitUntil(() => f.actionPrompts[1]);
  expect(next.id).not.toBe(first.id);
  f.replaceAccess([]);
  expect(await pending).toEqual(denied);
  expect(() => f.actionApproval.decide(next.id, { kind: "allow" })).toThrow();
  expect(f.sshStarts).toHaveBeenCalledOnce();
});

test("revocation at final preparation prevents handoff", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const f = await sdkFixture({
    finalPrepare: () => {
      entered.resolve();
      return release.promise;
    },
  });
  const handle = (message: unknown) => f.sdk.handleSdk(f.root, message);
  const sshPending = handle(ssh);
  await entered.promise;
  f.replaceAccess([]);
  release.resolve();
  expect(await sshPending).toEqual(denied);
  expect(f.sshStarts).not.toHaveBeenCalled();
});

test("an edited decision cannot switch the pinned SDK operation", async () => {
  const f = await sdkFixture({ grants: ["ssh-proposal"] });
  const pending = f.sdk.handleSdk(f.root, {
    op: "proposeSsh",
    target: prod.alias,
    command: "/usr/bin/true",
    purpose: "Check proposal isolation",
    details: "true returns a zero exit status.",
  });
  const prompt = await vi.waitUntil(() => f.actionPrompts[0]);
  f.actionApproval.decide(prompt.id, {
    kind: "edit",
    input: {
      toolId: ssh.toolId,
      revision: f.catalog.describe(f.scope, ssh.toolId)?.revision,
      args: ssh.args,
    },
  });
  expect(await pending).toEqual(denied);
  expect(f.actionPrompts).toHaveLength(1);
  expect(f.sshStarts).not.toHaveBeenCalled();
});

test("compiled completion cannot reuse a reply owned by another invocation", async () => {
  const f = await sdkFixture();
  const foreign = f.sdk.begin(
    f.foreign,
    { ...f.key, chatId: f.foreign.chatId, callId: "foreign" },
    "root",
    "v1",
  );
  expect(foreign).toBeDefined();
  if (!foreign) throw new Error("Foreign invocation was not issued");
  const owned = await f.sdk.handleSdk(foreign, ssh);
  f.ports.run = () => Promise.resolve(owned);
  expect(await f.sdk.handleSdk(f.root, child())).toEqual({ ok: false, code: "FAILED" });
  f.ports.run = (_ctx, _args, host) =>
    Promise.resolve({ ...host.complete({ ok: true, stdout: "42" }) });
  expect(await f.sdk.handleSdk(f.root, child())).toEqual({ ok: false, code: "FAILED" });
});

test("parallel duplicates for one recipient receive the output and later replay receives status", async () => {
  const f = await sdkFixture();
  const tool = f.catalog.describe(f.scope, "hostname")!;
  const call = {
    toolId: tool.id,
    revision: tool.revision,
    key: f.key,
    args: { target: prod.alias, args: [] },
  };
  const first = f.ports.invokeTool(f.scope, call);
  const duplicate = f.ports.invokeTool(f.scope, call);
  const replies = await Promise.all([first, duplicate]);
  expect(replies[0]).toMatchObject({ output: { stdout: { value: publicRow } } });
  expect(replies[1]).toEqual(replies[0]);
  expect(await f.ports.invokeTool(f.scope, call)).toEqual({ status: "ok" });
  expect(f.sshStarts).toHaveBeenCalledOnce();

  const sdkCall = { ...call, key: { ...call.key, callId: "sdk-recipient" } };
  const sdkRecipient = { pluginRecipient: { owner: {} } };
  const origin = f.ports.invokeTool(f.scope, sdkCall, sdkRecipient);
  const otherOwner = f.ports.invokeTool(f.scope, sdkCall, { pluginRecipient: { owner: {} } });
  const otherAudience = f.ports.invokeTool(f.scope, sdkCall);
  expect(await origin).toMatchObject({ output: { stdout: { value: publicRow } } });
  expect(await otherOwner).toEqual({ status: "ok" });
  expect(await otherAudience).toEqual({ status: "ok" });
  expect(f.sshStarts).toHaveBeenCalledTimes(2);
});
