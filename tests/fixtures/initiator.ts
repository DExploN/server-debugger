import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { access, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createAgentSessions } from "../../src/application/agent/session";
import { handleToolCall } from "../../src/application/agent/tools";
import { createApproval } from "../../src/application/approval";
import { createArchiveLog } from "../../src/application/archive";
import { createConnections, type Tunnel } from "../../src/application/db/connections";
import { createSqlQueries } from "../../src/application/db/query";
import { createExecution } from "../../src/application/execute";
import { createCatalog, sshCommandId } from "../../src/application/plugins/catalog";
import { createFileTools, createToolInvoker } from "../../src/application/plugins/invoke";
import type { ActionReply } from "../../src/application/ports";
import { createResults } from "../../src/application/results";
import { createSession, type Scope } from "../../src/application/session";
import type { ResultId } from "../../src/contracts/results";
import { parseManifest, type ToolCall } from "../../src/contracts/plugin";
import type { Plan } from "../../src/domain/action";
import { evaluate, type Facts } from "../../src/domain/policy";
import { formatArchive, readArchive } from "../../src/host/audit/archive-format";
import { openAudit } from "../../src/host/audit/jsonl";
import { createDbLogin } from "../../src/host/db/credentials";
import { postgres } from "../../src/host/db/postgres";
import { readPluginManifest } from "../../src/host/plugins/read";
import { createSshCommands } from "../../src/host/ssh/hostname";
import { createSftp } from "../../src/host/ssh/sftp";
import { createTargetResolver } from "../../src/host/ssh/target";
import { createTunnelAdapter } from "../../src/host/ssh/tunnel";
import { createWorkbenchApproval } from "../../src/main/approval";
import { createResultActions } from "../../src/main/results";
import { createOperator } from "./operator";

const targets = [
  { id: "server-1", alias: "test-prod" },
  { id: "server-2", alias: "test-stage" },
] as const;
export const nginxLog = "/var/log/nginx/access.log";
export const nginxConfig = "/etc/nginx/nginx.conf";
export const logSearch = "/usr/bin/grep ' 502 ' /var/log/nginx/access.log";
export const probeFile = "/usr/bin/grep '^sd-' /home/tester/work/acceptance";
export const probeSql = "SELECT marker FROM acceptance_run";
export const stderrCommand =
  "IFS= read -r value < /home/tester/fixtures/session-stderr && printf '%s' \"$value\" >&2; exit 1";
const database = {
  serverId: "server-1",
  engine: "postgres",
  service: "postgres",
  port: 5432,
  database: "shop",
} as const;

export function key(scope: Scope, callId: string): ToolCall["key"] {
  return {
    profileId: "acceptance",
    sessionId: scope.sessionId,
    chatId: scope.chatId,
    dialogId: "fixture",
    turnId: "1",
    callId,
  };
}

export async function checkpoint(scenario: string, phase: string) {
  const path = `/output/db-${scenario}-${phase}`;
  await writeFile(`${path}.ready`, "", { flag: "wx" });
  const deadline = performance.now() + 12_000;
  while (performance.now() < deadline) {
    if (
      await access(`${path}.go`).then(
        () => true,
        () => false,
      )
    )
      return;
    await delay(40);
  }
  assert.fail("Controller checkpoint timed out");
}

export async function initiate(
  directory: string,
  sessionId: string,
  options: Pick<Parameters<typeof openAudit>[1], "writeLine"> & { previous?: Scope } = {},
) {
  const session = createSession(targets, sessionId);
  const profile = { directory: "/home/node/.ssh", configFile: "config", targets };
  const facts = (scope: Scope): Facts => ({
    targetIds: new Set(targets.map(({ id }) => id)),
    grants: {
      serverIds: new Set(session.snapshot().chats.find(({ id }) => id === scope.chatId)?.serverIds),
      containerDecisions: new Map(),
    },
    resourceAccess: (resource) =>
      resource.kind === "database"
        ? connections.owns(scope, resource.connectionId)
          ? "allow"
          : "deny"
        : resource.kind === "file" &&
            (resource.path === nginxConfig ||
              (resource.path === nginxLog && resource.access === "read"))
          ? "allow"
          : "deny",
    isTemplateAllowed: () => false,
  });
  const operator = createOperator();
  const approval = createApproval({
    current: (scope) => session.current(scope),
    binding: ({ scope }) => ({ documentId: 1, routeRevision: scope.generation }),
    evaluate: (plan) => evaluate(plan, facts(plan.scope)),
    revise: () => undefined,
    publish: (prompt) => operator.publish(prompt),
    maxPending: 8,
    timeoutMs: 10_000,
  });
  const audit = await openAudit(directory, {
    sessionId,
    now: Date.now,
    maxValueBytes: 4096,
    describe: ({ scope, action }) => ({
      chat: session.snapshot().chats.find(({ id }) => id === scope.chatId)?.title ?? "",
      target: action.targetIds.at(-1) ?? "",
    }),
    ...(options.writeLine && { writeLine: options.writeLine }),
  });
  const archive = createArchiveLog(
    (filter) => audit.entries(filter),
    randomUUID,
    readArchive,
    formatArchive,
  );
  const catalog = createCatalog(parseManifest);
  for (const id of [sshCommandId, "sql-exec", "postgres-locks", "nginx-compare"]) {
    assert.equal(catalog.register(await readPluginManifest(process.cwd(), id)).code, "OK");
  }
  const sshPath = "/usr/bin/ssh";
  const starts = { ssh: 0, sftp: 0, tunnel: 0 };
  const sshRoutes: { alias: string | undefined; pinned: boolean }[] = [];
  const remoteStderr: Buffer[] = [];
  const ssh = createSshCommands({
    profile,
    sshPath,
    session,
    catalog,
    facts,
    spawn(path, args, options) {
      starts.ssh++;
      const alias = args.at(-2);
      const index = args.indexOf("-F");
      const config = index >= 0 ? args[index + 1] : undefined;
      const content =
        config && /^\/proc\/\d+\/fd\/\d+$/.test(config) ? readFileSync(config, "utf8") : "";
      const knownHosts = /^userknownhostsfile (\/proc\/\d+\/fd\/\d+)$/m.exec(content)?.[1];
      const target = targets.find((target) => target.alias === alias);
      const pinned = Boolean(
        target &&
        knownHosts &&
        content.includes(`Host ${alias}\nhostname ${target.id}\nhostkeyalias ${target.id}\n`) &&
        readFileSync(knownHosts).equals(readFileSync(`${profile.directory}/known_hosts`)),
      );
      sshRoutes.push({ alias, pinned });
      const child = spawn(path, args, options);
      if (args.at(-1) === stderrCommand) {
        child.stderr?.on("data", (chunk: Buffer) => {
          remoteStderr.push(chunk);
        });
      }
      return child;
    },
    classifyOutput: (plan, stream) =>
      stream === "stdout" &&
      plan.action.kind === "ssh" &&
      plan.action.command.kind === "text" &&
      [logSearch, probeFile].includes(plan.action.command.text)
        ? ["public"]
        : ["private"],
  });
  const results = createResults(session);
  const authorizeReplay: Parameters<typeof createExecution>[0]["authorizeReplay"] = (scope, k) =>
    (scope.sessionId === k.sessionId && scope.chatId === k.chatId) ||
    (options.previous?.sessionId === k.sessionId &&
      options.previous?.chatId === k.chatId &&
      session.current(scope));
  const operatorResults: ResultId[] = [];
  const execution = {
    session,
    audit,
    approval,
    authorizeReplay,
    results,
    maxPending: 8,
  };
  const execute = createExecution({ ...ssh, ...execution });
  const openSftp = (root: string) =>
    createSftp({
      profile,
      sshPath,
      session,
      controlledRoot: () => root,
      onSftpStart: () => {
        starts.sftp++;
      },
    });
  const files = createFileTools(
    catalog,
    execute,
    {
      session,
      audit,
      approval,
      authorizeReplay,
      facts,
      open: openSftp("/etc/nginx"),
      id: randomUUID,
      maxPending: 8,
    },
    () => {},
  );
  const tunnel = createTunnelAdapter({
    session,
    resolveTarget: createTargetResolver({ profile, sshPath, session }),
    targets: [database],
  });
  const tunnels = new WeakMap<Scope, Tunnel[]>();
  const connections = createConnections(session, async (scope, target) => {
    starts.tunnel++;
    const opened = await tunnel(scope, target);
    const owned = tunnels.get(scope) ?? [];
    owned.push(opened);
    tunnels.set(scope, owned);
    return opened;
  });
  const loginErrors: unknown[] = [];
  const login = createDbLogin({
    session,
    connections,
    targets: [database],
    drivers: {
      postgres(connection, credentials) {
        const driver = postgres(connection, credentials);
        return {
          ...driver,
          async execute(sql, limits) {
            try {
              return await driver.execute(sql, limits);
            } catch (error) {
              loginErrors.push(error);
              throw error;
            }
          },
        };
      },
    },
  });
  const queries = createSqlQueries({
    ...execution,
    catalog,
    connections,
    settled(_scope, _key, reply) {
      if (reply.status !== "denied" && reply.operatorResultId)
        operatorResults.push(reply.operatorResultId);
    },
  });
  const deliveries: { chatId: string; threadId: string; text: string }[] = [];
  const agentSessions = createAgentSessions(session, (scope) => {
    const closed = Promise.withResolvers<void>();
    const threadId = `thread-${scope.chatId}`;
    return Promise.resolve({
      threadId,
      ephemeral: true,
      closed: closed.promise,
      async close() {
        closed.resolve();
      },
      onEvent: () => () => {},
      async interrupt() {},
      async startTurn(text, authorized) {
        assert.ok(authorized());
        deliveries.push({ chatId: scope.chatId, threadId, text });
        return { id: `turn-${deliveries.length}`, status: "completed", messages: [] };
      },
    });
  });
  const resultActions = createResultActions(
    session,
    results,
    createWorkbenchApproval(session),
    agentSessions,
  );
  const invokeTool = createToolInvoker(catalog, execute, { query: queries.query });
  const protocol: unknown[] = [];

  function call(scope: Scope, toolId: string, callId: string, args: unknown, owner = scope) {
    const tool = catalog.describe(scope, toolId);
    assert.ok(tool, "Missing registered tool");
    return { key: key(owner, callId), toolId, revision: tool.revision, args };
  }

  async function invoke(scope: Scope, request: ToolCall, plugin = false) {
    const reply = await invokeTool(
      scope,
      request,
      plugin ? { pluginRecipient: { owner: {} } } : {},
    );
    protocol.push(reply);
    return reply;
  }

  async function agent(
    scope: Scope,
    toolId: string,
    callId: string,
    args: Record<string, unknown>,
  ) {
    const request = call(scope, toolId, callId, args);
    const { profileId, dialogId, turnId } = request.key;
    const response = await handleToolCall(
      { search: catalog.search, describe: catalog.describe, invokeTool },
      { scope, profileId, threadId: dialogId, turnId },
      callId,
      { tool: "execute_tool", toolId, revision: request.revision, args },
      {
        current: () => session.current(scope),
        subscribe: (cancel) => scope.signal.subscribe(cancel),
      },
    );
    protocol.push(response);
    assert.ok("response" in response, "Expected a tool response envelope");
    const body = response.response.contentItems[0]?.text;
    assert.ok(body, "Expected a serialized tool reply");
    return JSON.parse(body) as ActionReply;
  }

  async function download(scope: Scope, serverId: string, path: string) {
    const file = { kind: "file", targetId: serverId, path, access: "read" } as const;
    const open = openSftp(path === nginxLog ? "/var/log/nginx" : "/etc/nginx");
    let bytes: Uint8Array | undefined;
    const callId = randomUUID();
    // Compose a single audited SFTP read without starting a second comparison read.
    const execute = createExecution({
      ...execution,
      executor: { start: () => assert.fail("Missing SFTP route") },
      async prepareAction(_scope, _request, final) {
        const route = await open(scope, [{ serverId, path }]);
        const plan: Plan = {
          scope,
          callId,
          utilityVersion: "1",
          delivery: "private",
          effect: "read",
          routeFingerprint: route.fingerprint,
          action: { kind: "sftp", source: file, targetIds: [serverId], resources: [file] },
        };
        if (!final) {
          await route.release();
          return { plan, facts: facts(scope) };
        }
        return {
          plan,
          facts: facts(scope),
          local: {
            start: (approved) =>
              route.transfer(approved, {
                kind: "read",
                current: () => session.current(scope),
                receive: (data) => {
                  bytes = data;
                },
              }),
            release: () => route.release(),
          },
        };
      },
    });
    const reply = await execute(scope, {
      key: { ...key(scope, callId), actionId: "read" },
      utilityVersion: "1",
      input: file,
    });
    assert.equal(reply.status, "ok");
    assert.ok(bytes);
    return Buffer.from(bytes).toString();
  }

  return {
    session,
    approval,
    operator,
    audit,
    archive,
    files,
    connections,
    results,
    operatorResults,
    starts,
    sshRoutes,
    remoteStderr,
    loginErrors,
    deliveries,
    resultActions,
    protocol,
    download,
    call,
    invoke,
    agent,
    liveTunnels: (scope: Scope) =>
      (tunnels.get(scope) ?? []).filter(({ closed }) => !closed).length,
    chat(title: string, ...ids: string[]) {
      const id = session.openChat(title);
      session.setServers(id, ids);
      return session.scope(id);
    },
    ssh(scope: Scope, callId: string, command: string, target = "test-prod", owner = scope) {
      return invoke(scope, call(scope, sshCommandId, callId, { target, command }, owner));
    },
    login(scope: Scope, password: string) {
      const { serverId, engine } = database;
      return login({
        chatId: scope.chatId,
        serverId,
        engine,
        database: database.database,
        username: "reader",
        password,
      });
    },
  };
}

export function readSessionFixture() {
  const marker = process.env.SD_SESSION_MARKER;
  const password = process.env.SD_DB_PASSWORD;
  assert.ok(marker && /^sd-[a-f0-9-]{36}$/.test(marker));
  assert.ok(password);
  return { marker, password };
}

export async function journalFiles(directory: string) {
  return Promise.all(
    (await readdir(directory, { recursive: true }))
      .filter((path) => path.endsWith(".jsonl"))
      .map((path) => readFile(join(directory, path))),
  );
}
