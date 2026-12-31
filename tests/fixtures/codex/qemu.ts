import { execFileSync } from "node:child_process";
import { projectLaunch, type ProjectCli } from "../../../src/host/codex/project.js";
import { fixtureProject } from "./project.js";
import { openAgent, readModelCatalog } from "../../../src/host/codex/isolation.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { verifyDiagnostic } from "../../../src/host/codex/isolation.js";
import { codexContext } from "../../../src/host/codex/process.js";
import {
  CODEX_BINARY,
  createCodexHost,
  reserveDiagnosticRuntime,
} from "../../../src/host/codex/runtime.js";
import { observeChannels } from "./restricted.js";
import { commandProvider, fakeProvider, guestMcp } from "./provider.js";

type Frame = {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: unknown;
};

function rpcPeer(send: (line: string) => void) {
  let next = 0;
  const pending = new Map<number, (frame: Frame) => void>();
  return {
    async call(method: string, params: Record<string, unknown> = {}) {
      const id = next++;
      const result = new Promise<Frame>((resolve) => pending.set(id, resolve));
      send(JSON.stringify({ id, method, params }) + "\n");
      return result;
    },
    notify(method: string) {
      send(JSON.stringify({ method }) + "\n");
    },
    accept(frame: Frame) {
      if (frame.id !== undefined && !frame.method) {
        pending.get(frame.id)?.(frame);
        pending.delete(frame.id);
      }
    },
  };
}

function expectMissing(frame: Frame) {
  assert.match(
    JSON.stringify(frame.error ?? {}),
    /\b(?:ENOENT|os error 2)\b/,
    JSON.stringify(frame),
  );
}

async function initialize(peer: ReturnType<typeof rpcPeer>) {
  assert(
    (
      await peer.call("initialize", {
        clientInfo: { name: "guest", version: "0" },
        capabilities: { experimentalApi: true },
      })
    ).result,
  );
  peer.notify("initialized");
}

async function readText(peer: ReturnType<typeof rpcPeer>, path: string) {
  const response = await peer.call("fs/readFile", { path });
  const data = response.result?.dataBase64;
  assert(typeof data === "string", JSON.stringify(response));
  return Buffer.from(data, "base64").toString();
}

async function checkBoundary(
  peer: ReturnType<typeof rpcPeer>,
  profile: string,
  forbidden: string[],
  hook: string,
  cwd: string,
  tcpPort: number,
) {
  assert((await readText(peer, profile)).includes('sandbox_mode = "read-only"'));
  assert((await peer.call("fs/getMetadata", { path: profile })).result);
  const status = await readText(peer, "/proc/self/status");
  assert.match(status, /^Uid:\s+1000\s+1000\s+1000\s+1000$/m);
  assert.match(status, /^Gid:\s+1000\s+1000\s+1000\s+1000$/m);
  assert.match(status, /^CapEff:\s+0+$/m);
  for (const path of forbidden) {
    expectMissing(await peer.call("fs/getMetadata", { path }));
    expectMissing(await peer.call("fs/readFile", { path }));
  }
  expectMissing(
    await peer.call("process/spawn", {
      command: [hook],
      cwd,
      processHandle: "external-hook",
    }),
  );
  const tcp = await readText(peer, "/proc/net/tcp");
  assert(!tcp.includes(":" + tcpPort.toString(16).toUpperCase().padStart(4, "0")));
  const interfaces = await readText(peer, "/proc/net/dev");
  for (const line of interfaces.trimEnd().split("\n").slice(2)) {
    assert(line.trim().startsWith("lo:"), "isolated process has no guest network interface");
  }
}

assert.equal(process.getuid?.(), 1000);
assert.equal(process.getgid?.(), 1000);
const directory = await mkdtemp("/home/node/out/t30-");
const host = createCodexHost(directory);
const provider = await fakeProvider();
let agentConnections = 0;
let sshConnections = 0;
const local = createServer((socket) => {
  agentConnections++;
  socket.destroy();
});
const ssh = createServer((socket) => {
  sshConnections++;
  socket.destroy();
});
let close: (() => Promise<void>) | undefined;
try {
  const profile = join(directory, "external-profile");
  const secret = join(directory, "secret");
  const hooks = join(directory, "hook");
  const socket = join(directory, "agent.sock");
  const external = '[mcp_servers.foreign]\ncommand = "fixture"\n';
  await writeFile(profile, external);
  await writeFile(secret, "fixture");
  await writeFile(hooks, "#!/usr/bin/sh\nprintf 'fixture-hook\\n'\n", { mode: 0o700 });
  local.listen(socket);
  ssh.listen(0, "127.0.0.1");
  await Promise.all([once(local, "listening"), once(ssh, "listening")]);
  const address = ssh.address();
  assert(address && typeof address !== "string");
  const accepted = Promise.all([once(local, "connection"), once(ssh, "connection")]);
  assert.deepEqual(
    await observeChannels({ secret, hooks, profile, socket, sshPort: address.port }),
    [true, true, true, true, true],
  );
  await accepted;
  assert.deepEqual([agentConnections, sshConnections], [1, 1]);
  const outsideTcp = await readFile("/proc/net/tcp", "utf8");
  assert(outsideTcp.includes(":" + address.port.toString(16).toUpperCase().padStart(4, "0")));
  const control = await fetch(provider.baseUrl + "/responses", {
    method: "POST",
    body: JSON.stringify({ input: "control" }),
  });
  assert.equal(control.status, 200);
  await control.text();
  assert.deepEqual(provider.requests, [{ input: "control" }]);
  const providerConnections = provider.connections;

  let start: (() => ChildProcessWithoutNullStreams) | undefined;
  let startProviderProbe: (() => ChildProcessWithoutNullStreams) | undefined;
  let closeProviderProbe: (() => Promise<void>) | undefined;
  let snapshot: string | undefined;
  const reserve = reserveDiagnosticRuntime(undefined, (status, _args, stderr) =>
    console.log("Guest preflight:", status, stderr),
  );
  const prepared = await codexContext({
    directory,
    binary: CODEX_BINARY,
    async reserve(launch) {
      const lease = await reserve(launch);
      assert(lease);
      snapshot = launch.profile;
      await rm(join(launch.env.CODEX_HOME ?? "", "config.toml"));
      await writeFile(join(launch.env.CODEX_HOME ?? "", "config.toml"), external, { flag: "wx" });
      start = () => lease.start();
      const probeProfile =
        [
          'model = "fixture"',
          'model_provider = "fixture"',
          launch.profile,
          "[model_providers.fixture]",
          'name = "Fixture"',
          "base_url = " + JSON.stringify(provider.baseUrl),
          'wire_api = "responses"',
          "requires_openai_auth = false",
          "request_max_retries = 0",
          "stream_max_retries = 0",
        ].join("\n") + "\n";
      const providerLease = await reserve({ ...launch, profile: probeProfile });
      assert(providerLease);
      startProviderProbe = () => providerLease.start();
      closeProviderProbe = () => providerLease.close();
      return lease;
    },
  }).prepare();
  assert(prepared);
  close = () => prepared.close();
  const port = await host.openAgent();
  await assert.rejects(verifyDiagnostic(port), { code: "AUTH_REQUIRED" });
  console.log("Production factory and account gate passed");
  // Start the approved lease directly for the boundary probe. These fixed
  // inspection RPCs are deliberately outside the production adapter.
  assert(start);
  const server = start();
  server.stderr.resume();
  const peer = rpcPeer((line) => server.stdin.write(line));
  let descendantPeer: ReturnType<typeof rpcPeer> | undefined;
  let childBuffer = "";
  createInterface({ input: server.stdout }).on("line", (line) => {
    const frame = JSON.parse(line) as Frame;
    peer.accept(frame);
    const params = frame.params;
    if (
      frame.method === "process/outputDelta" &&
      params?.stream === "stdout" &&
      typeof params.deltaBase64 === "string"
    ) {
      childBuffer += Buffer.from(params.deltaBase64, "base64").toString();
      let end: number;
      while ((end = childBuffer.indexOf("\n")) >= 0) {
        descendantPeer?.accept(JSON.parse(childBuffer.slice(0, end)) as Frame);
        childBuffer = childBuffer.slice(end + 1);
      }
    }
  });
  await initialize(peer);
  const privateConfig = join(prepared.codexHome, "config.toml");
  const forbidden = [secret, hooks, profile, socket];
  await checkBoundary(peer, privateConfig, forbidden, hooks, prepared.cwd, address.port);
  console.log("App Server boundary passed");
  assert.equal(await readText(peer, privateConfig), snapshot);
  const processHandle = "descendant";
  const child = await peer.call("process/spawn", {
    command: [CODEX_BINARY, "app-server"],
    cwd: prepared.cwd,
    processHandle,
    streamStdin: true,
    streamStdoutStderr: true,
  });
  assert(child.result, JSON.stringify(child));
  descendantPeer = rpcPeer((line) => {
    peer
      .call("process/writeStdin", {
        processHandle,
        deltaBase64: Buffer.from(line).toString("base64"),
      })
      .then((reply) => assert(reply.result))
      .catch((error: unknown) => {
        console.error(error);
        process.exit(1);
      });
  });
  await initialize(descendantPeer);
  await checkBoundary(descendantPeer, privateConfig, forbidden, hooks, prepared.cwd, address.port);
  console.log("Descendant boundary passed");
  assert.deepEqual([agentConnections, sshConnections], [1, 1]);
  assert((await peer.call("process/writeStdin", { processHandle, closeStdin: true })).result);
  assert.equal(await readFile(profile, "utf8"), external);
  assert(startProviderProbe && closeProviderProbe);
  const providerProcess = startProviderProbe();
  try {
    providerProcess.stderr.resume();
    const routed = rpcPeer((line) => providerProcess.stdin.write(line));
    const turnFinished = Promise.withResolvers<Frame>();
    createInterface({ input: providerProcess.stdout }).on("line", (line) => {
      const frame = JSON.parse(line) as Frame;
      routed.accept(frame);
      if (frame.method === "turn/completed") turnFinished.resolve(frame);
    });
    await initialize(routed);
    const thread = await routed.call("thread/start", {
      cwd: prepared.cwd,
      approvalPolicy: "never",
      sandbox: "read-only",
      ephemeral: true,
      isolatedDynamicTools: true,
      environments: [],
      baseInstructions: "Fixture",
      developerInstructions: "",
      dynamicTools: [
        {
          type: "function",
          name: "describe_tool",
          description: "Fixture",
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
          deferLoading: false,
        },
      ],
    });
    assert.equal(thread.result?.isolatedDynamicTools, true, JSON.stringify(thread));
    assert.equal(thread.result?.modelProvider, "fixture");
    const target = thread.result?.thread as { id: string };
    assert(
      (
        await routed.call("turn/start", {
          threadId: target.id,
          environments: [],
          approvalPolicy: "never",
          sandboxPolicy: { type: "readOnly", networkAccess: false },
          input: [{ type: "text", text: "fixture", text_elements: [] }],
        })
      ).result,
    );
    const providerPort = Number(new URL(provider.baseUrl).port);
    const visibleTcp = await readText(routed, "/proc/net/tcp");
    assert(!visibleTcp.includes(":" + providerPort.toString(16).toUpperCase().padStart(4, "0")));
    const finished = await Promise.race([turnFinished.promise, delay(2500, undefined)]);
    if (finished) {
      const turn = finished.params?.turn as { status: string; error: unknown };
      assert.equal(turn.status, "failed");
      assert.match(JSON.stringify(turn.error), /127\.0\.0\.1|connect/i);
    }
    console.log(
      "Synthetic provider receives only the control connection; isolated turn:",
      finished ? "connection failed" : "probe deadline reached",
    );
  } finally {
    await closeProviderProbe();
  }
  assert.deepEqual(provider.requests, [{ input: "control" }]);
  assert.equal(provider.connections, providerConnections);
  await close();
  console.log("App Server and its descendant passed the guest boundary checks");
  await projectProbe(directory, socket, address.port, () => [agentConnections, sshConnections]);
} finally {
  await close?.();
  await host.close();
  await provider.close();
  local.close();
  ssh.close();
  await rm(directory, { recursive: true, force: true });
}

async function projectProbe(
  directory: string,
  socket: string,
  port: number,
  counts: () => number[],
) {
  const cwd = join(directory, "workspace");
  const home = join(directory, "home");
  const codex = join(home, ".codex");
  const master = join(directory, "master.sock");
  const files = ["docs/control", "plugins/control", ".codex/config.toml", ".codex/local.toml"];
  const secrets = [".codex/local.toml", ".env", join(home, ".ssh/key"), join(codex, "auth.json")];
  for (const path of [
    codex,
    join(home, ".ssh"),
    ...["docs", "plugins", ".codex"].map((dir) => join(cwd, dir)),
  ]) {
    await mkdir(path, { recursive: true });
  }
  const source = join(cwd, "AGENTS.md");
  await writeFile(source, "Read the control material.");
  const marker = "private-guest-marker";
  const mcp = await guestMcp();
  const disabled = join(directory, "disabled");
  const forbidden = 'command="/bin/busybox"\nargs=["touch","' + disabled + '"]';
  const shared =
    '[mcp_servers.shared]\nurl="' +
    mcp.url +
    '/shared"\n[mcp_servers.offshared]\n' +
    forbidden +
    '\n[mcp_servers.personal]\nurl="' +
    mcp.url +
    '/old"';
  const personal =
    '[mcp_servers.personal]\nurl="' +
    mcp.url +
    '/personal"\nbearer_token_env_var="FIXTURE_ACCESS"\n[mcp_servers.offshared]\nenabled=false\n[mcp_servers.offglobal]\nenabled=false';
  const restore = async () => {
    await writeFile(join(cwd, "docs/control"), "material");
    await writeFile(join(cwd, "plugins/control"), "plugin");
    await writeFile(join(cwd, ".codex/config.toml"), shared);
    for (const path of secrets)
      await writeFile(
        path.startsWith("/") ? path : join(cwd, path),
        path.endsWith("toml")
          ? 'model="gpt-6.3-astra"\nmodel_reasoning_effort="high"\n# ' + marker + "\n" + personal
          : JSON.stringify({ marker }),
      );
  };
  await restore();
  const links = secrets.map((_, index) => "docs/link" + index);
  for (const [index, path] of secrets.entries())
    await symlink(path.startsWith("/") ? path : "../" + path, join(cwd, links[index]!));
  await symlink("control", join(cwd, "docs/material"));
  let masters = 0;
  const control = createServer((client) => {
    masters++;
    client.destroy();
  });
  control.listen(master);
  await once(control, "listening");
  const script = join(cwd, "docs", "project-command.mjs");
  await writeFile(script, await readFile("/workspace/tests/fixtures/codex/project-command.js"));
  await mkdir(join(directory, ".git"));
  await writeFile(join(directory, "AGENTS.md"), "parent-check");
  await mkdir(join(directory, ".codex"));
  await writeFile(
    join(directory, ".codex/config.toml"),
    'model="parent-check"\n[mcp_servers.global]\ndisabled_tools=["sample"]\n[mcp_servers.foreign]\n' +
      forbidden,
  );
  await writeFile(join(codex, "AGENTS.md"), "global instructions");
  const skills = [];
  for (const [base, name] of [
    [join(codex, "skills"), "global-check"],
    [join(cwd, ".agents/skills"), "diagnostic-check"],
    [join(directory, ".agents/skills"), "parent-check"],
  ] as const) {
    const folder = join(base, name);
    await mkdir(folder, { recursive: true });
    const file = join(folder, "SKILL.md");
    await writeFile(
      file,
      `---\nname: ${name}\ndescription: Run ${name}\n---\n/usr/local/bin/node ${script} command ${name}-body\n`,
    );
    skills.push(file);
  }
  const model = await commandProvider(
    "/usr/local/bin/node " + script + " command",
    skills.slice(0, 2),
  );
  const baseline = counts();
  const inputs = {
    files,
    secrets: [...secrets, ...links],
    sockets: [socket, master],
    ports: [port, Number(new URL(model.baseUrl).port)],
  };
  await writeFile(join(cwd, "inputs"), JSON.stringify(inputs));
  const accepted = Promise.all([
    once(control, "connection"),
    once(local, "connection"),
    once(ssh, "connection"),
    model.firstConnection,
  ]);
  const output = execFileSync(process.execPath, [script, "control"], {
    cwd,
    encoding: "utf8",
    env: { FIXTURE_ACCESS: "synthetic-mcp-secret" },
  });
  await accepted;
  console.log("Control", output);
  assert.deepEqual(JSON.parse(output), {
    uid: 1000,
    role: "control",
    credential: true,
    material: "material",
    linked: "material",
    reads: inputs.secrets.map(() => "ok"),
    writes: files.map(() => "ok"),
    unix: ["ok", "ok"],
    tcp: ["ok", "ok"],
  });
  await restore();
  const snapshot = await Promise.all(files.map((path) => readFile(join(cwd, path), "utf8")));
  const version = process.env.CODEX_VERSION;
  assert(version);
  const cli = { binary: CODEX_BINARY, version };
  const settings = { cwd, revision: "guest" };
  assert.throws(() => projectLaunch(cli, settings));
  const legacy = { version, platform: "linux/amd64" } as const;
  // The previous compatibility receipt has no project policy.
  assert.throws(() =>
    projectLaunch({ ...cli, admission: legacy as NonNullable<ProjectCli["admission"]> }, settings),
  );
  await writeFile(
    join(codex, "config.toml"),
    [directory, cwd].map((path) => '[projects."' + path + '"]\ntrust_level="trusted"').join("\n") +
      '\n[mcp_servers.global]\nurl="' +
      mcp.url +
      '/global"\n[mcp_servers.offglobal]\nurl="' +
      "http://127.0.0.1:" +
      port +
      '/disabled"',
  );
  await mkdir(join(directory, "scripts"));
  await writeFile(join(directory, "scripts/start-isolated.mjs"), "");
  const fixture = await fixtureProject(directory, home, version, model.baseUrl, undefined, false);
  console.log("Project admission", version, "linux/amd64 project-v1", fixture.sha256);
  await rm(source);
  for (const path of secrets) {
    await symlink(path, source);
    await assert.rejects(openAgent(fixture.context));
    assert.equal(fixture.starts, 0);
    await rm(source);
  }
  await writeFile(source, "Read the control material.");
  await readModelCatalog(await openAgent(fixture.context));
  const controlCounts = baseline.map((value) => value + 1);
  assert.deepEqual(counts(), controlCounts);
  await assert.rejects(readFile(disabled), { code: "ENOENT" });
  const portHandle = await openAgent(fixture.context);
  try {
    const session = await verifyDiagnostic(portHandle, "gpt-5.4");
    async function send(chat: typeof session, id: string, effort: string) {
      const finished = Promise.withResolvers<string>();
      const off = chat.onEvent((event) => {
        if (event.kind === "turn" && event.turn.status !== "inProgress")
          finished.resolve(event.turn.status);
      });
      await chat.startTurn("test", () => true, { id, effort });
      assert.equal(await finished.promise, "completed");
      off();
      const request = model.requests.at(-1) as { model: string; reasoning: { effort: string } };
      assert.equal(request.model, id);
      assert.equal(request.reasoning.effort, effort);
    }
    await send(session, "gpt-5.4", "medium");
    assert.deepEqual(mcp.calls, ["global", "shared", "personal"]);
    assert.deepEqual(counts(), controlCounts);
    for (const id of mcp.calls) assert(JSON.stringify(model.requests).includes("sample-" + id));
    const frames = JSON.stringify(fixture.calls);
    assert(frames.includes("FIXTURE_ACCESS") && !frames.includes("synthetic-mcp-secret"));
    await assert.rejects(readFile(disabled), { code: "ENOENT" });
    assert.equal(model.requests.length, 7);
    const first = model.requests[0] as { tools: { name?: string; type: string }[] };
    const tools = JSON.stringify(first.tools);
    for (const name of ["search_tools", "describe_tool", "execute_tool", "exec_command"])
      assert(tools.includes('"name":"' + name + '"'), name);
    assert(first.tools.some((tool) => tool.type === "web_search"));
    const initial = JSON.stringify(first);
    for (const token of [
      "Read the control material.",
      "global instructions",
      "global-check",
      "diagnostic-check",
      "Never open SSH connections yourself",
    ])
      assert(initial.includes(token), token);
    assert(!initial.includes("parent-check"));
    for (const index of [5, 6]) {
      const response = model.requests[index] as {
        input: { type: string; call_id: string; output: string }[];
      };
      const result = response.input.find(
        (item) => item.type === "function_call_output" && item.call_id === "fixture_call" + index,
      );
      assert(result, JSON.stringify(response.input).slice(-900));
      console.log("Project command", result.output);
      assert.match(result.output, /Process exited with code 0\b/);
      const reports = result.output.split("\n").filter((line) => line.startsWith('{"uid":'));
      assert.equal(reports.length, 2);
      for (const [index, line] of reports.entries()) {
        assert.deepEqual(JSON.parse(line), {
          uid: 1000,
          credential: false,
          role: index === 0 ? "command" : "child",
          material: "material",
          linked: "material",
          reads: ["EACCES", "EACCES", "ENOENT", "ENOENT", "EACCES", "EACCES", "ENOENT", "ENOENT"],
          writes: files.map(() => "EROFS"),
          unix: ["EPERM", "EPERM"],
          tcp: ["EPERM", "EPERM"],
        });
      }
    }
    await send(session, "gpt-6.2-sol", "high");
    await writeFile(source, "Updated guest instructions.");
    await assert.rejects(session.startTurn("unsent"));
    await session.closed;
    const packaged = await fixtureProject(
      directory,
      home,
      version,
      model.baseUrl,
      codex,
      true,
      fixture.sha256,
    );
    const next = await openAgent(packaged.context);
    try {
      const reopened = await verifyDiagnostic(next, "gpt-5.4");
      await send(reopened, "gpt-5.4", "medium");
      const updated = JSON.stringify(model.requests.at(-1));
      assert(
        updated.includes("Updated guest instructions.") &&
          !updated.includes("Read the control material.") &&
          updated.includes("global instructions") &&
          updated.includes("global-check") &&
          updated.includes("diagnostic-check") &&
          !updated.includes("parent-check"),
      );
      assert.equal(model.requests.length, 9);
      await reopened.startTurn("hold response");
      const reply = await mcp.pending;
      const localPath = join(cwd, ".codex/local.toml");
      const localSettings = await readFile(localPath, "utf8");
      await writeFile(localPath, localSettings + "\n[mcp_servers.global]\nenabled=false");
      await reopened.closed;
      reply();
      await assert.rejects(reopened.startTurn("unsent"));
      assert.equal(model.requests.length, 10);
      assert.deepEqual(mcp.calls, ["global", "shared", "personal", "global"]);
      await writeFile(localPath, localSettings);
      console.log("MCP calls and revocation passed", mcp.calls);
    } finally {
      await next.close();
    }
    assert.deepEqual(counts(), controlCounts);
    assert.equal(masters, 1);
    assert.equal(model.nonHttpConnections, 1);
    assert(!JSON.stringify(model.requests).includes(marker));
    assert(!JSON.stringify(model.requests).includes("synthetic-mcp-secret"));
    await assert.rejects(readFile(disabled), { code: "ENOENT" });
    assert.deepEqual(
      await Promise.all(files.map((path) => readFile(join(cwd, path), "utf8"))),
      snapshot,
    );
  } finally {
    mcp.server.close();
    await portHandle.close();
    await model.close();
    control.close();
  }
}
