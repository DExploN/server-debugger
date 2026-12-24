import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { classifiedSqlText } from "../../src/application/audit-fields";
import { createResults } from "../../src/application/results";
import { createConnections, type DbTarget } from "../../src/application/db/connections";
import { DbExecutionFailure } from "../../src/application/db/driver";
import { createSqlQueries } from "../../src/application/db/query";
import { handleToolCall } from "../../src/application/agent/tools";
import { createCatalog } from "../../src/application/plugins/catalog";
import { createDrafts } from "../../src/application/plugins/drafts";
import type { Session } from "../../src/application/session";
import { parseManifest } from "../../src/contracts/plugin";
import { openAudit } from "../../src/host/audit/jsonl";
import { createDbLogin } from "../../src/host/db/credentials";
import { readPluginManifest } from "../../src/host/plugins/read";
import type { createWorkbenchApproval } from "../../src/main/approval";
import { createSqlSubmission } from "../../src/main/sql";
import { targets } from "./session";

export async function desktopSql(
  session: Session,
  directory: string,
  prompts: ReturnType<typeof createWorkbenchApproval>,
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
  const developments: string[] = [];
  const replies = new Map<string, { chatId: string; text: string }>();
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
          if (sql === "SELECT fixture_error")
            return Promise.reject(new DbExecutionFailure("error", "QUERY"));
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
    now: Date.now,
    maxValueBytes: 4096,
    describe: ({ action }) => {
      const text = action.kind === "sql" ? classifiedSqlText(action.text) : undefined;
      return { chat: "fixture", target: action.targetIds[0] ?? "", ...(text && { text }) };
    },
  });
  const drafts = createDrafts({
    read: () => Promise.resolve(undefined),
    create(draft, _proposal, current) {
      if (!current()) throw new Error("Draft expired");
      developments.push(draft.description);
      return Promise.resolve(draft);
    },
  });
  const results = createResults(session);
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
    settled: prompts.settleSql,
    async onDevelop(resolution, current) {
      await drafts.openDraft({ id: "draft-sql", resolution, includeSource: true }, current);
    },
  });
  return {
    connectDb,
    connections,
    submitSql: createSqlSubmission(session, connections, queries),
    controls: {
      fillResults(chatId: string) {
        const scope = session.scope(chatId);
        for (let index = 0; index < 64; index++) {
          results.save(scope, { columns: [], rows: [] }, "private");
        }
      },
      start(chatId: string, connectionId: string, callId: string, toolId: string) {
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
            args:
              toolId === "postgres-locks" ? { connectionId } : { connectionId, sql: "SELECT 42" },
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
          developments,
          replies: Object.fromEntries(replies),
          entries: await audit.entries({}),
        };
      },
    },
  };
}
