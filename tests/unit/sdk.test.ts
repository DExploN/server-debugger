import { expect, test, vi } from "vitest";
import {
  destination,
  privateOutput,
  publicRow,
  sdkFixture,
  secretOutput,
  source,
} from "../fixtures/sdk";
import { prod } from "../fixtures/session";
import { password, privateRow, secretRow, username } from "../fixtures/sql";

const ssh = { op: "ssh", toolId: "hostname", args: { target: prod.alias } };
const child = (toolId = "child") => ({ op: "invoke", toolId, args: {} });
const invalid = { ok: false, code: "INVALID" };
const denied = { ok: false, code: "DENIED" };

test("nested call cannot grant itself access", async () => {
  const f = await sdkFixture({
    grants: ["ssh", "files", "ssh-proposal", "results", "invoke", "form"],
  });
  const handle = (message: unknown) => f.sdk.handleSdk(f.root, message);

  const valid = await handle(ssh);
  expect(valid).toMatchObject({ ok: true, stdout: publicRow });
  const validCount = f.sshStarts.mock.calls.length;
  const startsSinceControl = () =>
    f.sshStarts.mock.calls.length - validCount + f.sqlStarts.mock.calls.length;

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
    await handle({ op: "proposeSsh", target: prod.alias, command: "psql -c 'SELECT 1'" }),
  ).toEqual(denied);
  const forgedStarts = startsSinceControl();

  const proposal = { op: "query", connectionId: f.connectionId, sql: "SELECT 1" };
  f.ports.run = (ctx) => f.sdk.handleSdk(ctx, proposal);
  expect(await handle(child())).toEqual(denied);
  expect(
    await handle({
      op: "ssh",
      toolId: "sql-exec",
      args: { connectionId: f.connectionId, sql: "SELECT 1" },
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
  expect(f.prompts).toHaveLength(0);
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

test("SQL uses the core approval and returns only the permitted projection", async () => {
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
  const foreignConnection = await f.connectDb({ ...f.login, chatId: f.foreign.chatId });
  expect(await handle({ op: "query", connectionId: foreignConnection, sql: "SELECT 1" })).toEqual(
    denied,
  );

  f.ports.run = (ctx) =>
    f.sdk.handleSdk(ctx, { op: "query", connectionId: f.connectionId, sql: "SELECT 1" });
  const pending = handle(child());
  const prompt = await f.prompt(0);
  expect(prompt.action).toMatchObject({ kind: "sql" });
  const beforeSqlDecision = f.sqlStarts.mock.calls.length;
  expect(f.formPrompts).toHaveLength(0);
  f.approval.decide(prompt.id, { kind: "allow" });
  expect(() => f.approval.decide(prompt.id, { kind: "allow" })).toThrow();
  const nested = await pending;
  expect([f.prompts.length, beforeSqlDecision, f.sqlStarts.mock.calls.length]).toEqual([1, 0, 1]);
  expect(nested).toMatchObject({ ok: true, result: { kind: "reference", rowCount: 1 } });
  if (!nested.ok || nested.result?.kind !== "reference") throw new Error("expected reference");
  const resultId = nested.result.resultId;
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
    nested,
    saved,
    filtered,
    hidden,
    error,
    auditEntries: await f.audit.entries({}),
  });
  for (const marker of [privateRow, secretRow, username, password, privateOutput, secretOutput]) {
    expect(sink).not.toContain(marker);
  }
});

test("compares through SFTP and copies only the operator-approved diff", async () => {
  const f = await sdkFixture();
  const handle = (message: unknown) => f.sdk.handleSdk(f.root, message);
  const comparison = handle({ op: "compare", from: source, to: destination });
  for (let index = 0; index < 2; index++) {
    const read = await vi.waitUntil(() => f.actionPrompts[index]);
    expect(f.transfers).toHaveBeenCalledTimes(index);
    f.actionApproval.decide(read.id, { kind: "allow" });
  }
  const compared = await comparison;
  expect(f.transfers.mock.calls).toEqual([["read"], ["read"]]);
  const diff = f.diffs[0];
  if (diff?.kind !== "different") throw new Error("expected operator diff");
  expect(compared).toMatchObject({ ok: true, comparison: { kind: "different", diffId: diff.id } });
  expect(await handle({ op: "writeFile", diffId: "foreign" })).toEqual(denied);
  const write = handle({ op: "writeFile", diffId: diff.id });
  const prompt = await vi.waitUntil(() => f.actionPrompts[2]);
  expect(f.transfers).toHaveBeenCalledTimes(2);
  f.actionApproval.decide(prompt.id, { kind: "allow" });
  expect(await write).toMatchObject({ ok: true, status: "ok" });
  expect(f.storage.get(destination.path)).toEqual(f.storage.get(source.path));
  expect(f.transfers).toHaveBeenLastCalledWith("replace");
});

test("routes file reads and a typed pipeline without cross-capability shortcuts", async () => {
  const f = await sdkFixture();
  const handle = (message: unknown) => f.sdk.handleSdk(f.root, message);
  expect(await handle({ op: "readFile", target: prod.alias, path: source.path })).toMatchObject({
    ok: true,
  });
  const readStage = {
    toolId: "cat",
    target: prod.alias,
    revision: f.catalog.describe(f.scope, "cat")?.revision,
    path: source.path,
  };
  const tailStage = {
    toolId: "tail",
    target: prod.alias,
    revision: f.catalog.describe(f.scope, "tail")?.revision,
    lines: 1,
  };
  const pipeline = { op: "runPipeline", args: { stages: [readStage, tailStage] } };
  expect(await handle(pipeline)).toMatchObject({ ok: true, stdout: publicRow });
  expect(
    await handle({ ...pipeline, args: { stages: [readStage, { ...tailStage, lines: 0 }] } }),
  ).toEqual(invalid);
  f.declare("child", ["pipeline"]);
  f.ports.run = (ctx) => f.sdk.handleSdk(ctx, pipeline);
  expect(await handle(child())).toEqual(denied);
  expect(f.sshStarts).toHaveBeenCalledTimes(2);
});

test("revocation at final preparation prevents handoff; SQL approval closes on SDK revocation", async () => {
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
  const sqlPending = handle({ op: "query", connectionId: f.connectionId, sql: "SELECT 1" });
  const prompt = await f.prompt(0);
  f.replaceAccess([]);
  release.resolve();
  expect(await Promise.all([sshPending, sqlPending])).toEqual([denied, denied]);
  expect(f.approval.pendingCount()).toBe(0);
  expect(() => f.approval.decide(prompt.id, { kind: "allow" })).toThrow();
  expect(f.sshStarts).not.toHaveBeenCalled();
  expect(f.sqlStarts).not.toHaveBeenCalled();
});

test("an edited decision cannot switch the pinned SDK operation", async () => {
  const f = await sdkFixture({ grants: ["ssh-proposal"] });
  const pending = f.sdk.handleSdk(f.root, {
    op: "proposeSsh",
    target: prod.alias,
    command: "/usr/bin/true",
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
