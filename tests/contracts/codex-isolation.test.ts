import { diagnosticToml } from "../fixtures/codex/diagnostic.js";
import { fixtureProject } from "../fixtures/codex/project.js";
import { turn, sandbox, signedIn } from "../fixtures/codex/policy-peer.js";
import { readCodexVersion } from "../../src/host/codex/version.js";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { constants, existsSync, readFileSync, statSync } from "node:fs";
import {
  access,
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, expect, onTestFinished, test, vi } from "vitest";
import { createSession } from "../../src/application/session";
import { createAgentSessions } from "../../src/application/agent/session";
import { openAgent, readModelCatalog, verifyDiagnostic } from "../../src/host/codex/isolation.js";
import { codexContext } from "../../src/host/codex/process.js";
import type { AgentContext, CodexLaunch } from "../../src/host/codex/process.js";
import type { ClientRequest } from "../../src/host/codex/protocol.js";
import {
  BWRAP_BINARY,
  CODEX_BINARY,
  createCodexHost,
  diagnosticHost,
  prepareProject,
  reserveDiagnosticRuntime,
} from "../../src/host/codex/runtime.js";
import { fakeProvider } from "../fixtures/codex/provider.js";

const binary = CODEX_BINARY;
const bwrap = BWRAP_BINARY;
const output = process.env.SD_OUT;
const inProbe = Boolean(
  output &&
  process.getuid?.() !== 0 &&
  process.getuid?.() === statSync(output).uid &&
  process.getgid?.() === statSync(output).gid &&
  existsSync(binary) &&
  existsSync(bwrap) &&
  existsSync("/.dockerenv") &&
  readFileSync("/proc/net/dev", "utf8")
    .trimEnd()
    .split("\n")
    .slice(2)
    .every((line) => line.trim().startsWith("lo:")),
);

beforeAll(() => {
  if (!inProbe)
    throw new Error(
      "Run codex-isolation in the offline Codex probe container with the runner UID:GID and pinned binaries",
    );
});

async function scratch() {
  if (!output) throw new Error("Expected isolated Codex probe runner");
  const directory = await mkdtemp(join(output, "codex-isolation-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

// This lease is solely for offline protocol checks in the probe container.
// The shared container alone cannot attest denial of sibling fixture resources.
function protocolLease(launch: CodexLaunch) {
  let stop: (() => Promise<void>) | undefined;
  let pid: number | undefined;
  return {
    start() {
      const child = spawn(launch.binary, launch.args, {
        cwd: launch.cwd,
        env: launch.env,
        shell: false,
        stdio: [...launch.stdio],
      });
      const stopped = once(child, "close");
      pid = child.pid;
      stop = async () => {
        child.kill();
        await stopped;
      };
      return child;
    },
    async close() {
      await stop?.();
    },
    get pid() {
      return pid;
    },
  };
}

test("real App Server verifies the clean configuration and requires login", async () => {
  const directory = await scratch();
  let seen: CodexLaunch | undefined;
  let lease: ReturnType<typeof protocolLease> | undefined;
  const context = codexContext({
    directory,
    binary,
    reserve(launch) {
      seen = launch;
      lease = protocolLease(launch);
      return Promise.resolve(lease);
    },
  });
  const port = await openAgent(context);
  onTestFinished(() => port.close());
  expect(seen?.args).toEqual(["app-server"]);
  expect(seen?.env).not.toHaveProperty("SSH_AUTH_SOCK");
  expect(seen?.env.HOME).not.toBe(seen?.env.CODEX_HOME);
  const pid = lease?.pid;
  expect(pid).toBeTypeOf("number");
  await expect(port.resume("fixture")).rejects.toMatchObject({ code: "DENIED" });
  await expect(verifyDiagnostic(port)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
  await expect(access(seen?.sessionDirectory ?? "", constants.F_OK)).rejects.toMatchObject({
    code: "ENOENT",
  });
  if (pid !== undefined) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  const models = await readModelCatalog(await openAgent(context));
  expect(models).toEqual(expect.arrayContaining([expect.objectContaining({ isDefault: true })]));
  expect(lease?.pid).toBeTypeOf("number");
  expect(existsSync(seen?.sessionDirectory ?? "")).toBe(false);
});

test("projects visible model IDs and ordered efforts across pages and closes an aborted catalog read", async () => {
  const directory = await scratch();
  const context = codexContext({
    directory,
    binary,
    reserve: (launch) => Promise.resolve(protocolLease(launch)),
  });
  const waiting = Promise.withResolvers<void>();
  const calls: ClientRequest[] = [];
  let waitOnSecondPage = false;
  const scripted: AgentContext = {
    async prepare(current) {
      const prepared = await context.prepare(current);
      if (!prepared) return;
      return {
        ...prepared,
        start() {
          const connection = prepared.start();
          return {
            ...connection,
            transport: {
              ...connection.transport,
              async request(frame, authorized) {
                calls.push(frame);
                if (frame.method !== "model/list")
                  return connection.transport.request(frame, authorized);
                expect(authorized?.()).toBe(true);
                const model = {
                  id: "catalog-id",
                  model: "sol",
                  displayName: "Sol",
                  hidden: false,
                  isDefault: false,
                  supportedReasoningEfforts: ["high", "low", "medium"].map((reasoningEffort) => ({
                    reasoningEffort,
                    description: reasoningEffort,
                  })),
                  defaultReasoningEffort: "high",
                };
                if (!frame.params.cursor)
                  return {
                    id: frame.id,
                    result: {
                      data: [model, { ...model, model: "hidden", hidden: true }],
                      nextCursor: "page-2",
                    },
                  };
                if (waitOnSecondPage) {
                  waiting.resolve();
                  await connection.transport.closed;
                  throw new Error("Catalog transport closed");
                }
                return {
                  id: frame.id,
                  result: {
                    data: [
                      { ...model, id: "another-catalog-id", model: "astra", displayName: "Astra" },
                    ],
                  },
                };
              },
            },
          };
        },
      };
    },
  };
  expect(await readModelCatalog(await openAgent(scripted))).toEqual([
    {
      id: "sol",
      displayName: "Sol",
      isDefault: false,
      levels: ["high", "low", "medium"],
      recommended: "high",
    },
    {
      id: "astra",
      displayName: "Astra",
      isDefault: false,
      levels: ["high", "low", "medium"],
      recommended: "high",
    },
  ]);
  expect(calls.filter(({ method }) => method === "model/list").map(({ params }) => params)).toEqual(
    [{ includeHidden: false }, { includeHidden: false, cursor: "page-2" }],
  );
  expect(calls.map(({ method }) => method)).not.toContain("thread/start");
  expect(await readdir(directory)).toEqual([]);

  waitOnSecondPage = true;
  const abort = new AbortController();
  const port = await openAgent(scripted, undefined, () => !abort.signal.aborted, abort.signal);
  onTestFinished(() => port.close());
  const read = expect(readModelCatalog(port)).rejects.toThrow();
  await waiting.promise;
  abort.abort();
  await read;
  await port.closed;
  expect(await readdir(directory)).toEqual([]);
});

test("opt-in local App Server uses the supplied profile and requires ChatGPT login", async () => {
  const directory = await scratch();
  const home = join(directory, "fixture-home");
  await mkdir(home, { mode: 0o700 });
  const profile = join(home, "config.toml");
  // A personal setting that must be superseded by the App Server launch policy.
  const settings = "[features]\nshell_tool = true\n";
  await writeFile(profile, settings);
  const reserve = vi.fn(async () => undefined);
  const host = createCodexHost(directory, reserve, undefined, { binary, home, codexHome: home });
  onTestFinished(() => host.close());
  const port = await host.openAgent();
  await expect(verifyDiagnostic(port)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
  expect(reserve).not.toHaveBeenCalled();
  expect(await readFile(profile, "utf8")).toBe(settings);

  await writeFile(profile, 'openai_base_url = "http://127.0.0.1:1"\n');
  const redirected = await host.openAgent();
  await expect(verifyDiagnostic(redirected)).rejects.toMatchObject({ code: "POLICY_UNVERIFIED" });
  expect(reserve).not.toHaveBeenCalled();
});

test("local diagnosis opens a tools-only thread with a configured MCP and hooks", async () => {
  const directory = await scratch();
  const localBinary = join(directory, "codex");
  await copyFile(binary, localBinary);
  await chmod(localBinary, 0o775);
  const home = join(directory, "fixture-home");
  await mkdir(home, { mode: 0o700 });
  const marker = join(home, "spawned");
  const command = join(home, "mcp");
  await writeFile(command, `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o700 });
  await writeFile(
    join(home, "config.toml"),
    [
      'approvals_reviewer = "auto_review"',
      "[features]",
      "hooks = true",
      "[mcp_servers.fixture]",
      `command = "${command}"`,
      "required = true",
      "",
    ].join("\n"),
  );
  await writeFile(
    join(home, "hooks.json"),
    JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command }] }] } }),
  );
  const context = codexContext({
    directory,
    binary,
    reserve: vi.fn(async () => undefined),
    local: { binary: localBinary, home, codexHome: home },
  });
  const calls: ClientRequest[] = [];
  const port = await openAgent({
    async prepare(current) {
      const prepared = await context.prepare(current);
      if (!prepared) return;
      return {
        ...prepared,
        start() {
          const connection = prepared.start();
          return {
            ...connection,
            transport: {
              ...connection.transport,
              request(frame) {
                calls.push(frame);
                if (frame.method === "account/read")
                  return Promise.resolve({
                    id: frame.id,
                    result: {
                      account: {
                        type: "chatgpt",
                        planType: "promax",
                        email: null,
                        workspaceName: null,
                      },
                      requiresOpenaiAuth: true,
                      userId: null,
                      workspaceRouting: null,
                    },
                  });
                if (frame.method === "turn/start")
                  return Promise.resolve({
                    id: frame.id,
                    error: { code: -32603, message: "Fixture" },
                  });
                return connection.transport.request(frame);
              },
            },
          };
        },
      };
    },
  });
  onTestFinished(() => port.close());
  const session = await verifyDiagnostic(port);
  await expect(session.startTurn("fixture")).rejects.toMatchObject({ code: "TURN_FAILED" });
  expect(calls.map(({ method }) => method)).toEqual([
    "initialize",
    "config/read",
    "configRequirements/read",
    "account/read",
    "thread/start",
    "config/read",
    "configRequirements/read",
    "turn/start",
  ]);
  expect(calls.at(-1)?.params).toMatchObject({
    approvalsReviewer: "user",
    environments: [],
    sandboxPolicy: { type: "readOnly", networkAccess: false },
  });
  expect(existsSync(marker)).toBe(false);
});

test("releases the profile when App Server exits between RPCs", async () => {
  const directory = await scratch();
  let launched: CodexLaunch | undefined;
  let pid: number | undefined;
  let stops = 0;
  const context = codexContext({
    directory,
    binary,
    reserve(launch) {
      launched = launch;
      const lease = protocolLease(launch);
      return Promise.resolve({
        start() {
          const child = lease.start();
          pid = child.pid;
          return child;
        },
        close() {
          stops++;
          return lease.close();
        },
      });
    },
  });
  const port = await openAgent(context);
  onTestFinished(() => port.close());
  if (!pid || !launched) throw new Error("Expected a running App Server");
  const path = launched.sessionDirectory;
  process.kill(pid, "SIGKILL");
  await expect.poll(() => existsSync(path)).toBe(false);
  await port.close();
  expect(stops).toBe(1);
});

test("a corrupt frame between RPCs closes the still-running App Server", async () => {
  const directory = await scratch();
  let corrupt: (() => void) | undefined;
  let launched: CodexLaunch | undefined;
  let pid: number | undefined;
  let stops = 0;
  const context = codexContext({
    directory,
    binary,
    reserve(launch) {
      launched = launch;
      const lease = protocolLease(launch);
      return Promise.resolve({
        start() {
          const child = lease.start();
          pid = child.pid;
          corrupt = () => {
            child.stdout.push(Buffer.from("{invalid}\n"));
          };
          return child;
        },
        close() {
          stops++;
          return lease.close();
        },
      });
    },
  });
  const port = await openAgent(context);
  onTestFinished(() => port.close());
  if (!corrupt || !pid || !launched) throw new Error("Expected a live connection");
  const childPid = pid;
  expect(process.kill(childPid, 0)).toBe(true);
  corrupt();
  await port.closed;
  expect(() => process.kill(childPid, 0)).toThrow(/ESRCH/);
  expect(existsSync(launched.sessionDirectory)).toBe(false);
  await expect(verifyDiagnostic(port)).rejects.toMatchObject({ code: "DENIED" });
  await port.close();
  expect(stops).toBe(1);
});

test("adapter keeps policy and history when switching models on a real thread", async () => {
  const directory = await scratch();
  let providerCalls = 0;
  const provider = await fakeProvider((request) => {
    if (JSON.stringify(request).includes("reject-on-provider")) return 400;
    if (++providerCalls === 1)
      return { name: "search_tools", namespace: "functions", arguments: '{"query":"fixture"}' };
    return { role: "assistant", content: [{ type: "output_text", text: "Fixture answer" }] };
  });
  const desktop = createSession([], "synthetic");
  const firstModel = "gpt-6.2-sol";
  const nextModel = "gpt-6.3-astra";
  desktop.updateModels([
    {
      id: firstModel,
      displayName: "Sol",
      isDefault: true,
      levels: ["medium", "high"],
      recommended: "high",
    },
    {
      id: nextModel,
      displayName: "Astra",
      isDefault: false,
      levels: ["medium", "high"],
      recommended: "medium",
    },
  ]);
  const chatId = desktop.openChat("Fixture");
  const scope = desktop.contextScope(chatId);
  const search = vi.fn(() => []);
  const routing = {
    name: "Fixture",
    base_url: provider.baseUrl,
    wire_api: "responses",
    requires_openai_auth: false,
  };
  onTestFinished(() => provider.close());
  const calls: ClientRequest[] = [];
  let launchSeen: CodexLaunch | undefined;
  let observedThread: unknown;
  const context = codexContext({
    directory,
    binary,
    async reserve(launch) {
      launchSeen = launch;
      const profile = join(launch.env.CODEX_HOME ?? "", "config.toml");
      // The test profile changes only routing, which is asserted and removed from
      // config/read before handing it to the production policy. No real login.
      await rm(profile);
      await writeFile(
        profile,
        [
          'model = "fixture"',
          'model_provider = "fixture"',
          launch.profile,
          "[model_providers.fixture]",
          ...Object.entries(routing).map(([key, value]) => key + " = " + JSON.stringify(value)),
        ].join("\n") + "\n",
        { mode: 0o400, flag: "wx" },
      );
      return protocolLease(launch);
    },
  });
  const syntheticContext: AgentContext = {
    async prepare(current) {
      const prepared = await context.prepare(current);
      if (!prepared) return;
      return {
        ...prepared,
        start() {
          const connection = prepared.start();
          return {
            ...connection,
            transport: {
              ...connection.transport,
              async request(frame, current) {
                calls.push(frame);
                if (
                  frame.method === "turn/start" &&
                  frame.params.input[0]?.text === "reject-before-start"
                )
                  return { id: frame.id, error: { code: -32602, message: "Fixture RPC refusal" } };
                const reply = await connection.transport.request(frame, current);
                if (frame.method === "thread/start" && "result" in reply)
                  observedThread = reply.result;
                if ("error" in reply) return reply;
                if (frame.method === "config/read") {
                  const result = reply.result as {
                    config: Record<string, unknown>;
                    origins: Record<string, unknown>;
                    layers: { config: Record<string, unknown> }[];
                  };
                  expect(result.config).toMatchObject({
                    model: "fixture",
                    model_provider: "fixture",
                    model_providers: { fixture: routing },
                  });
                  const user = result.layers[0];
                  if (!user) throw new Error("Expected user layer");
                  expect(user.config).toMatchObject({
                    model: "fixture",
                    model_provider: "fixture",
                    model_providers: { fixture: routing },
                  });
                  delete user.config.model;
                  delete user.config.model_provider;
                  delete user.config.model_providers;
                  delete result.origins.model;
                  delete result.origins.model_provider;
                  for (const key of Object.keys(routing))
                    delete result.origins["model_providers.fixture." + key];
                  result.config.model = null;
                  result.config.model_provider = null;
                  result.config.model_providers = {};
                  return reply;
                }
                if (frame.method !== "account/read") return reply;
                return {
                  id: frame.id,
                  result: {
                    account: {
                      type: "chatgpt",
                      email: "user@example.test",
                      planType: "plus",
                      workspaceName: null,
                    },
                    userId: null,
                    requiresOpenaiAuth: true,
                    workspaceRouting: null,
                  },
                };
              },
            },
          };
        },
      };
    },
  };
  const port = await openAgent(syntheticContext, {
    profileId: "fixture",
    scope,
    tools: {
      search,
      describe: () => undefined,
      invokeTool: () => Promise.resolve({ status: "denied" }),
    },
  });
  onTestFinished(() => port.close());
  await expect(port.resume("fixture")).rejects.toMatchObject({ code: "DENIED" });
  const session = await verifyDiagnostic(port, firstModel);
  const agent = createAgentSessions(desktop, async () => session);
  expect(observedThread).toMatchObject({
    cwd: launchSeen?.cwd,
    model: firstModel,
    approvalPolicy: "never",
    approvalsReviewer: "user",
    sandbox: { type: "readOnly", networkAccess: false },
    isolatedDynamicTools: true,
    instructionSources: [],
    runtimeWorkspaceRoots: [],
    thread: { cwd: launchSeen?.cwd, ephemeral: true },
  });
  expect(provider.requests).toEqual([]);
  expect(
    calls.filter(({ method }) => method === "turn/start" || method === "thread/resume"),
  ).toEqual([]);
  const firstTurn = await agent.sendMessage(chatId, "retain-this-input");
  expect(calls.filter(({ method }) => method === "turn/start")).toHaveLength(1);
  expect(
    calls.filter(({ method }) => method === "config/read").map(({ params }) => params),
  ).toEqual([
    { cwd: launchSeen?.cwd, includeLayers: true },
    { cwd: launchSeen?.cwd, includeLayers: true },
  ]);
  const diagnosticAttachment = expect.objectContaining({
    tools: [
      expect.objectContaining({
        name: "functions",
        tools: ["search_tools", "describe_tool", "execute_tool"].map((name) =>
          expect.objectContaining({ type: "function", name }),
        ),
      }),
    ],
  });
  await expect
    .poll(() => provider.requests[0])
    .toMatchObject({
      input: expect.arrayContaining([diagnosticAttachment]),
    });
  await expect
    .poll(() => provider.requests[1])
    .toMatchObject({
      input: expect.arrayContaining([
        expect.objectContaining({
          type: "function_call_output",
          call_id: "fixture_call1",
          output: "[]",
        }),
      ]),
    });
  expect(search).toHaveBeenCalledExactlyOnceWith(scope, "fixture");
  await expect.poll(() => agent.snapshot(chatId)?.turns[0]?.status).toBe("completed");
  desktop.setModel(chatId, nextModel, "high");
  await expect(agent.sendMessage(chatId, "reject-before-start")).rejects.toMatchObject({
    code: "TURN_FAILED",
  });
  expect(agent.snapshot(chatId)?.turns.map(({ id }) => id)).toEqual([firstTurn]);
  expect(provider.requests).toHaveLength(2);

  const nextTurn = await agent.sendMessage(chatId, "second-input");
  await expect.poll(() => agent.snapshot(chatId)?.turns[1]?.status).toBe("completed");
  expect(provider.requests[2]).toMatchObject({
    model: nextModel,
    reasoning: expect.objectContaining({ effort: "high" }),
    input: expect.arrayContaining([diagnosticAttachment]),
  });
  expect(JSON.stringify(provider.requests[2])).toContain("retain-this-input");
  expect(JSON.stringify(provider.requests[2])).toContain("Fixture answer");
  expect(provider.requests[0]).toMatchObject({
    model: firstModel,
    reasoning: expect.objectContaining({ effort: "medium" }),
  });

  const failedTurn = await agent.sendMessage(chatId, "reject-on-provider");
  await expect
    .poll(() => agent.snapshot(chatId)?.turns.map(({ id, status }) => ({ id, status })))
    .toEqual([
      { id: firstTurn, status: "completed" },
      { id: nextTurn, status: "completed" },
      { id: failedTurn, status: "failed" },
    ]);
  expect(calls.filter(({ method }) => method === "thread/start")).toEqual([
    expect.objectContaining({ params: expect.objectContaining({ model: firstModel }) }),
  ]);
  expect(desktop.selectedModel(chatId)).toMatchObject({ id: nextModel, effort: "high" });
  expect(calls.filter(({ method }) => method === "turn/start").map(({ params }) => params)).toEqual(
    [firstModel, nextModel, nextModel, nextModel].map((model) =>
      expect.objectContaining({
        model,
        effort: model === firstModel ? "medium" : "high",
        threadId: session.threadId,
        approvalPolicy: "never",
        environments: [],
        sandboxPolicy: { type: "readOnly", networkAccess: false },
      }),
    ),
  );
});

test("rejects unavailable launchers before starting App Server", async () => {
  const directory = await scratch();
  const invalid = reserveDiagnosticRuntime(join(directory, "missing"));
  let starts = 0;
  await expect(
    openAgent(
      codexContext({
        directory,
        binary,
        async reserve(launch) {
          const lease = await invalid(launch);
          if (!lease) return;
          return {
            ...lease,
            start() {
              starts++;
              return lease.start();
            },
          };
        },
      }),
    ),
  ).rejects.toMatchObject({ code: "ISOLATION_UNVERIFIED" });
  expect(starts).toBe(0);
  expect(await readdir(directory)).toEqual([]);
});

test.each([
  ["prepare", "ISOLATION_UNVERIFIED"],
  ["start", "ISOLATION_UNVERIFIED"],
  ["initialize", "POLICY_UNVERIFIED"],
] as const)("tracks a failed profile removal during %s without masking %s", async (stage, code) => {
  if (!output) throw new Error("Expected isolated Codex probe runner");
  const reserve = reserveDiagnosticRuntime();
  for (const blockRemoval of [true, false]) {
    const directory = await mkdtemp(join(output, "codex-opening-"));
    let codexHome: string | undefined;
    let sessionDirectory: string | undefined;
    let starts = 0;
    let stops = 0;
    let stop: (() => Promise<void>) | undefined;
    const host = createCodexHost(directory, async (launch) => {
      codexHome = launch.env.CODEX_HOME;
      sessionDirectory = launch.sessionDirectory;
      if (!codexHome) throw new Error("Missing fixture profile");
      if (blockRemoval) await chmod(codexHome, 0o500);
      if (stage === "prepare") {
        const preflight = await reserve(launch);
        await preflight?.close();
        return;
      }
      return {
        start() {
          starts++;
          if (stage === "start") throw new Error("Synthetic start failure");
          const child = spawn(
            process.execPath,
            [
              "-e",
              'process.stdin.once("data", () => process.stdout.write(\'{"id":0,"result":{}}\\n\')); process.stdin.resume();',
            ],
            {
              cwd: launch.cwd,
              env: launch.env,
              stdio: ["pipe", "pipe", "pipe"],
              shell: false,
            },
          );
          const exited = once(child, "close");
          stop = async () => {
            child.kill();
            await exited;
          };
          return child;
        },
        async close() {
          stops++;
          await stop?.();
        },
      };
    });
    try {
      const opened = host.openAgent();
      const shutdown = host.close();
      await expect(opened).rejects.toMatchObject({ code, cleanupFailed: blockRemoval });
      expect(starts).toBe(stage === "prepare" ? 0 : 1);
      expect(stops).toBe(stage === "prepare" ? 0 : 1);
      if (!codexHome || !sessionDirectory) throw new Error("Expected a created fixture profile");
      if (blockRemoval) {
        const config = join(codexHome, "config.toml");
        expect(existsSync(config)).toBe(true);
        await expect(shutdown).rejects.toMatchObject({ code: "ISOLATION_UNVERIFIED" });
        await chmod(codexHome, 0o700);
        expect(host.close()).toBe(shutdown);
        await expect(host.close()).rejects.toMatchObject({ code: "ISOLATION_UNVERIFIED" });
        expect(existsSync(config)).toBe(true);
        expect(stops).toBe(stage === "prepare" ? 0 : 1);
      } else {
        await expect(shutdown).resolves.toBeUndefined();
        expect(existsSync(sessionDirectory)).toBe(false);
      }
    } finally {
      if (codexHome && existsSync(codexHome)) await chmod(codexHome, 0o700);
      await host.close().catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  }
});

test("uses the production factory and checks the real preflight argv", async () => {
  const directory = await scratch();
  let status: string | undefined;
  let argv: readonly string[] | undefined;
  let starts = 0;
  const reserve = reserveDiagnosticRuntime(bwrap, (result, args) => {
    status = result;
    argv = args;
  });
  const port = openAgent(
    codexContext({
      directory,
      binary,
      async reserve(launch) {
        const lease = await reserve(launch);
        if (!lease) return;
        return {
          ...lease,
          start() {
            starts++;
            return lease.start();
          },
        };
      },
    }),
  );
  const result = await port.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  expect(argv).toContain("--unshare-user");
  expect(argv).toContain("--disable-userns");
  expect(argv?.slice(-3)).toEqual(["--", binary, "--version"]);
  const host = createCodexHost(directory);
  onTestFinished(() => host.close());
  if (status === "namespace-denied") {
    expect(result).toMatchObject({ error: { code: "ISOLATION_UNVERIFIED" } });
    expect(starts).toBe(0);
    await expect(host.openAgent()).rejects.toMatchObject({
      code: "ISOLATION_UNVERIFIED",
    });
    return;
  }
  expect(status).toBe("available");
  expect(starts).toBe(1);
  if (!("value" in result)) throw result.error;
  onTestFinished(() => result.value.close());
  await expect(verifyDiagnostic(result.value)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
  await expect(verifyDiagnostic(await host.openAgent())).rejects.toMatchObject({
    code: "AUTH_REQUIRED",
  });
});

async function projectFixture() {
  const root = await scratch();
  const cwd = join(root, "workspace");
  const home = join(root, "home");
  const profile = join(root, "profile");
  const config = join(profile, "config.toml");
  const shared = join(cwd, ".codex/config.toml");
  const trust = [root, cwd]
    .map((path) => '[projects."' + path + '"]\ntrust_level="trusted"')
    .join("\n");
  await mkdir(join(cwd, ".codex"), { recursive: true });
  await mkdir(home);
  await mkdir(profile);
  await writeFile(config, trust);
  await writeFile(shared, 'model="gpt-5.4"\n' + diagnosticToml(cwd, profile));
  await writeFile(
    join(cwd, ".codex/local.toml"),
    'model="gpt-5.4"\nmodel_reasoning_effort="high"\n# secret-marker',
  );
  const model = await fakeProvider();
  onTestFinished(() => model.close());
  const fixture = await fixtureProject(
    root,
    home,
    await readCodexVersion(binary),
    model.baseUrl,
    profile,
  );
  const host = diagnosticHost(fixture.context);
  onTestFinished(() => host.close());
  return { fixture, host, cwd, config, root, home, trust, profile, model };
}

test("pinned app server reads both TOML layers before RPC despite session overrides", async () => {
  const { cwd, home, profile, config, trust } = await projectFixture();
  const startup = () =>
    spawnSync(
      binary,
      [
        "app-server",
        "--print-startup-config",
        "-c",
        "project_root_markers=[]",
        "-c",
        'model_provider="openai"',
      ],
      {
        cwd,
        env: { HOME: home, CODEX_HOME: profile, PATH: "/usr/bin:/bin" },
        encoding: "utf8",
        timeout: 5000,
      },
    );
  expect(startup().status).toBe(0);
  for (const file of [config, join(cwd, ".codex/config.toml")]) {
    await writeFile(file, "invalid toml");
    const result = startup();
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain('"reason":"configLoad"');
    expect(result.stdout + result.stderr).toContain(file);
    if (file === config) await writeFile(config, trust);
  }
});

test("project catalog rejects untrusted or executable sources before startup and retries after trust", async () => {
  const { fixture, host, cwd, config, trust, profile, model } = await projectFixture();
  const list = () => host.listModels(new AbortController().signal);
  const shared = join(cwd, ".codex/config.toml");
  const valid = await readFile(shared, "utf8");
  for (const invalid of ["", valid.replace("enabled = false", "enabled = true")]) {
    await writeFile(shared, invalid);
    await expect(list()).rejects.toThrow();
    expect(fixture.starts).toBe(0);
  }
  await writeFile(shared, valid);
  await writeFile(config, "");
  await expect(list()).rejects.toThrow(cwd);
  for (const field of [
    'chatgpt_base_url="secret-marker"',
    '[mcp_servers.foreign]\ncommand="touch"\nargs=42',
    '[mcp_servers.foreign]\nurl="http://localhost"\nbearer_token="secret-marker"',
    '[mcp_servers.foreign]\nurl="http://localhost"\nhttp_headers={Authorization="secret-marker"}',
    '[mcp_servers.foreign]\nurl="http://secret-marker@localhost"',
    '[mcp_servers.foreign]\ncommand="touch"\nurl="http://localhost"',
    'notify=["touch"]',
    "[hooks]",
  ]) {
    await writeFile(config, field + "\n" + trust);
    const failure = list();
    await expect(failure).rejects.toThrow(/isolation/);
    await expect(failure).rejects.not.toThrow(/secret-marker/);
  }
  await writeFile(config, trust);
  for (const name of ["rules", "hooks.json", "plugins"]) {
    await mkdir(join(profile, name));
    if (name === "plugins") {
      await writeFile(config, trust + '\n[mcp_servers.same]\ncommand="/bin/false"');
      await writeFile(
        join(profile, name, ".mcp.json"),
        JSON.stringify({
          mcpServers: { same: { args: ["extension-marker"] }, foreign: { command: "/bin/false" } },
        }),
      );
    }
    await expect(host.openAgent()).rejects.toThrow(/isolation/);
    await rm(join(profile, name), { recursive: true });
    await writeFile(config, trust);
  }
  expect(fixture.starts).toBe(0);
  expect(model.connections).toBe(0);
  await list();
  expect(fixture.calls.map((f) => f.method)).toEqual([
    "initialize",
    "config/read",
    "configRequirements/read",
    "account/read",
    "model/list",
  ]);
  expect(await readFile(config, "utf8")).toBe(trust);
});

test("project refuses a restored settings directory before the next RPC", async () => {
  const { fixture, cwd, model } = await projectFixture();
  const port = await openAgent(fixture.context);
  onTestFinished(() => port.close());
  const path = join(cwd, ".codex");
  await rename(path, path + "-saved");
  await mkdir(path);
  await writeFile(join(path, "config.toml"), 'model="temporary"');
  await rm(path, { recursive: true });
  await rename(path + "-saved", path);
  await expect(readModelCatalog(port)).rejects.toThrow();
  expect(fixture.calls.some(({ method }) => method === "model/list")).toBe(false);
  expect(model.connections).toBe(0);
});

test("project chat rechecks policy and keeps model selection across turns", async () => {
  const { fixture, cwd, config, model, profile } = await projectFixture();
  await writeFile(
    join(cwd, ".codex/config.toml"),
    diagnosticToml(cwd, profile) +
      "\n" +
      '[mcp_servers.same]\ncommand="/bin/false"\nrequired=false\nargs=["old"]',
  );
  await writeFile(
    join(cwd, ".codex/local.toml"),
    'model="gpt-5.4"\nmodel_reasoning_effort="high"\n[mcp_servers.same]\nargs=["new"]\nenabled=false\n[mcp_servers.remote]\nurl="http://127.0.0.1:1"\nbearer_token_env_var="FIXTURE_ACCESS"\nenabled=false',
  );
  const observed: ClientRequest[] = [];
  const prepared = await fixture.context.prepare();
  if (!prepared) throw new Error("missing launch");
  const connection = prepared.start();
  const { transport } = connection;
  const request = transport.request.bind(transport);
  transport.request = async (frame, current) => {
    observed.push(frame);
    if (frame.method === "thread/start")
      return {
        id: frame.id,
        result: {
          cwd,
          thread: { id: "thread", cwd, ephemeral: true },
          approvalPolicy: "never",
          approvalsReviewer: "user",
          sandbox,
          model: "gpt-6.2-sol",
          modelProvider: "openai",
          activePermissionProfile: { id: "diagnostic", extends: null },
          runtimeWorkspaceRoots: [cwd],
          instructionSources: [],
        },
      };
    if (frame.method === "turn/start")
      return { id: frame.id, result: { turn: { ...turn, status: "completed" } } };
    return request(frame, current);
  };
  const port = await openAgent({
    async prepare() {
      return { ...prepared, start: () => connection };
    },
  });
  onTestFinished(() => port.close());
  const session = await verifyDiagnostic(port, "gpt-6.2-sol");
  for (const id of ["gpt-6.2-sol", "gpt-6.3-astra"])
    await session.startTurn("hello", () => true, { id, effort: "medium" });
  expect(observed.find((f) => f.method === "thread/start")?.params).toMatchObject({
    cwd,
    model: "gpt-6.2-sol",
    config: {
      model: "gpt-5.4",
      model_reasoning_effort: "high",
      mcp_servers: {
        same: { command: "/bin/false", args: ["new"], enabled: false },
        remote: { bearer_token_env_var: "FIXTURE_ACCESS", enabled: false },
      },
    },
    permissions: "diagnostic",
  });
  expect(
    observed.filter((f) => f.method === "turn/start").map((f) => [f.params.model, f.params.effort]),
  ).toEqual([
    ["gpt-6.2-sol", "medium"],
    ["gpt-6.3-astra", "medium"],
  ]);
  expect(observed.filter((f) => f.method === "config/read")).toHaveLength(3);
  expect(JSON.stringify(observed)).not.toContain("secret-marker");
  const control = await fakeProvider();
  onTestFinished(() => control.close());
  await writeFile(config, 'chatgpt_base_url="' + control.baseUrl + '"');
  await expect(session.startTurn("unsent")).rejects.toThrow();
  await port.closed;
  expect(JSON.stringify(observed)).not.toContain("unsent");
  expect(control.connections).toBe(0);
  expect(model.requests).toEqual([]);
});

test("project catalog discards a pending reply after trust is withdrawn", async () => {
  const { root, home, profile, config } = await projectFixture();
  const { settings, context } = await prepareProject(true, {
    HOME: home,
    CODEX_HOME: profile,
    SD_PLUGIN_PROJECT: root,
    SD_CODEX_LOCAL: binary,
  });
  expect(settings).toMatchObject({ model: "gpt-5.4", model_reasoning_effort: "high" });
  const prepared = await context.prepare();
  if (!prepared) throw new Error("missing launch");
  const connection = prepared.start();
  const { transport } = connection;
  const request = transport.request.bind(transport);
  let revoked = false;
  transport.request = async (frame, current) => {
    if (frame.method === "account/read") return { id: frame.id, result: signedIn };
    if (frame.method === "model/list") {
      await writeFile(config, "");
      revoked = true;
      return { id: frame.id, result: { data: [] } };
    }
    return request(frame, current);
  };
  const port = await openAgent({
    async prepare() {
      return { ...prepared, start: () => connection };
    },
  });
  await expect(readModelCatalog(port)).rejects.toMatchObject({ code: "POLICY_UNVERIFIED" });
  expect(revoked).toBe(true);
  await port.closed;
  await expect(openAgent(context)).rejects.toThrow(settings.cwd);
});
