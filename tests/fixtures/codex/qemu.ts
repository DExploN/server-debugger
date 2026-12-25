import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { fakeProvider } from "./provider.js";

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
let checkpoint = performance.now();
function markGuestPhase(name: string): void {
  const now = performance.now();
  console.log(JSON.stringify({ guestPhase: name, durationMs: now - checkpoint }));
  checkpoint = now;
}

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
  }).prepare("diagnostic");
  assert(prepared);
  close = () => prepared.close();
  const port = await host.openAgent("diagnostic");
  await assert.rejects(verifyDiagnostic(port), { code: "AUTH_REQUIRED" });
  console.log("Production factory and account gate passed");
  markGuestPhase("production account gate and guest preparation");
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
  markGuestPhase("App Server boundary");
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
  markGuestPhase("descendant boundary");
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
  markGuestPhase("synthetic provider route and diagnostic shutdown");

  const sibling = join(directory, "sibling-plugin.ts");
  const draft = join(directory, "selected-plugin.ts");
  await Promise.all([writeFile(sibling, "outside draft"), writeFile(draft, "brokered file")]);
  let startDevelopment: (() => ChildProcessWithoutNullStreams) | undefined;
  const development = await codexContext({
    directory,
    binary: CODEX_BINARY,
    async reserve(launch) {
      const lease = await reserve(launch);
      if (lease) startDevelopment = () => lease.start();
      return lease;
    },
  }).prepare("development");
  assert(development && startDevelopment);
  close = () => development.close();
  assert.notEqual(development.codexHome, prepared.codexHome);
  assert.notEqual(development.cwd, prepared.cwd);
  const devServer = startDevelopment();
  devServer.stderr.resume();
  const devPeer = rpcPeer((line) => devServer.stdin.write(line));
  createInterface({ input: devServer.stdout }).on("line", (line) =>
    devPeer.accept(JSON.parse(line) as Frame),
  );
  await initialize(devPeer);
  await checkBoundary(
    devPeer,
    join(development.codexHome, "config.toml"),
    [...forbidden, privateConfig, sibling, draft],
    hooks,
    development.cwd,
    address.port,
  );
  await close();
  console.log("Development App Server cannot access sibling files or personal profiles");
  markGuestPhase("development boundary");
} finally {
  await close?.();
  await host.close();
  await provider.close();
  local.close();
  ssh.close();
  await rm(directory, { recursive: true, force: true });
  markGuestPhase("guest cleanup");
}
