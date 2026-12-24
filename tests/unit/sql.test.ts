import { expect, test, vi } from "vitest";
import { evaluate } from "../../src/domain/policy";
import type { Plan } from "../../src/domain/action";
import { gate } from "../fixtures/gate";
import { destination, sqlFixture } from "../fixtures/sql";

test("SQL settlement survives reply revocation and ignores conflicting reuse", async () => {
  const driver = gate();
  const settled = vi.fn();
  const f = await sqlFixture(
    () => ({
      async execute() {
        await driver.wait();
        return { columns: [], rows: [] };
      },
    }),
    undefined,
    settled,
  );
  const connectionId = await f.connectDb(f.login);
  const toolId = "sql-exec";
  const revision = f.catalog.describe(f.owner, toolId)!.revision;
  let live = true;
  const run = (sql: string) =>
    f.queries.query(
      f.owner,
      {
        toolId,
        revision,
        key: f.key(f.owner, "update"),
        args: { connectionId, sql },
      },
      { guard: { current: () => live, subscribe: () => () => {} } },
    );
  const answer = run("UPDATE inventory SET available = 1");
  const prompt = await f.prompt(0);
  expect(await run("UPDATE inventory SET available = 2")).toEqual({
    status: "denied",
    code: "ID_REUSED",
  });
  expect(settled).not.toHaveBeenCalled();
  f.approval.decide(prompt.id, { kind: "allow" });
  await driver.entered;
  live = false;
  driver.release();
  expect(await answer).toEqual({ status: "denied" });
  expect(settled).toHaveBeenCalledExactlyOnceWith(f.owner, expect.any(String), { status: "ok" });
  expect(await f.audit.entries({})).toMatchObject([{ status: "ok" }]);
});

test("no SQL before fresh decision", async () => {
  const execute = vi.fn(async () => ({ columns: [], rows: [] }));
  const f = await sqlFixture(() => ({ execute }));
  const connectionId = await f.connectDb(f.login);

  const forged = await f.plugin(f.owner, "forged", {
    connectionId,
    sql: "SELECT 42",
    approved: true,
  });
  expect([forged, f.prompts.length, execute.mock.calls.length]).toEqual([
    { status: "denied", code: "INVALID" },
    0,
    0,
  ]);

  const manual = f.queries.submitSql(f.owner, f.key(f.owner, "manual"), {
    connectionId,
    sql: "SELECT 42",
    delivery: "private",
  });
  const first = await f.prompt(0);
  expect(execute).not.toHaveBeenCalled();
  f.approval.decide(first.id, { kind: "deny" });
  expect(await manual).toEqual({ status: "denied" });
  expect(execute).not.toHaveBeenCalled();

  const args = { connectionId, sql: "SELECT 42" };
  const pending = f.plugin(f.owner, "plugin", args);
  const duplicate = f.plugin(f.owner, "plugin", args);
  const proposed = await f.prompt(1);
  expect(proposed).toMatchObject({
    text: "SELECT 42",
    targetIds: [destination.serverId],
    delivery: "private",
    action: {
      kind: "sql",
      destination: { engine: "postgres", service: "postgres", port: 5432, database: "shop" },
    },
  });
  f.approval.decide(proposed.id, {
    kind: "edit",
    input: { connectionId, sql: "SELECT 43", delivery: "save" },
  });
  const edited = await f.prompt(2);
  expect(() => f.approval.decide(proposed.id, { kind: "allow" })).toThrow();
  expect(execute).not.toHaveBeenCalled();
  expect(edited).toMatchObject({ text: "SELECT 43", delivery: "save" });
  f.approval.decide(edited.id, { kind: "allow" });
  expect(() => f.approval.decide(edited.id, { kind: "allow" })).toThrow();
  expect(await pending).toMatchObject({
    status: "ok",
    action: { edited: true },
    result: { kind: "reference", mode: "save" },
  });
  expect(await duplicate).toEqual(await pending);
  expect(execute).toHaveBeenCalledExactlyOnceWith(
    "SELECT 43",
    expect.objectContaining({ timeoutMs: 10_000 }),
  );

  const repeated = f.plugin(f.owner, "repeated", { connectionId, sql: "SELECT 43" });
  f.approval.decide((await f.prompt(3)).id, { kind: "deny" });
  expect(await repeated).toEqual({ status: "denied" });
  const develop = f.plugin(f.owner, "develop", { connectionId, sql: "SELECT 43" });
  f.approval.decide((await f.prompt(4)).id, { kind: "develop" });
  expect(await develop).toEqual({ status: "denied" });
  expect(execute).toHaveBeenCalledTimes(1);

  const foreign = await f.plugin(f.foreign, "foreign", args);
  const revoking = f.plugin(f.owner, "revoking", args);
  const revokedPrompt = await f.prompt(5);
  await f.session.closeChat(f.owner.chatId);
  expect(() => f.approval.decide(revokedPrompt.id, { kind: "allow" })).toThrow();
  expect(await revoking).toEqual({ status: "denied" });
  const expired = await f.plugin(f.owner, "expired", args);
  expect([foreign, expired]).toEqual([
    { status: "denied", code: "DENIED" },
    { status: "denied", code: "DENIED" },
  ]);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(await f.audit.entries({})).toMatchObject([
    { type: "SQL", dbms: "postgres", database: "shop", text: "SELECT 43", mode: "save" },
  ]);
});

test("known database clients do not run as SSH or pipeline commands", async () => {
  const f = await sqlFixture(() => ({ execute: async () => ({ columns: [], rows: [] }) }));
  const targetIds = [destination.serverId];
  const facts = {
    targetIds: new Set(targetIds),
    grants: { serverIds: new Set(targetIds), containerDecisions: new Map() },
    resourceAccess: () => "allow" as const,
    isTemplateAllowed: () => true,
  };
  const base = {
    scope: f.owner,
    callId: "call",
    utilityVersion: "1",
    effect: "write",
    delivery: "private",
  } as const;
  for (const text of [
    "psql",
    "echo x | /usr/bin/psql -c 'SELECT 42'",
    "/usr/bin/mysql<input.sql",
    "echo x | /usr/bin/clickhouse client",
  ]) {
    const plan: Plan = {
      ...base,
      action: { kind: "ssh", targetIds, resources: [], command: { kind: "text", text } },
    };
    expect(evaluate(plan, facts)).toBe("deny");
  }
  for (const text of ["/usr/bin/systemctl status mysql", "echo mysql", "echo 'test | mysql'"]) {
    const plan: Plan = {
      ...base,
      action: { kind: "ssh", targetIds, resources: [], command: { kind: "text", text } },
    };
    expect(evaluate(plan, facts)).toBe("warnOnce");
  }
  const resources = [
    { kind: "database", targetId: destination.serverId, connectionId: "db:1" },
  ] as const;
  const sql = {
    kind: "sql",
    targetIds,
    resources,
    connectionId: "db:1",
    text: "SELECT 42",
  } as const;
  expect(
    evaluate({ ...base, action: { kind: "chain", targetIds, resources, steps: [sql] } }, facts),
  ).toBe("deny");
});

test("the byte limit on direct delivery is independent of driver and storage limits", async () => {
  const columns = Array.from({ length: 12 }, (_, id) => ({ id, heading: "value" }));
  const cells = columns.map(() => ({ value: "あ".repeat(1500), sources: ["public"] as const }));
  const f = await sqlFixture(() => ({
    execute: async () => ({ columns, rows: [{ id: 0, cells }] }),
  }));
  const connectionId = await f.connectDb(f.login);
  const pending = f.plugin(f.owner, "limited", { connectionId, sql: "SELECT 100" });
  f.approval.decide((await f.prompt(0)).id, {
    kind: "edit",
    input: { connectionId, sql: "SELECT 100", delivery: "agent" },
  });
  f.approval.decide((await f.prompt(1)).id, { kind: "allow" });
  const reply = await pending;
  expect(reply).toMatchObject({
    status: "ok",
    result: { kind: "data", rows: [], truncated: true },
  });
  expect(await f.audit.entries({})).toMatchObject([{ type: "SQL", rowCount: 1 }]);
});

test("replays settled SQL through its owner even after the tunnel closes", async () => {
  const execute = vi.fn(async () => ({ columns: [], rows: [] }));
  const f = await sqlFixture(() => ({ execute }));
  const connectionId = await f.connectDb(f.login);
  const args = { connectionId, sql: "SELECT 42" };
  const pending = f.plugin(f.owner, "done", args);
  f.approval.decide((await f.prompt(0)).id, { kind: "allow" });
  expect(await pending).toMatchObject({ status: "ok" });
  const [transport] = f.transports;
  if (!transport) throw new Error("Missing test tunnel");
  transport.closed = true;

  expect(await f.plugin(f.owner, "done", args)).toEqual({ status: "ok" });
  expect(await f.plugin(f.owner, "done", { ...args, sql: "SELECT 43" })).toEqual({
    status: "denied",
    code: "ID_REUSED",
  });
  expect(await f.plugin(f.owner, "fresh", args)).toEqual({ status: "notSent", reason: "TUNNEL" });
  expect(await f.plugin(f.foreign, "done", args)).toEqual({ status: "denied", code: "DENIED" });
  f.session.setServers(f.owner.chatId, []);
  expect(await f.plugin(f.owner, "done", args)).toEqual({ status: "denied", code: "DENIED" });
  expect(await f.plugin(f.session.scope(f.owner.chatId), "done", args)).toEqual({
    status: "denied",
    code: "DENIED",
  });
  expect(execute).toHaveBeenCalledTimes(1);
  expect(f.prompts).toHaveLength(1);
});

test("a disconnected update stays unknown and blocks further writes to that database", async () => {
  const running = gate();
  const execute = vi.fn(async () => {
    await running.wait();
    throw Object.assign(new Error("synthetic connection loss"), { code: "TUNNEL" });
  });
  const f = await sqlFixture(() => ({ execute }));
  const connectionId = await f.connectDb(f.login);
  const sql = "UPDATE example SET counter = counter + 1";
  const pending = f.plugin(f.owner, "update", { connectionId, sql });
  f.approval.decide((await f.prompt(0)).id, { kind: "allow" });
  await running.entered;
  const alternate = await f.connectDb(f.login);
  const next = f.plugin(f.owner, "next", { connectionId: alternate, sql });
  f.approval.decide((await f.prompt(1)).id, { kind: "allow" });

  const [transport] = f.transports;
  if (!transport) throw new Error("Missing test tunnel");
  transport.closed = true;
  running.release();
  expect(await pending).toEqual({ status: "unknown", reason: "TUNNEL" });
  expect(await next).toEqual({ status: "denied" });
  expect(await f.plugin(f.owner, "update", { connectionId, sql })).toEqual({ status: "unknown" });
  expect(await f.audit.unresolved()).toHaveLength(1);
  expect(await f.audit.entries({})).toMatchObject([{ type: "SQL", status: "unknown" }]);
  expect(execute).toHaveBeenCalledTimes(1);
});

test("session shutdown waits for running SQL and the recorded outcome", async () => {
  const running = gate();
  const closingDriver = gate();
  const f = await sqlFixture(() => ({
    async execute() {
      await running.wait();
      return { columns: [], rows: [] };
    },
    async close() {
      await closingDriver.wait();
    },
  }));
  const connectionId = await f.connectDb(f.login);
  const pending = f.plugin(f.owner, "shutdown", { connectionId, sql: "SELECT 42" });
  f.approval.decide((await f.prompt(0)).id, { kind: "allow" });
  await running.entered;
  const settled = vi.fn();
  const closing = f.session.close().then(settled);
  await closingDriver.entered;
  closingDriver.release();
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(settled).not.toHaveBeenCalled();
  } finally {
    running.release();
  }
  await closing;
  await pending;
  expect(await f.audit.entries({})).toMatchObject([{ type: "SQL", status: "ok" }]);
});

test("reports a full result store while preserving the SQL outcome", async () => {
  const table = { columns: [], rows: [] };
  const f = await sqlFixture(() => ({ execute: async () => table }));
  for (let index = 0; index < 64; index++) f.results.save(f.owner, table, "save");
  const connectionId = await f.connectDb(f.login);
  const args = { connectionId, sql: "SELECT 42" };
  const pending = f.plugin(f.owner, "full", args);
  f.approval.decide((await f.prompt(0)).id, { kind: "allow" });
  expect(await pending).toEqual({ status: "ok", code: "RESULT_LIMIT" });
  expect(await f.plugin(f.owner, "full", args)).toEqual({ status: "ok" });
  expect(await f.audit.entries({})).toMatchObject([{ type: "SQL", status: "ok" }]);
});

test("a tunnel closed after the prompt prevents dispatch", async () => {
  const execute = vi.fn(async () => ({ columns: [], rows: [] }));
  const f = await sqlFixture(() => ({ execute }));
  const connectionId = await f.connectDb(f.login);
  const pending = f.plugin(f.owner, "before-send", { connectionId, sql: "SELECT 42" });
  const prompt = await f.prompt(0);
  const [transport] = f.transports;
  if (!transport) throw new Error("Missing test tunnel");
  transport.closed = true;
  f.approval.decide(prompt.id, { kind: "allow" });
  expect(await pending).toEqual({ status: "notSent", reason: "TUNNEL" });
  expect(execute).not.toHaveBeenCalled();
  expect(await f.audit.entries({})).toEqual([]);
  expect(await f.audit.unresolved()).toEqual([]);
});

test.each(["agent", "private", "save"] as const)(
  "SQL delivery %s uses the recipient selected by the trusted caller",
  async (delivery) => {
    const f = await sqlFixture(() => ({
      execute: async () => ({
        columns: [
          { id: 0, heading: "public" },
          { id: 1, heading: "private" },
        ],
        rows: [
          {
            id: 0,
            cells: [
              { value: "public-cell", sources: ["public"] },
              { value: "private-cell", sources: ["private"] },
            ],
          },
        ],
      }),
    }));
    const connectionId = await f.connectDb(f.login);
    const tool = f.catalog.describe(f.owner, "sql-exec")!;
    for (const [index, sdk] of [false, true].entries()) {
      const args = { connectionId, sql: "SELECT 42" };
      const call = {
        toolId: tool.id,
        revision: tool.revision,
        key: f.key(f.owner, String(index)),
        args,
      };
      const recipient = sdk ? { pluginRecipient: { owner: {} } } : undefined;
      const running = f.queries.query(f.owner, call, recipient);
      f.approval.decide((await f.prompt(index * 2)).id, {
        kind: "edit",
        input: { ...args, delivery },
      });
      f.approval.decide((await f.prompt(index * 2 + 1)).id, { kind: "allow" });
      const reply = await running;
      const result = reply.status === "ok" ? reply.result : undefined;
      if (sdk || delivery === "agent") {
        expect(result).toMatchObject({ kind: "data", rows: [["public-cell"]] });
      } else if (delivery === "private") {
        expect(result).toEqual({ kind: "status", mode: "private" });
      } else {
        expect(result).toMatchObject({ kind: "reference", mode: "save" });
        expect(result).not.toHaveProperty("rows");
      }
      expect(JSON.stringify(reply)).not.toContain("private-cell");
      expect(await f.queries.query(f.owner, call, recipient)).toEqual({ status: "ok" });
    }
  },
);

test.each(["remove", "update", "after-allow"] as const)(
  "direct SQL query cannot start after revision loss (%s)",
  async (change) => {
    const start = vi.fn(async () => ({ columns: [], rows: [] }));
    const f = await sqlFixture(() => ({ execute: start }));
    const connectionId = await f.connectDb(f.login);
    const tool = f.catalog.describe(f.owner, "sql-exec")!;
    const { revision, ...manifest } = tool;
    const barrier = gate();
    if (change === "after-allow") {
      const prepare = f.audit.prepare.bind(f.audit);
      vi.spyOn(f.audit, "prepare").mockImplementation(async (...args) => {
        const intent = await prepare(...args);
        await barrier.wait();
        return intent;
      });
    }
    const effect = f.queries.query(f.owner, {
      toolId: tool.id,
      revision,
      key: f.key(f.owner, change),
      args: { connectionId, sql: "SELECT 42" },
    });
    try {
      const prompt = await f.prompt(0);
      if (change === "after-allow") {
        f.approval.decide(prompt.id, { kind: "allow" });
        await barrier.entered;
      }
      if (change === "update") {
        await f.catalog.refresh(
          tool.id,
          () => Promise.resolve({ raw: { ...manifest, description: "Updated SQL tool" } }),
          () => Promise.resolve(true),
        );
      } else f.catalog.remove(tool.id);
      expect(f.approval.pendingCount()).toBe(0);
      expect(() => f.approval.decide(prompt.id, { kind: "allow" })).toThrow();
      barrier.release();
      expect(await effect).toEqual({ status: "denied" });
      expect(start).not.toHaveBeenCalled();
    } finally {
      barrier.release();
    }
  },
);
