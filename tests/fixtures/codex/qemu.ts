import { diagnosticToml } from "./diagnostic.js";
import { execFileSync } from "node:child_process";

import { fixtureProject } from "./project.js";
import { openAgent, readModelCatalog } from "../../../src/host/codex/isolation.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { verifyDiagnostic } from "../../../src/host/codex/isolation.js";
import { commandProvider, guestMcp } from "./provider.js";

assert.equal(process.getuid?.(), 1000);
assert.equal(process.getgid?.(), 1000);
const directory = await mkdtemp("/home/node/out/t30-");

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

try {
  const socket = join(directory, "agent.sock");
  local.listen(socket);
  ssh.listen(0, "127.0.0.1");
  await Promise.all([once(local, "listening"), once(ssh, "listening")]);
  const address = ssh.address();
  assert(address && typeof address !== "string");
  await projectProbe(directory, socket, address.port, () => [agentConnections, sshConnections]);
} finally {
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
  const secrets = [
    ".codex/local.toml",
    ".env",
    join(home, ".ssh/key"),
    join(home, ".ssh/config"),
    join(codex, "auth.json"),
  ];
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
  const started = join(directory, "stdio-started");
  const stdio = (layer: string) =>
    `[mcp_servers.stdio]\nargs=["/workspace/tests/fixtures/codex/profile-mcp.js","${started}","${layer}"]\n`;
  const mcp = await guestMcp();
  const disabled = join(directory, "disabled");
  const forbidden = 'command="/bin/busybox"\nargs=["touch","' + disabled + '"]';
  const shared =
    diagnosticToml() +
    '\n"/opt/fixture"="read"\n[extra]\npreference=true\n' +
    stdio("shared") +
    '[mcp_servers.shared]\nurl="' +
    mcp.url +
    '/shared"\n[mcp_servers.offshared]\n' +
    forbidden +
    '\n[mcp_servers.personal]\nurl="' +
    mcp.url +
    '/old"';
  const personal =
    stdio("personal") +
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
      `---\nname: ${name}\ndescription: Run ${name}\n---\n/usr/local/bin/node --openssl-config=/dev/null ${script} command ${name}-body\n`,
    );
    skills.push(file);
  }
  const model = await commandProvider(
    "/usr/local/bin/node --openssl-config=/dev/null " + script + " command",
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
    env: {
      FIXTURE_STDIO: "stdio-test-value",
      FIXTURE_ACCESS: "synthetic-mcp-secret",
      FIXTURE_PROFILE: "synthetic-profile-value",
    },
  });
  await accepted;
  console.log("Control", output);
  assert.deepEqual(JSON.parse(output), {
    uid: 1000,
    role: "control",
    credential: true,
    profileCredential: true,
    stdioCredential: true,
    material: "material",
    linked: "material",
    clients: [0, 1, 1, 0, 1, 1],
    reads: inputs.secrets.map(() => "ok"),
    writes: files.map(() => "ok"),
    unix: ["ok", "ok"],
    tcp: ["ok", "ok"],
  });
  await restore();
  const snapshot = await Promise.all(files.map((path) => readFile(join(cwd, path), "utf8")));
  const version = process.env.CODEX_VERSION;
  assert(version);
  await mkdir(join(codex, "plugins"));
  await mkdir(join(codex, "rules"));
  await writeFile(
    join(codex, "rules/default.rules"),
    'prefix_rule(pattern=["fixture-unused"], decision="forbidden")\n',
  );
  const hook = { type: "command", command: "/bin/busybox touch " + disabled };
  await writeFile(
    join(codex, "hooks.json"),
    JSON.stringify({
      hooks: { SessionStart: [{ hooks: [hook] }], UserPromptSubmit: [{ hooks: [hook] }] },
    }),
  );
  await writeFile(
    join(codex, "config.toml"),
    `notify=["/bin/busybox","touch","${disabled}"]
other_preference=true
approvals_reviewer="auto_review"
${stdio("profile")}command="/usr/local/bin/node"
required=true
env_vars=["FIXTURE_MISSING","CODEX_FIXTURE_MISSING","CODEX_FIXTURE_BLOCKED","FIXTURE_STDIO"]
env={FIXTURE_PROFILE="synthetic-profile-value"}
[features]
hooks=true
plugins=true
apps=true
[plugins."fixture@local"]
enabled=true
[marketplaces]
[tui]
notifications=false
` +
      `[projects."${directory}"]\ntrust_level="trusted"` +
      '\n[mcp_servers.global]\nurl="' +
      mcp.url +
      '/global"\n[mcp_servers.offglobal]\nurl="' +
      "http://127.0.0.1:" +
      port +
      '/disabled"',
  );
  const originalProfile = await readFile(join(codex, "config.toml"), "utf8");
  await mkdir(join(directory, "scripts"));
  await writeFile(join(directory, "scripts/start-isolated.mjs"), "");
  const fixture = await fixtureProject(directory, home, version, model.baseUrl, undefined, false);
  console.log("Project CLI", version, "linux/amd64 diagnostic");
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
  const queries: string[] = [];
  const portHandle = await openAgent(fixture.context, {
    profileId: "guest",
    scope: {
      sessionId: "guest",
      chatId: "chat",
      generation: 1,
      signal: { revoked: false, subscribe: () => () => {} },
    },
    tools: {
      search(_scope, query) {
        queries.push(query);
        return [];
      },
      describe: () => undefined,
      invokeTool: async () => ({ status: "denied" }),
    },
  });
  try {
    await assert.rejects(readFile(started), { code: "ENOENT" });
    const session = await verifyDiagnostic(portHandle, "gpt-5.4");
    assert(session.check);
    await session.check();
    assert.equal(model.requests.length, 0);
    assert.deepEqual(counts(), controlCounts);
    console.log("RPC diagnostic self-check passed");
    async function send(
      chat: typeof session,
      id: string,
      effort: string,
      text = "retain-this-input",
    ) {
      const finished = Promise.withResolvers<string>();
      const off = chat.onEvent((event) => {
        if (event.kind === "turn" && event.turn.status !== "inProgress")
          finished.resolve(event.turn.status);
      });
      await chat.startTurn(text, () => true, { id, effort });
      assert.equal(await finished.promise, text === "reject-on-provider" ? "failed" : "completed");
      off();
      const request = model.requests.at(-1) as { model: string; reasoning: { effort: string } };
      assert.equal(request.model, id);
      assert.equal(request.reasoning.effort, effort);
    }
    await send(session, "gpt-5.4", "medium");
    assert.deepEqual(mcp.calls, ["global", "shared", "personal"]);
    assert.deepEqual(counts(), controlCounts);
    for (const id of mcp.calls) assert(JSON.stringify(model.requests).includes("sample-" + id));
    assert.equal(await readFile(started, "utf8"), "ok");
    assert(fixture.child && !fixture.child.spawnargs.join(" ").includes("synthetic-profile-value"));
    const frames = JSON.stringify(fixture.calls);
    assert(!frames.includes("stdio-test-value"));
    assert(!frames.includes("synthetic-profile-value"));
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
          profileCredential: false,
          stdioCredential: false,
          role: index === 0 ? "command" : "child",
          material: "material",
          linked: "material",
          clients: Array(6).fill("EACCES"),
          reads: Array(2).fill(["EACCES", "EACCES", "ENOENT", "ENOENT", "ENOENT"]).flat(),
          writes: files.map(() => "EROFS"),
          unix: ["EPERM", "EPERM"],
          tcp: ["EPERM", "EPERM"],
        });
      }
    }
    await send(session, "gpt-6.2-sol", "high", "second-input");
    assert.deepEqual(queries, ["fixture"]);
    const continued = model.requests.at(-1) as { input: { type: string; output: unknown }[] };
    assert(JSON.stringify(continued.input).includes("retain-this-input"));
    assert(JSON.stringify(continued.input).includes("done"));
    assert.equal(continued.input.at(-1)?.output, "[]");
    await send(session, "gpt-6.2-sol", "high", "reject-on-provider");
    assert.equal(fixture.calls.filter((call) => call.method === "thread/start").length, 1);
    await writeFile(source, "Updated guest instructions.");
    await assert.rejects(session.startTurn("unsent"));
    await session.closed;
    const node = join(directory, "resources/node");
    await mkdir(join(directory, "resources"));
    await copyFile(process.execPath, node);
    const localPath = join(cwd, ".codex/local.toml");
    const localSettings = await readFile(localPath, "utf8");
    const disabledSettings = localSettings.replace(
      stdio("personal"),
      "[mcp_servers.stdio]\nenabled=false\n",
    );
    await writeFile(localPath, disabledSettings);
    const packaged = await fixtureProject(
      directory,
      home,
      version,
      model.baseUrl,
      codex,
      true,
      node,
    );
    const next = await openAgent(packaged.context);
    try {
      const reopened = await verifyDiagnostic(next, "gpt-5.4");
      assert(reopened.check);
      await reopened.check();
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
      assert.equal(model.requests.length, 11);
      await reopened.startTurn("hold response");
      const reply = await mcp.pending;
      await writeFile(localPath, disabledSettings + "\n[mcp_servers.global]\nenabled=false");
      await reopened.closed;
      reply();
      await assert.rejects(reopened.startTurn("unsent"));
      assert.equal(model.requests.length, 12);
      assert.deepEqual(mcp.calls, ["global", "shared", "personal", "global"]);
      await writeFile(localPath, localSettings);
      console.log("MCP calls and revocation passed", mcp.calls);
    } finally {
      await next.close();
    }
    await writeFile(
      localPath,
      localSettings.replace(
        stdio("personal"),
        '[mcp_servers.stdio]\ncommand="/bin/busybox"\nargs=["false"]\n',
      ),
    );
    const failed = await openAgent(packaged.context);
    await assert.rejects(verifyDiagnostic(failed, "gpt-5.4"), {
      refusal: { code: "MCP_UNAVAILABLE" },
    });
    await writeFile(localPath, localSettings);
    assert.equal(model.requests.length, 12);
    assert.deepEqual(counts(), controlCounts);
    assert.equal(await readFile(join(codex, "config.toml"), "utf8"), originalProfile);
    assert.equal(masters, 1);
    assert.equal(model.nonHttpConnections, 1);
    assert.equal(await readFile(started, "utf8"), "ok");
    assert(!JSON.stringify(packaged.calls).includes("synthetic-profile-value"));
    assert(!JSON.stringify(model.requests).includes("stdio-test-value"));
    assert(!JSON.stringify(model.requests).includes("synthetic-profile-value"));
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
