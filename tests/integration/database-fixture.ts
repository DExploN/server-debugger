import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { DriverFactory } from "../../src/host/db/credentials";
import type { DbTarget, Tunnel } from "../../src/application/db/connections";
import { mysqlReaders } from "../environment/db/mysql-cases.mjs";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import { n, statements } from "../environment/db/cases.mjs";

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
  { createCatalog },
  { createToolInvoker },
  { createResults },
  { createSession },
  { parseManifest },
  { openAudit },
  { createDbLogin },
  { postgres },
  { clickhouse },
  { mysql },
  { readPluginManifest },
  { openSsh, prepareSshDiagnostics },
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
  import("../../src/host/db/clickhouse"),
  import("../../src/host/db/mysql"),
  import("../../src/host/plugins/read"),
  import("../../src/host/ssh/client"),
  import("../../src/host/ssh/target"),
  import("../../src/host/ssh/tunnel"),
]).finally(() => hook.deregister());

export type Engine = "postgres" | "mysql" | "mariadb" | "clickhouse";

const primaryServer = { id: "server-1", alias: "test-prod" };
const postgresTarget: DbTarget = {
  serverId: primaryServer.id,
  engine: "postgres",
  service: "postgres",
  port: 5432,
  database: "shop",
};
export const publicCases = new Set(["delivery", "exact", "read", "utf8Delivery"]);

export async function checkpoint(name: string, phase: string) {
  const prefix = `/output/db-${name}-${phase}`;
  await writeFile(`${prefix}.ready`, "");
  const deadline = Date.now() + 12_000;
  do {
    if (
      await access(`${prefix}.go`).then(
        () => true,
        () => false,
      )
    )
      return;
    await delay(40);
  } while (Date.now() < deadline);
  throw new Error("Database checkpoint did not finish");
}

export function reader(engine: Engine) {
  return engine === "mysql" || engine === "mariadb" ? mysqlReaders[engine] : "reader";
}

type FixtureOptions = {
  engine: Engine;
  second?: boolean;
  password?: string;
  publicResult?: boolean;
};

async function destination({ engine, second }: FixtureOptions) {
  const server = second ? { id: "server-2", alias: "test-stage" } : primaryServer;
  const target: DbTarget =
    engine === "postgres"
      ? postgresTarget
      : {
          serverId: server.id,
          engine,
          service: engine,
          port: engine === "clickhouse" ? 8123 : 3306,
          database: "shop",
          ...(engine === "mysql" && {
            mysqlServerPublicKey: await readFile("/output/mysql-public.pem", "utf8"),
          }),
        };
  return { server, target };
}

export async function fixtures(t: TestContext, name: string, options: readonly FixtureOptions[]) {
  const registered = await Promise.all(options.map(destination));
  const servers = registered.map(({ server }) => server);
  const targets = registered.map(({ target }) => target);
  const session = createSession(servers, "database");
  const directory = await mkdtemp(join(tmpdir(), "sd-db-"));
  const resolveTarget = createTargetResolver({
    profile: { directory: "/home/node/.ssh", configFile: "config", targets: servers },
    sshPath: "/usr/bin/ssh",
    session,
  });
  const openTunnel = createTunnelAdapter({ session, resolveTarget, targets });
  const chats = new Map<string, ReturnType<typeof openChat>>();
  const connections = createConnections(session, async (scope, target) => {
    const tunnel = await openTunnel(scope, target);
    chats.get(scope.chatId)?.tunnels.push(tunnel);
    return tunnel;
  });
  const factories = new Map<Engine, DriverFactory>();
  const connectDb = createDbLogin({
    session,
    connections,
    targets,
    drivers: Object.fromEntries(
      targets.map(({ engine }) => {
        const factory: DriverFactory = (connection, credentials) => {
          const driver = factories.get(engine);
          if (!driver) throw new Error("Missing database fixture");
          return driver(connection, credentials);
        };
        return [engine, factory];
      }),
    ),
  });
  const catalog = createCatalog(parseManifest);
  const manifest = await readPluginManifest(process.cwd(), "sql-exec");
  assert.equal(catalog.register(manifest).code, "OK");
  const approval = createApproval({
    current: (scope) => session.current(scope),
    binding: (plan) => ({ documentId: 1, routeRevision: plan.scope.generation }),
    evaluate: ({ action }) => (action.kind === "sql" ? "confirm" : "deny"),
    revise: () => undefined,
    publish(prompt) {
      chats.get(prompt.chatId)?.publish(prompt);
    },
    maxPending: 4,
    timeoutMs: 5_000,
  });
  const audit = await openAudit(directory, {
    sessionId: session.snapshot().sessionId,
    now: Date.now,
    maxValueBytes: 4096,
    describe: ({ action }) => ({
      chat: "Database scenario",
      target: action.targetIds[0] ?? "",
      ...(action.kind === "sql" &&
        action.text === statements.edited && {
          text: { value: action.text, sources: ["public"] },
        }),
    }),
  });
  const results = createResults(session, {
    maxRows: n,
    maxValueBytes: name === "utf8Delivery" ? 5 : 4096,
  });
  const queries = createSqlQueries({
    session,
    catalog,
    connections,
    results,
    approval,
    audit,
    maxPending: 4,
    authorizeReplay: (scope, key) =>
      key.sessionId === scope.sessionId && key.chatId === scope.chatId,
  });
  const invokeTool = createToolInvoker(
    catalog,
    async () => {
      throw new Error("Unexpected tool");
    },
    { query: (scope, call) => queries.query(scope, call) },
  );
  const passwords = options.map((entry) => entry.password ?? process.env.SD_DB_PASSWORD);
  function checked<T>(value: T, channel: "REPLY" | "APPROVAL" | "AUDIT"): T {
    const rendered = typeof value === "string" ? value : JSON.stringify(value);
    if (passwords.some((password) => password && rendered?.includes(password))) {
      const code = `DB_${channel}_DISCLOSURE`;
      throw Object.assign(new Error(code), { code });
    }
    return value;
  }
  t.after(async () => {
    try {
      await session.close();
      for (const { chatId, target } of chats.values()) {
        const journal = await readFile(
          join(directory, "logs", "database", chatId, target.serverId + ".jsonl"),
          "utf8",
        ).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return "";
        });
        checked(journal, "AUDIT");
      }
    } finally {
      await rm(directory, { recursive: true });
    }
  });

  function openChat(entry: FixtureOptions, target: DbTarget, password: string) {
    const { engine, publicResult } = entry;
    const chatId = session.openChat("Database scenario");
    session.setServers(chatId, [target.serverId]);
    const scope = session.scope(chatId);
    const tool = catalog.describe(scope, "sql-exec");
    assert.ok(tool);
    const tunnels: Tunnel[] = [];
    let nextPrompt = Promise.withResolvers<ApprovalPrompt>();
    let promptCount = 0;
    let executeStarts = 0;
    const readStats: { driverRows: number; lookaheadRows: number }[] = [];
    const rawDriver = { postgres, clickhouse, mysql, mariadb: mysql }[engine];
    const driver: DriverFactory = (connection, credentials) => {
      const instance = rawDriver(connection, credentials, (stats) => readStats.push(stats));
      return {
        close: () => instance.close?.() ?? Promise.resolve(),
        async execute(sql, limits) {
          executeStarts++;
          const result = await instance.execute(sql, {
            ...limits,
            maxRows: name === "delivery" || name === "utf8Delivery" ? n + 2 : n,
            maxBytes:
              ({ utf8: 13, utf8Exact: 14, json: 25 } as Record<string, number>)[name] ??
              limits.maxBytes,
            timeoutMs: name === "timeout" || name === "partialTimeout" ? 1500 : limits.timeoutMs,
          });
          // These synthetic cells are public. Standard delivery still runs afterwards.
          if (!publicResult && !publicCases.has(name)) return result;
          return {
            ...result,
            rows: result.rows.map((row) => ({
              ...row,
              cells: row.cells.map((cell) => ({ ...cell, sources: ["public"] as const })),
            })),
          };
        },
      };
    };
    const login = () =>
      connectDb({
        chatId,
        serverId: target.serverId,
        engine,
        database: target.database,
        username:
          name === "readonly"
            ? "strict_reader"
            : name === "missingUser"
              ? "user_inspector"
              : reader(engine),
        password: name === "auth" ? `wrong-${password}` : password,
      });
    function invoke(connectionId: string, sql: string, callId = "query") {
      return invokeTool(scope, {
        toolId: tool!.id,
        revision: tool!.revision,
        key: {
          sessionId: scope.sessionId,
          chatId,
          profileId: "fixture",
          dialogId: "db",
          turnId: "1",
          callId,
        },
        args: { connectionId, sql },
      }).then((reply) => checked(reply, "REPLY"));
    }
    async function prompt(sql: string) {
      const pending = nextPrompt;
      const prompt = await Promise.race([
        pending.promise,
        delay(4_000, undefined, { ref: false }).then(() => {
          throw new Error("Missing SQL prompt");
        }),
      ]);
      nextPrompt = Promise.withResolvers<ApprovalPrompt>();
      checked(prompt, "APPROVAL");
      assert.equal(prompt.chatId, chatId);
      assert.equal(prompt.text, sql);
      assert.equal(prompt.action.kind, "sql");
      assert.equal(prompt.action.destination?.engine, engine);
      return prompt;
    }
    async function hostname() {
      const pinned = await resolveTarget(scope, target.serverId);
      try {
        return await openSsh(
          pinned,
          "/usr/bin/hostname",
          await prepareSshDiagnostics(),
          undefined,
          scope.signal,
        );
      } finally {
        await pinned.release();
      }
    }
    return {
      target,
      session,
      chatId,
      scope,
      tunnels,
      readStats,
      login,
      invoke,
      prompt,
      approval,
      results,
      hostname,
      driver,
      rawDriver,
      publish(prompt: ApprovalPrompt) {
        promptCount++;
        nextPrompt.resolve(prompt);
      },
      entries: async () => checked(await audit.entries({ chatId }), "AUDIT"),
      executeStarts: () => executeStarts,
      promptCount: () => promptCount,
    };
  }

  return options.map((entry, index) => {
    const target = targets[index];
    const password = passwords[index];
    assert.ok(target && password, "Missing generated fixture login");
    const chat = openChat(entry, target, password);
    chats.set(chat.chatId, chat);
    factories.set(entry.engine, chat.driver);
    return chat;
  });
}

export async function fixture(t: TestContext, engine: Engine, name: string) {
  const [chat] = await fixtures(t, name, [{ engine }]);
  assert.ok(chat);
  return chat;
}
