import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import manifest from "../../plugins/sql-exec/plugin.json";
import { createApproval } from "../../src/application/approval";
import { createConnections } from "../../src/application/db/connections";
import { createSqlQueries } from "../../src/application/db/query";
import { createCatalog } from "../../src/application/plugins/catalog";
import { createToolInvoker } from "../../src/application/plugins/invoke";
import { createResults } from "../../src/application/results";
import { createSession, type Scope } from "../../src/application/session";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import { parseManifest } from "../../src/contracts/plugin";
import { evaluate } from "../../src/domain/policy";
import { openAudit } from "../../src/host/audit/jsonl";
import { createDbLogin } from "../../src/host/db/credentials";
import type { DriverFactory } from "../../src/host/db/credentials";
import { prod, targets } from "./session";

export const destination = {
  serverId: prod.id,
  engine: "postgres",
  service: "postgres",
  port: 5432,
  database: "shop",
} as const;
export const username = "synthetic-db-user-20";
export const password = "synthetic-db-password-20";
export const privateRow = "synthetic-private-row-20";
export const secretRow = "synthetic-secret-row-20";

export async function sqlFixture(
  factory: DriverFactory,
  open?: () => Promise<void>,
  settled?: Parameters<typeof createSqlQueries>[0]["settled"],
) {
  const directory = await mkdtemp(join(tmpdir(), "server-debugger-sql-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const session = createSession(targets, "sql-session");
  onTestFinished(() => session.close());
  const a = session.openChat("A");
  const b = session.openChat("B");
  session.setServers(a, [prod.id]);
  session.setServers(b, [prod.id]);
  const owner = session.scope(a);
  const foreign = session.scope(b);

  const close = vi.fn(async () => {});
  const endpoint = { host: "127.0.0.1", port: 47999 } as const;
  const transports: { endpoint: typeof endpoint; closed: boolean; close: typeof close }[] = [];
  const openTunnel = vi.fn(async () => {
    await open?.();
    const transport = { endpoint, closed: false, close };
    transports.push(transport);
    return transport;
  });
  const connections = createConnections(session, openTunnel);
  const connectDb = createDbLogin({
    session,
    connections,
    targets: [destination],
    drivers: { postgres: factory },
  });
  const login = {
    chatId: a,
    serverId: prod.id,
    engine: "postgres",
    database: "shop",
    username,
    password,
  } as const;

  const catalog = createCatalog(parseManifest);
  if (catalog.register(manifest).code !== "OK") throw new Error("SQL manifest unavailable");
  const revision = catalog.describe(owner, manifest.id)?.revision ?? "";
  const prompts: ApprovalPrompt[] = [];
  const approval = createApproval({
    current: (scope) => session.current(scope),
    binding: (plan) => ({ documentId: 1, routeRevision: plan.scope.generation }),
    evaluate: (plan) =>
      evaluate(plan, {
        targetIds: new Set([prod.id]),
        grants: { serverIds: new Set([prod.id]), containerDecisions: new Map() },
        resourceAccess: () => "allow",
        isTemplateAllowed: () => true,
      }),
    revise: () => undefined,
    publish: (prompt) => {
      prompts.push(prompt);
    },
    maxPending: 8,
    timeoutMs: 2500,
  });
  const audit = await openAudit(directory, {
    sessionId: owner.sessionId,
    now: Date.now,
    maxValueBytes: 4096,
    describe: ({ action }) => ({
      chat: "A",
      target: action.targetIds[0] ?? "",
      ...(action.kind === "sql" &&
        (/^SELECT [0-9]+$/.test(action.text) || action.text.startsWith("SELECT 1 --")) && {
          text: { value: action.text, sources: ["public"] },
        }),
    }),
  });
  const results = createResults(session, { maxRows: 2 });
  const queries = createSqlQueries({
    session,
    audit,
    approval,
    results,
    catalog,
    connections,
    authorizeReplay: (scope, key) =>
      scope.sessionId === key.sessionId && scope.chatId === key.chatId && key.dialogId === "dialog",
    maxPending: 8,
    ...(settled && { settled }),
  });
  const invoke = createToolInvoker(
    catalog,
    async () => {
      throw new Error("Unexpected SSH dispatch");
    },
    { query: (...args) => queries.query(...args) },
  );
  function key(scope: Scope, callId: string) {
    return {
      profileId: "fixture",
      sessionId: scope.sessionId,
      chatId: scope.chatId,
      dialogId: "dialog",
      turnId: "turn",
      callId,
    };
  }
  function plugin(scope: Scope, callId: string, args: unknown) {
    return invoke(scope, { toolId: manifest.id, revision, key: key(scope, callId), args });
  }
  const prompt = (index: number) => vi.waitUntil(() => prompts[index]);
  return {
    session,
    owner,
    foreign,
    prompts,
    prompt,
    audit,
    results,
    connectDb,
    close,
    openTunnel,
    transports,
    endpoint,
    login,
    approval,
    connections,
    queries,
    catalog,
    plugin,
    key,
  };
}
