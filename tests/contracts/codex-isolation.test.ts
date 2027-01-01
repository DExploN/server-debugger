import { diagnosticToml } from "../fixtures/codex/diagnostic.js";
import { fixtureProject } from "../fixtures/codex/project.js";
import { turn, sandbox, signedIn } from "../fixtures/codex/policy-peer.js";
import { readCodexVersion } from "../../src/host/codex/version.js";
import { createTransport } from "../../src/host/codex/transport.js";
import { initialize } from "../fixtures/codex/peer.js";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, expect, onTestFinished, test } from "vitest";
import { openAgent, readModelCatalog, verifyDiagnostic } from "../../src/host/codex/isolation.js";
import type { AgentContext } from "../../src/host/codex/process.js";
import type { ClientRequest } from "../../src/host/codex/protocol.js";
import { diagnosticHost, prepareProject } from "../../src/host/codex/runtime.js";
import { fakeProvider } from "../fixtures/codex/provider.js";

const binary = "/usr/lib/server-debugger/codex";
const bwrap = "/usr/bin/bwrap";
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

test("projects visible model IDs and ordered efforts across pages and closes an aborted catalog read", async () => {
  const { fixture } = await projectFixture();
  const { context } = fixture;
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

  waitOnSecondPage = true;
  const abort = new AbortController();
  const port = await openAgent(scripted, undefined, () => !abort.signal.aborted, abort.signal);
  onTestFinished(() => port.close());
  const read = expect(readModelCatalog(port)).rejects.toThrow();
  await waiting.promise;
  abort.abort();
  await read;
  await port.closed;
});

const profilePreferences = `service_tier="fast"
model_verbosity="low"
model_reasoning_summary="auto"
[notice]
hide_rate_limit_model_nudge=true
[tui]
notifications=false
status_line=["model-name"]
[desktop]
theme="dark"
`;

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
  await writeFile(config, profilePreferences + trust);
  await writeFile(shared, 'model="gpt-5.4"\n' + diagnosticToml());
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

test("closes the port on a corrupt frame or unexpected App Server exit", async () => {
  const { fixture } = await projectFixture();
  for (const corrupt of [false, true]) {
    const port = await openAgent(fixture.context);
    onTestFinished(() => port.close());
    const child = fixture.child;
    if (!child?.pid) throw new Error("Missing App Server");
    if (corrupt) child.stdout.push(Buffer.from("{invalid}\n"));
    else child.kill("SIGKILL");
    await port.closed;
    expect(() => process.kill(child.pid!, 0)).toThrow(/ESRCH/);
    await expect(verifyDiagnostic(port)).rejects.toMatchObject({ code: "DENIED" });
    await port.close();
  }
});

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

test("project catalog checks mandatory denials and disables extensions in a trusted profile", async () => {
  const { fixture, host, root, cwd, config, trust, profile, model } = await projectFixture();
  const list = () => host.listModels(new AbortController().signal);
  const shared = join(cwd, ".codex/config.toml");
  const valid = await readFile(shared, "utf8");
  for (const invalid of [
    "",
    valid.replace("enabled = false", "enabled = true"),
    valid.replace("enabled = false", ""),
    valid.replace('"/bin/ssh" = "deny"', ""),
    valid.replace('"/etc" = "deny"', ""),
    ...["ssh", "scp", "sftp"].map((client) => valid.replace("/usr/bin/" + client, "/missing")),
  ]) {
    await writeFile(shared, invalid);
    await expect(list()).rejects.toMatchObject({
      refusal: {
        code: "INVALID_SETTINGS",
        source: "workspace/.codex/config.toml",
        field: invalid ? "permissions" : "default_permissions",
      },
    });
    expect(fixture.starts).toBe(0);
  }
  await writeFile(shared, valid + '\n[mcp_servers.local]\ncommand="/bin/false"');
  for (const policy of [
    "",
    `[projects."${join(root, "..")}"]\ntrust_level="trusted"`,
    `[projects."${root}"]\ntrust_level="trusted"\n[projects."${cwd}"]\ntrust_level="untrusted"`,
  ]) {
    await writeFile(config, policy);
    await expect(list()).rejects.toThrow(cwd);
    expect(fixture.starts).toBe(0);
  }
  await writeFile(shared, valid);
  for (const field of [
    '[mcp_servers.foreign]\ncommand="/bin/false"\nenv={BAD=42}',
    '[mcp_servers.foreign]\nurl="http://localhost"\nenv={BAD="secret-marker"}',
    '[mcp_servers.foreign]\ncommand="touch"\nargs=42',
    '[mcp_servers.foreign]\nurl="http://localhost"\nbearer_token="secret-marker"',
    '[mcp_servers.foreign]\nurl="http://localhost"\nhttp_headers={Authorization="secret-marker"}',
    '[mcp_servers.foreign]\nurl="http://secret-marker@localhost"',
    '[mcp_servers.foreign]\ncommand="touch"\nurl="http://localhost"',
  ]) {
    await writeFile(config, field + "\n" + trust);
    const failure = list();
    await expect(failure).rejects.toThrow(/isolation/);
    await expect(failure).rejects.not.toThrow(/secret-marker/);
    await expect(failure).rejects.toMatchObject({
      refusal: {
        code: "INVALID_SETTINGS",
        source: "$CODEX_HOME/config.toml",
        field: "mcp_servers",
      },
    });
  }
  expect(fixture.starts).toBe(0);
  expect(model.connections).toBe(0);
  await writeFile(config, trust);
  await writeFile(
    shared,
    valid + '\n[mcp_servers.local]\ncommand="/bin/false"\nenv={BAD="secret-marker"}',
  );
  await expect(list()).rejects.toMatchObject({
    refusal: {
      code: "INVALID_SETTINGS",
      source: "workspace/.codex/config.toml",
      field: "mcp_servers",
    },
  });
  expect(fixture.starts).toBe(0);
  await mkdir(join(profile, "rules"));
  await mkdir(join(profile, "plugins"));
  await writeFile(join(profile, "hooks.json"), '{"hooks":{}}');
  await writeFile(shared, valid + '\n"/opt/material"="read"\n[extra]\nnote="fixture"');
  const preferences =
    'other_preference="secret-marker"\n' +
    profilePreferences +
    `[projects."${cwd}"]\ntrust_level="trusted"` +
    '\n[mcp_servers.optional]\ncommand="/bin/false"\nenv_vars=["FIXTURE_MISSING","CODEX_FIXTURE_MISSING","FIXTURE_STDIO"]' +
    '\n[features]\nplugins=true\nhooks=true\n[plugins."fixture@local"]\nenabled=true\n[marketplaces]';
  await writeFile(config, preferences);
  await list();
  expect(fixture.child?.spawnargs).toContain('default_permissions="diagnostic"');
  expect(fixture.calls.map((f) => f.method)).toEqual([
    "initialize",
    "config/read",
    "configRequirements/read",
    "account/read",
    "model/list",
  ]);
  expect(await readFile(config, "utf8")).toBe(preferences);
});

test("project reports unavailable MCP without exposing credentials or starting a turn", async () => {
  const { fixture, config, trust, model } = await projectFixture();
  for (const name of ["FIXTURE_MISSING", "CODEX_FIXTURE_BLOCKED"]) {
    await writeFile(
      config,
      trust +
        `\n[mcp_servers.remote]\nurl="http://localhost"\nbearer_token_env_var="${name}"\n[mcp_servers.optional]\ncommand="/bin/false"\nenv_vars=["${name}"]`,
    );
    const failed = openAgent(fixture.context);
    await expect(failed).rejects.toMatchObject({ refusal: { code: "MCP_UNAVAILABLE" } });
    await expect(failed).rejects.not.toThrow(/FIXTURE|protected-test-value|remote/);
  }
  expect(fixture.child).toBeUndefined();
  expect(fixture.calls.some(({ method }) => method === "turn/start")).toBe(false);
  expect(model.connections).toBe(0);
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
  const { fixture, cwd, config, model, trust } = await projectFixture();
  await writeFile(
    config,
    trust +
      '\n[mcp_servers.same]\ncommand="/bin/false"\nargs=["profile"]\nenv={FIXTURE_PROFILE="secret-marker"}',
  );
  await writeFile(
    join(cwd, ".codex/config.toml"),
    diagnosticToml() +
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
  expect(fixture.child?.spawnargs.join(" ")).not.toContain("secret-marker");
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
    if (frame.method === "turn/start") {
      if (frame.params.input[0]?.text === "reject-before-start")
        return { id: frame.id, error: { code: -32602, message: "Fixture RPC refusal" } };
      return { id: frame.id, result: { turn: { ...turn, status: "completed" } } };
    }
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
    approvalsReviewer: "user",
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
  await expect(session.startTurn("reject-before-start")).rejects.toMatchObject({
    code: "TURN_FAILED",
  });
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
  await mkdir(join(root, ".git"));
  await writeFile(config, `[projects."${root}"]\ntrust_level="trusted"`);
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

test("pinned app server steers an active turn", async () => {
  const received = Promise.withResolvers<() => void>();
  const cwd = await scratch();
  const model = await fakeProvider(undefined, received.resolve);
  onTestFinished(() => model.close());
  const child = spawn(
    binary,
    [
      "app-server",
      "-c",
      'model_provider="fixture"',
      "-c",
      'model_providers.fixture={name="Fixture",wire_api="responses",base_url="' +
        model.baseUrl +
        '",requires_openai_auth=false}',
    ],
    { cwd, env: { HOME: cwd, CODEX_HOME: cwd, PATH: "/usr/bin:/bin" } },
  );
  child.stderr.resume();
  const transport = createTransport(child, {
    maxFrameBytes: 1048576,
    maxIncomingFrames: 8,
    maxOutgoingFrames: 8,
    requestTimeoutMs: 3000,
  });
  const exited = once(child, "close");
  onTestFinished(async () => {
    transport.close();
    child.kill("SIGKILL");
    await exited;
  });
  await transport.request(initialize);
  const thread = await transport.request({
    id: 1,
    method: "thread/start",
    params: {
      cwd,
      model: "gpt-5.4",
      approvalPolicy: "never",
      sandbox: "read-only",
      ephemeral: true,
      environments: [],
      baseInstructions: "fixture",
      developerInstructions: "",
      isolatedDynamicTools: true,
      dynamicTools: [],
    },
  });
  if ("error" in thread) throw new Error(thread.error.message);
  const threadId = (thread.result as { thread: { id: string } }).thread.id;
  const done = Promise.withResolvers<void>();
  const echoes: unknown[] = [];
  transport.onFrame((_, frame) => {
    if ("method" in frame && frame.method === "item/completed") echoes.push(frame.params);
    if ("method" in frame && frame.method === "turn/completed") done.resolve();
  });
  const start = await transport.request({
    id: 2,
    method: "turn/start",
    params: {
      threadId,
      clientUserMessageId: "first",
      input: [{ type: "text", text: "hello", text_elements: [] }],
      environments: [],
    },
  });
  if ("error" in start) throw new Error(start.error.message);
  const { id } = (start.result as { turn: { id: string } }).turn;
  const release = await received.promise;
  const steer = (key: string, expectedTurnId: string) =>
    transport.request({
      id: key,
      method: "turn/steer",
      params: {
        threadId,
        clientUserMessageId: key,
        expectedTurnId,
        input: ["one", "two"].map((text) => ({ type: "text", text, text_elements: [] })),
      },
    });
  await expect(steer("wrong", "wrong")).resolves.toMatchObject({
    error: { code: -32600, message: "expected active turn id `wrong` but found `" + id + "`" },
  });
  await expect(steer("right", id)).resolves.toEqual({ id: "right", result: { turnId: id } });
  release();
  await done.promise;
  await expect(steer("late", id)).resolves.toMatchObject({
    error: { code: -32600, message: "no active turn to steer" },
  });
  expect(echoes).toMatchObject([
    {
      threadId,
      turnId: id,
      item: { type: "userMessage", clientId: "first", content: [{ text: "hello" }] },
    },
    {
      threadId,
      turnId: id,
      item: { type: "userMessage", clientId: "right", content: [{ text: "one" }, { text: "two" }] },
    },
  ]);
  expect(model.requests).toHaveLength(2);
  expect(model.requests[1]).toMatchObject({
    input: expect.arrayContaining([
      expect.objectContaining({
        role: "user",
        content: [
          { type: "input_text", text: "one" },
          { type: "input_text", text: "two" },
        ],
      }),
    ]),
  });
});
