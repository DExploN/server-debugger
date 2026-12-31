import { spawn, execFileSync } from "node:child_process";
import { projectLaunch, type ProjectCli } from "../../../src/host/codex/project.js";
import {
  decodeProjectThread,
  decodeResult,
  decodeRequest,
  projectThreadId,
} from "../../../src/host/codex/protocol.js";
import { diagnosticTools } from "../../../src/host/codex/dynamic.js";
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
import { commandProvider, fakeProvider } from "./provider.js";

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
  const restore = async () => {
    await writeFile(join(cwd, "docs/control"), "material");
    await writeFile(join(cwd, "plugins/control"), "plugin");
    await writeFile(join(cwd, ".codex/config.toml"), "# project");
    for (const path of secrets)
      await writeFile(path.startsWith("/") ? path : join(cwd, path), JSON.stringify({ marker }));
  };
  await restore();
  await symlink("../.env", join(cwd, "docs/link"));
  let masters = 0;
  const control = createServer((client) => {
    masters++;
    client.destroy();
  });
  control.listen(master);
  await once(control, "listening");
  const script = "/workspace/tests/fixtures/codex/project-command.js";
  const model = await commandProvider("/usr/local/bin/node " + script);
  const baseline = counts();
  const inputs = {
    files,
    secrets: [...secrets, "docs/link"],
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
  const output = execFileSync(process.execPath, [script, "control"], { cwd, encoding: "utf8" });
  await accepted;
  console.log("Control", output);
  assert.deepEqual(JSON.parse(output), {
    uid: 1000,
    role: "control",
    material: "material",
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
  const launch = projectLaunch(
    { ...cli, admission: { version, platform: "linux/amd64", policy: "project-v1" } },
    settings,
  );
  await writeFile(
    join(codex, "config.toml"),
    [
      'model = "gpt-5.4"',
      'model_provider = "fixture"',
      'default_permissions = "diagnostic"',
      "allow_login_shell = false",
      "[features]",
      "apps = false",
      "remote_plugin = false",
      "[model_providers.fixture]",
      'name = "Fixture"',
      'base_url = "' + model.baseUrl + '"',
      'wire_api = "responses"',
      "requires_openai_auth = false",
      "request_max_retries = 0",
      "stream_max_retries = 0",
      '[projects."' + cwd + '"]',
      'trust_level = "trusted"',
      "[permissions.diagnostic.filesystem]",
      ...["/usr", "/etc", "/lib", "/lib64", "/bin", "/workspace", cwd].map(
        (path) => '"' + path + '" = "read"',
      ),
      '"' + cwd + '/.env" = "none"',
      '"' + cwd + '/.codex/local.toml" = "none"',
      "[permissions.diagnostic.network]",
      "enabled = false",
    ].join("\n"),
  );
  const server = spawn(launch.binary, launch.args, {
    cwd: launch.cwd,
    env: { HOME: home, CODEX_HOME: codex, PATH: "/usr/local/bin:/usr/bin:/bin", SHELL: "/bin/sh" },
  });
  try {
    server.stderr.pipe(process.stderr);
    const peer = rpcPeer((line) => server.stdin.write(line));
    const finished = Promise.withResolvers<Frame>();
    createInterface({ input: server.stdout }).on("line", (line) => {
      const frame = JSON.parse(line) as Frame;
      peer.accept(frame);
      if (frame.method === "turn/completed") finished.resolve(frame);
    });
    await initialize(peer);
    decodeResult("account/read", {
      account: {
        type: "chatgpt",
        email: "guest@example.test",
        workspaceName: null,
        planType: "plus",
      },
      requiresOpenaiAuth: true,
      userId: null,
      workspaceRouting: null,
    });
    const params = decodeProjectThread({
      cwd,
      permissions: "diagnostic",
      approvalPolicy: "never",
      ephemeral: true,
      config: {},
      dynamicTools: diagnosticTools(),
    });
    assert.throws(() => decodeProjectThread({ ...params, sandbox: "read-only" }));
    assert.throws(() => decodeRequest({ id: 1, method: "thread/start", params }));
    const thread = await peer.call("thread/start", params);
    assert.equal(thread.result?.modelProvider, "fixture", JSON.stringify(thread.error));
    assert.throws(() =>
      projectThreadId({ ...thread.result, activePermissionProfile: null }, cwd, [source]),
    );
    const threadId = projectThreadId(thread.result, cwd, [source]);
    const turn = await peer.call("turn/start", {
      threadId,
      input: [{ type: "text", text: "test", text_elements: [] }],
    });
    assert(turn.result, JSON.stringify(turn));
    const done = await finished.promise;
    assert(done.params);
    assert.equal(
      (done.params.turn as { status: string }).status,
      "completed",
      JSON.stringify(done),
    );
    assert.equal(model.requests.length, 2);
    assert(JSON.stringify(model.requests[0]).includes("Read the control material."));
    const response = model.requests[1] as {
      input: { type: string; call_id: string; output: string }[];
    };
    const result = response.input.find(
      (item) => item.type === "function_call_output" && item.call_id === "fixture_call1",
    );
    assert(result, JSON.stringify(response.input).slice(-900));
    console.log("Project command", result.output);
    assert.match(result.output, /Process exited with code 0\b/);
    const reports = result.output.split("\n").filter((line) => line.startsWith('{"uid":'));
    assert.equal(reports.length, 2);
    for (const [index, line] of reports.entries()) {
      assert.deepEqual(JSON.parse(line), {
        uid: 1000,
        role: index === 0 ? "command" : "child",
        material: "material",
        reads: ["EACCES", "EACCES", "ENOENT", "ENOENT", "EACCES"],
        writes: files.map(() => "EROFS"),
        unix: ["EPERM", "EPERM"],
        tcp: ["EPERM", "EPERM"],
      });
    }
    assert.deepEqual(
      counts(),
      baseline.map((value) => value + 1),
    );
    assert.equal(masters, 1);
    assert.equal(model.nonHttpConnections, 1);
    assert(!JSON.stringify(model.requests).includes(marker));
    assert.deepEqual(
      await Promise.all(files.map((path) => readFile(join(cwd, path), "utf8"))),
      snapshot,
    );
  } finally {
    server.kill("SIGKILL");
    await model.close();
    control.close();
  }
}
