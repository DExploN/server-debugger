import assert from "node:assert/strict";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { DbTarget } from "../../src/application/db/connections";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import { findLockPair } from "../environment/db/locks.mjs";

const source = new URL("../../src/", import.meta.url).href;
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(
      (context.parentURL === import.meta.url || context.parentURL?.startsWith(source)) &&
        /^\.\.?\//.test(specifier) &&
        !/\.[a-z]+$/i.test(specifier)
        ? `${specifier}.ts`
        : specifier,
      context,
    );
  },
});
const [
  { createApproval },
  { createConnections },
  { createSqlQueries },
  { createCatalog, postgresLocksId },
  { createToolInvoker },
  { createResults },
  { createSession },
  { parseManifest },
  { openAudit },
  { createDbLogin },
  { postgres },
  { readPluginManifest },
  { createTargetResolver },
  { createTunnelAdapter },
] = await Promise.all([
  import("../../src/application/approval"),
  import("../../src/application/db/connections"),
  import("../../src/application/db/query"),
  import("../../src/application/plugins/catalog"),
  import("../../src/application/plugins/invoke"),
  import("../../src/application/results"),
  import("../../src/application/session"),
  import("../../src/contracts/plugin"),
  import("../../src/host/audit/jsonl"),
  import("../../src/host/db/credentials"),
  import("../../src/host/db/postgres"),
  import("../../src/host/plugins/read"),
  import("../../src/host/ssh/target"),
  import("../../src/host/ssh/tunnel"),
]).finally(() => hook.deregister());

async function exists(path: string) {
  return access(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return false;
    },
  );
}

async function checkpoint(phase: string) {
  const prefix = process.env.SD_DB_LOCK_PREFIX;
  assert.ok(prefix);
  const marker = `${prefix}-${phase}`;
  await writeFile(`${marker}.ready`, "");
  const deadline = performance.now() + 12_000;
  do {
    const go = await exists(`${marker}.go`);
    if (await exists(`${prefix}.stop`)) throw new Error("PostgreSQL lock operator interrupted");
    if (go) return;
    await delay(40);
  } while (performance.now() < deadline);
  throw new Error("PostgreSQL lock checkpoint timed out");
}

await test(
  "postgres-locks proposes private diagnostics for the observed pair",
  { timeout: 35_000 },
  async (t) => {
    const waiter = Number(process.env.SD_DB_WAITER);
    const blocker = Number(process.env.SD_DB_BLOCKER);
    const password = process.env.SD_DB_PASSWORD;
    assert.ok([waiter, blocker].every((pid) => Number.isSafeInteger(pid) && pid > 0));
    assert.notEqual(waiter, blocker);
    assert.ok(password);

    const server = { id: "server-1", alias: "test-prod" };
    const target: DbTarget = {
      serverId: server.id,
      engine: "postgres",
      service: "postgres",
      port: 5432,
      database: "shop",
    };
    const session = createSession([server], "locks");
    const directory = await mkdtemp(join(tmpdir(), "sd-db-locks-"));
    t.after(async () => {
      try {
        await session.close();
      } finally {
        await rm(directory, { recursive: true });
      }
    });
    const chatId = session.openChat("PostgreSQL locks");
    session.setServers(chatId, [server.id]);
    const scope = session.scope(chatId);
    const resolveTarget = createTargetResolver({
      profile: { directory: "/home/node/.ssh", configFile: "config", targets: [server] },
      sshPath: "/usr/bin/ssh",
      session,
    });
    const connections = createConnections(
      session,
      createTunnelAdapter({
        session,
        resolveTarget,
        targets: [target],
      }),
    );
    const connectDb = createDbLogin({
      session,
      connections,
      targets: [target],
      drivers: { postgres },
    });
    const connectionId = await connectDb({
      chatId,
      serverId: server.id,
      engine: "postgres",
      database: "shop",
      username: "reader",
      password,
    });

    const sql = `SELECT pid, application_name, now() - query_start AS wait_time,
       pg_blocking_pids(pid) AS blocked_by
FROM pg_stat_activity
WHERE wait_event_type = 'Lock';`;
    const catalog = createCatalog(parseManifest);
    assert.equal(
      catalog.register(await readPluginManifest(process.cwd(), postgresLocksId)).code,
      "OK",
    );
    const tool = catalog.describe(scope, postgresLocksId);
    assert.ok(tool);
    let nextPrompt = Promise.withResolvers<ApprovalPrompt>();
    const approval = createApproval({
      current: (scope) => session.current(scope),
      binding: (plan) => ({ documentId: 1, routeRevision: plan.scope.generation }),
      evaluate: ({ action }) => (action.kind === "sql" ? "confirm" : "deny"),
      revise: () => undefined,
      publish: (prompt) => nextPrompt.resolve(prompt),
      maxPending: 4,
      timeoutMs: 10_000,
    });
    const audit = await openAudit(directory, {
      sessionId: scope.sessionId,
      now: Date.now,
      maxValueBytes: 4_096,
      describe: ({ action }) => ({
        chat: "PostgreSQL locks",
        target: server.id,
        ...(action.kind === "sql" &&
          action.text === sql && {
            text: { value: action.text, sources: ["public"] },
          }),
      }),
    });
    const results = createResults(session, { maxRows: 100, maxValueBytes: 4_096 });
    const operatorResults: string[] = [];
    const queries = createSqlQueries({
      session,
      catalog,
      connections,
      results,
      approval,
      audit,
      maxPending: 4,
      publishOperatorResult: (owner, resultId) => {
        assert.equal(owner, scope);
        operatorResults.push(resultId);
      },
      authorizeReplay: (scope, key) =>
        key.sessionId === scope.sessionId && key.chatId === scope.chatId,
    });
    const invokeTool = createToolInvoker(catalog, async () => assert.fail("Unexpected SSH tool"), {
      query: (scope, call, guard) => queries.query(scope, call, guard),
    });
    const invoke = (callId: string, args: unknown = { connectionId }) =>
      invokeTool(scope, {
        toolId: tool.id,
        revision: tool.revision,
        args,
        key: {
          sessionId: scope.sessionId,
          chatId,
          profileId: "fixture",
          dialogId: "locks",
          turnId: "1",
          callId,
        },
      });
    async function prompt() {
      const value = await Promise.race([
        nextPrompt.promise,
        delay(4_000, undefined, { ref: false }).then(() => assert.fail("Missing SQL proposal")),
      ]);
      nextPrompt = Promise.withResolvers<ApprovalPrompt>();
      assert.equal(JSON.stringify(value).includes(password!), false);
      assert.equal(value.chatId, chatId);
      assert.equal(value.text, sql);
      assert.equal(value.delivery, "private");
      assert.equal(value.action.kind, "sql");
      assert.deepEqual(value.action.targetIds, [server.id]);
      assert.equal(value.action.connectionId, connectionId);
      assert.deepEqual(value.action.destination, {
        engine: "postgres",
        database: "shop",
        service: "postgres",
        port: 5432,
      });
      return value;
    }

    assert.deepEqual(await invoke("override", { connectionId, sql: "SELECT 1" }), {
      status: "denied",
      code: "INVALID",
    });
    const denied = invoke("deny");
    const first = await prompt();
    await checkpoint("before");
    approval.decide(first.id, { kind: "deny" });
    assert.deepEqual(await denied, { status: "denied" });

    const approved = invoke("approve");
    const second = await prompt();
    await checkpoint("approve");
    approval.decide(second.id, { kind: "allow" });
    const reply = await approved;
    assert.equal(reply.status, "ok");
    assert.deepEqual(reply.result, { kind: "status", mode: "private" });
    assert.equal(operatorResults.length, 1);
    const [resultId] = operatorResults;
    assert.ok(resultId);
    const page = results.read(scope, resultId, { kind: "operator" });
    assert.ok(page.kind === "page");
    assert.deepEqual(
      page.columns.map(({ heading }) => heading),
      ["pid", "application_name", "wait_time", "blocked_by"],
    );
    const row = findLockPair(
      page.rows.map(({ cells }) => cells),
      { waiter, blocker },
    );
    assert.match(row.applicationName ?? "", /^sd-lock-.*-waiter$/);
    assert.match(row.waitTime ?? "", /^\d\d:\d\d:\d\d/);
    const entries = await audit.entries({});
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.text, sql);
    assert.ok(entries[0]?.type === "SQL");
    assert.equal(entries[0].mode, "private");
    assert.equal(JSON.stringify([reply, entries]).includes(password), false);
  },
);
