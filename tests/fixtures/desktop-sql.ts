import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { classifiedSqlText } from "../../src/application/audit-fields";
import { createResults } from "../../src/application/results";
import { createConnections, type DbTarget } from "../../src/application/db/connections";
import { DbExecutionFailure } from "../../src/application/db/driver";
import { createSqlQueries } from "../../src/application/db/query";
import { handleToolCall } from "../../src/application/agent/tools";
import { createCatalog } from "../../src/application/plugins/catalog";
import type { Session } from "../../src/application/session";
import { parseManifest } from "../../src/contracts/plugin";
import { openAudit } from "../../src/host/audit/jsonl";
import { createDbLogin } from "../../src/host/db/credentials";
import { readPluginManifest } from "../../src/host/plugins/read";
import type { createWorkbenchApproval } from "../../src/main/approval";
import { createSqlSubmission } from "../../src/main/sql";
import { targets } from "./session";
import { columns, rows } from "./orders-locks";
import { createAgentSessions } from "../../src/application/agent/session";
import { createResultActions } from "../../src/main/results";
import type { operatorTurn } from "./operator-session";
import { gate } from "./gate";

export async function desktopSql(
  session: Session,
  directory: string,
  prompts: ReturnType<typeof createWorkbenchApproval>,
  developments: string[],
  now: () => number,
  operator: (
    scope: Parameters<typeof operatorTurn>[2],
    turnId: string,
    text: string,
  ) => ReturnType<typeof operatorTurn> | undefined,
) {
  const catalog = createCatalog(parseManifest);
  for (const id of ["postgres-locks", "sql-exec"]) {
    const result = catalog.register(await readPluginManifest(process.cwd(), id));
    if (result.code !== "OK") throw new Error(result.code);
  }
  const destinations = targets.map(({ id }): DbTarget => ({
    serverId: id,
    engine: "postgres",
    database: "shop-db",
    service: "postgres",
    port: 5432,
  }));
  const starts: { serverId: string; database: string; sql: string }[] = [];
  const replies = new Map<string, { chatId: string; text: string }>();
  const deliveries: { chatId: string; threadId: string; text: string }[] = [];
  let shareFixtures = false;
  let operatorSql = false;
  let resultTime = 0;
  let holdTurn: { gate: ReturnType<typeof gate>; dropReply: boolean } | undefined;
  const agent = createAgentSessions(
    session,
    (scope) => {
      const closed = Promise.withResolvers<void>();
      const threadId = `thread-${scope.chatId}`;
      return Promise.resolve({
        threadId,
        ephemeral: true,
        closed: closed.promise,
        close() {
          closed.resolve();
          return Promise.resolve();
        },
        onEvent() {
          return () => {};
        },
        interrupt() {
          return Promise.resolve();
        },
        async startTurn(text, authorized) {
          if (!authorized()) throw new Error("Fixture turn denied");
          const id = `turn-${deliveries.length + 1}`;
          deliveries.push({ chatId: scope.chatId, threadId, text });
          const held = holdTurn;
          await held?.gate.wait();
          if (held?.dropReply) throw new Error("Fixture lost the turn reply");
          return {
            id,
            status: "completed",
            messages: (await operator(scope, id, text)) ?? [
              { id: `${id}-user`, role: "user", text, complete: true },
            ],
          };
        },
      });
    },
    (chatId) =>
      session.snapshot().chats.some((chat) => chat.id === chatId && chat.serverIds.length > 0),
  );
  const connections = createConnections(session, (_scope, { database }) => {
    if (database === "offline")
      return Promise.reject(Object.assign(new Error("fixture"), { code: "TUNNEL" }));
    return Promise.resolve({
      endpoint: { host: "127.0.0.1", port: 5432 },
      closed: false,
      close: () => Promise.resolve(),
    });
  });
  const connectDb = createDbLogin({
    session,
    targets: [
      ...destinations,
      ...destinations.map((target) => ({ ...target, database: "offline" })),
    ],
    connections,
    drivers: {
      postgres: ({ target: { serverId, database } }, { username, password }) => ({
        execute(sql) {
          starts.push({ serverId, database, sql });
          if (operatorSql && sql === "SELECT 42")
            return Promise.resolve({
              columns: [{ id: 0, heading: "answer" }],
              rows: [{ id: 0, cells: [{ value: "42", sources: ["public"] }] }],
            });
          if (sql === "SELECT fixture_error")
            return Promise.reject(new DbExecutionFailure("error", "QUERY"));
          if (shareFixtures && sql.includes("pg_stat_activity")) {
            return Promise.resolve({
              columns: columns.map((heading, id) => ({ id, heading })),
              rows: rows.map((row, id) => ({
                id,
                cells: row.map((value) => ({ value, sources: ["public"] })),
              })),
            });
          }
          if (shareFixtures && sql === "SELECT 43") {
            return Promise.resolve({
              columns: ["answer", "label", "answer"].map((heading, id) => ({ id, heading })),
              rows: [
                {
                  id: 0,
                  cells: ["first", "middle", "last"].map((value) => ({
                    value,
                    sources: ["public"],
                  })),
                },
              ],
            });
          }
          return Promise.resolve({
            columns: [
              { id: 1, heading: "answer" },
              { id: 2, heading: "filtered" },
            ],
            rows: [
              {
                id: 1,
                cells: [
                  { value: "fixture row", sources: ["public"] },
                  { value: `${username}:${password}`, sources: ["public"] },
                ],
              },
            ],
          });
        },
      }),
    },
  });
  const sqlDirectory = join(directory, "sql-fixture");
  await mkdir(sqlDirectory, { mode: 0o700 });
  const audit = await openAudit(sqlDirectory, {
    sessionId: session.snapshot().sessionId,
    now,
    maxValueBytes: 4096,
    describe: ({ action }) => {
      const text = action.kind === "sql" ? classifiedSqlText(action.text) : undefined;
      return { chat: "fixture", target: action.targetIds[0] ?? "", ...(text && { text }) };
    },
  });
  const results = createResults(session, { now: () => resultTime });
  const actions = createResultActions(session, results, prompts, agent);
  let lastPreview: string | undefined;
  const queries = createSqlQueries({
    results,
    session,
    catalog,
    connections,
    audit,
    maxPending: 4,
    approval: prompts.approval,
    authorizeReplay: (scope, key) =>
      scope.sessionId === key.sessionId && scope.chatId === key.chatId,
    settled: (scope, key, reply) => prompts.settleSql(scope, key, reply, results.reference),
  });
  return {
    connectDb,
    entries: () => audit.entries({}),
    connections,
    agent,
    results: {
      ...actions,
      previewCells(...args: Parameters<typeof actions.previewCells>) {
        const preview = actions.previewCells(...args);
        lastPreview = preview?.id;
        return preview;
      },
    },
    submitSql: createSqlSubmission(session, connections, queries),
    controls: {
      lastPreview: () => lastPreview,
      async denyQueries(chatId: string, connectionId: string, count: number) {
        const scope = session.scope(chatId);
        for (let i = 0; i < count; i++) {
          await queries.submitSql(
            scope,
            {
              profileId: "fixture",
              sessionId: scope.sessionId,
              chatId,
              dialogId: chatId,
              turnId: "denials",
              callId: String(i),
            },
            { connectionId, sql: "SELECT 42", delivery: "private" },
            {
              onPublished() {
                const prompt = prompts
                  .snapshot(session.snapshot().chats)
                  .find(({ id }) => id === chatId)
                  ?.prompts?.find(({ kind }) => kind === "sql");
                if (!prompt) throw new Error("Missing rejection fixture prompt");
                prompts.replyPrompt(prompt.id, { kind: "deny" });
              },
            },
          );
        }
      },
      enableOperatorSql() {
        operatorSql = true;
      },
      enableShareFixtures() {
        shareFixtures = true;
      },
      expireResults() {
        resultTime += 15 * 60_000;
        session.invalidate();
      },
      holdNextTurn() {
        holdTurn = { gate: gate(), dropReply: false };
      },
      releaseTurn(dropReply = false) {
        if (holdTurn) {
          holdTurn.dropReply = dropReply;
          holdTurn.gate.release();
        }
        holdTurn = undefined;
      },
      fillResults(chatId: string) {
        const scope = session.scope(chatId);
        for (let index = 0; index < 64; index++) {
          results.save(scope, { columns: [], rows: [] }, "private");
        }
      },
      start(
        chatId: string,
        connectionId: string,
        callId: string,
        toolId: string,
        sql = "SELECT 42",
      ) {
        const scope = session.scope(chatId);
        const tool = catalog.describe(scope, toolId);
        if (!tool) throw new Error("Missing SQL tool");
        void handleToolCall(
          { ...catalog, invokeTool: queries.query },
          { scope, profileId: "fixture", threadId: chatId, turnId: callId },
          callId,
          {
            tool: "execute_tool",
            toolId,
            revision: tool.revision,
            args: toolId === "postgres-locks" ? { connectionId } : { connectionId, sql },
          },
          {
            current: () => session.current(scope),
            subscribe: (cancel) => scope.signal.subscribe(cancel),
          },
        )
          .then((result) => {
            if ("response" in result)
              replies.set(callId, { chatId, text: result.response.contentItems[0]?.text ?? "" });
          })
          .catch(() => replies.set(callId, { chatId, text: "Tool fixture failed" }));
      },
      async report() {
        return {
          starts,
          deliveries,
          developments,
          replies: Object.fromEntries(replies),
          entries: await audit.entries({}),
        };
      },
    },
  };
}
