import { ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, onTestFinished, test, vi } from "vitest";
import cat from "../../src/main/stock-plugins/cat/plugin.json";
import df from "../../src/main/stock-plugins/df/plugin.json";
import dockerPs from "../../src/main/stock-plugins/docker-ps/plugin.json";
import dockerExec from "../../src/main/stock-plugins/docker-exec/plugin.json";
import du from "../../src/main/stock-plugins/du/plugin.json";
import grep from "../../src/main/stock-plugins/grep/plugin.json";
import head from "../../src/main/stock-plugins/head/plugin.json";
import hostname from "../../src/main/stock-plugins/hostname/plugin.json";
import ls from "../../src/main/stock-plugins/ls/plugin.json";
import printenv from "../../src/main/stock-plugins/printenv/plugin.json";
import ps from "../../src/main/stock-plugins/ps/plugin.json";
import sort from "../../src/main/stock-plugins/sort/plugin.json";
import tailUtility from "../../src/main/stock-plugins/tail/plugin.json";
import { createCommandTurn } from "../../src/application/agent/command-turn";
import { createDiagnosticCatalog } from "../../src/application/agent/diagnostic-catalog";
import { handleToolCall } from "../../src/application/agent/tools";
import { createCatalog } from "../../src/application/plugins/catalog";
import { createToolInvoker } from "../../src/application/plugins/invoke";
import { createSession } from "../../src/application/session";
import { parseManifest } from "../../src/contracts/plugin";
import type { Plan } from "../../src/domain/action";
import { openSsh, prepareSshDiagnostics, type SshSpawn } from "../../src/host/ssh/client";
import { startCommand, startReadCommand } from "../../src/host/ssh/command";
import { checkedCommand } from "../../src/host/ssh/checked-command";
import type { PinnedTarget } from "../../src/host/ssh/target";

const target: PinnedTarget = {
  id: "server-1",
  alias: "test-prod",
  hostname: "server-1.invalid",
  user: "tester",
  port: 2222,
  hostKeyAlias: "server-1",
  identityFiles: [],
  knownHostsFile: "/dev/null",
  sshPath: "/no-test-ssh-binary",
  args: ["-T"],
  env: {},
  fingerprint: "test-route",
  release: () => Promise.resolve(),
};

function transport() {
  const child = Object.assign(new ChildProcess(), {
    pid: 1,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  const kill = vi.spyOn(child, "kill").mockReturnValue(true);
  const spawn = vi.fn<SshSpawn>(() => child);
  return { child, kill, spawn };
}

function tailPlan(path: string) {
  return {
    scope: {
      sessionId: "ssh-output",
      chatId: "test",
      generation: 0,
      signal: { revoked: false, subscribe: () => () => {} },
    },
    callId: "tail",
    utilityVersion: "1.0.0",
    routeFingerprint: target.fingerprint,
    delivery: "agent",
    effect: "read",
    action: {
      kind: "ssh",
      targetIds: [target.id],
      resources: [{ kind: "file", targetId: target.id, path, access: "read" }],
      command: {
        kind: "template",
        template: {
          utilityId: "tail-log",
          executable: "tail",
          description: "Read the latest log lines",
          args: [
            "-n",
            { parameter: "lines", type: "integer", min: 1, max: 50 },
            "--",
            { parameter: "path", type: "path" },
          ],
          effect: "read",
        },
        parameters: { lines: 1, path },
      },
    },
  } as const satisfies Plan;
}

test.each(["with space.log", "single'quote.log", "-n.log", "log; printf unexpected"])(
  "startCommand passes %s as one tail path on POSIX sh",
  async (name) => {
    const directory = await mkdtemp(join(tmpdir(), "server-debugger-tail-"));
    try {
      const path = join(directory, name);
      await writeFile(path, "first\nlast\n");
      const localShell = vi.fn<SshSpawn>((file, args, options) => {
        expect(file).toBe(target.sshPath);
        expect(options.shell).toBe(false);
        expect(args.at(-2)).toBe(target.alias);
        const command = args.at(-1);
        if (!command) throw new Error("Missing remote command");
        expect(command).toMatch(/^tail -n 1 -- /);
        return spawn("/bin/sh", ["-c", command], options);
      });
      expect(await startCommand(target, tailPlan(path), { spawn: localShell })).toEqual({
        status: "ok",
        code: 0,
        stdout: { value: "last\n", sources: ["public"] },
        stderr: { value: "", sources: ["public"] },
      });
      expect(localShell).toHaveBeenCalledTimes(1);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

const validTail = tailPlan("/fixture/logs/access.log");
const { action, ...tail } = validTail;

function commandFixture(manifest: unknown, ...children: unknown[]) {
  return checkedFixture(createSession([target], "ssh-output"), manifest, ...children);
}

function checkedFixture(
  session: ReturnType<typeof createSession>,
  manifest: unknown,
  ...children: unknown[]
) {
  const chat = session.openChat("Checked commands");
  session.setServers(chat, [target.id], session.snapshot().revision);
  const scope = session.contextScope(chat);
  const catalog = createCatalog(parseManifest);
  const tool = catalog.registerStock(manifest, "fixture");
  const revisions = new Map(
    [tool, ...children.map((child) => catalog.registerStock(child, "fixture"))].map(
      ({ id, revision }) => [id, revision],
    ),
  );
  const prepare = createCommandTurn(
    session,
    catalog,
    { profileId: "fixture", scope, threadId: "thread", turnId: "turn" },
    {
      classify: (_scope, source) =>
        source.kind === "pipeline" &&
        source.args[0]?.toolId === "cat" &&
        source.args[0].args[0] === "/var/log/public-pattern"
          ? "public"
          : source.toolId === "hostname"
            ? "public"
            : "private",
      subscribe: () => () => {},
    },
  );
  const call = (toolId: string, args: readonly unknown[], sudo = false) => ({
    ...(sudo && { sudo }),
    toolId,
    revision: toolId === "_pipeline" ? "5" : revisions.get(toolId)!,
    args,
  });
  return {
    session,
    scope,
    catalog,
    call,
    prepareCall: ({ toolId, revision, args, sudo }: ReturnType<typeof call>, callId = "call") =>
      prepare(
        callId,
        { toolId, revision, args: { target: target.alias, args, ...(sudo && { sudo }) } },
        { current: () => true, subscribe: () => () => {} },
      ),
    prepare: (args: readonly unknown[]) =>
      prepare(
        "call",
        { toolId: tool.id, revision: tool.revision, args: { target: target.alias, args } },
        { current: () => true, subscribe: () => () => {} },
      ),
  };
}

test.each([
  {
    name: "ls literal",
    manifest: ls,
    args: ["-d", "/fixture dir/[a-c]*.log"],
    command: "exec ls '-d' -- '/fixture dir/[a-c]*.log'",
  },
  {
    name: "ls static raw fragment",
    manifest: ls,
    args: ["-d", { _concat: ["/fixture dir/", { _raw: "app.log" }] }],
    command: "exec ls '-d' -- '/fixture dir/app.log'",
  },
  {
    name: "cat separate",
    manifest: cat,
    args: ["/fixture/first", "/second"],
    command: "exec cat -- '/fixture/first' '/second'",
  },
  {
    name: "cat concat",
    manifest: cat,
    args: [{ _concat: ["/fixture/first", "/second"] }],
    command: "exec cat -- '/fixture/first/second'",
  },
  {
    name: "grep",
    manifest: grep,
    args: ["-o", "--", "-' id=[0-9]\\+ ; > *", "/test's file"],
    command: "exec grep '-o' -- '-'\\'' id=[0-9]\\+ ; > *' '/test'\\''s file'",
    code: 1,
  },
  {
    name: "head",
    manifest: head,
    args: ["-n", "20", "/fixture"],
    command: "exec head '-n' '20' -- '/fixture'",
  },
  {
    name: "tail",
    manifest: tailUtility,
    args: ["-c", "12", "/fixture"],
    command: "exec tail '-c' '12' -- '/fixture'",
  },
  {
    name: "ps",
    manifest: ps,
    args: ["-p", { _concat: ["12", "3"] }, "-o", "pid,comm"],
    command: "exec ps '-p' '123' '-o' 'pid,comm'",
  },
  {
    name: "df",
    manifest: df,
    args: ["--output=source,size", "/fixture"],
    command: "exec df '--output=source,size' -- '/fixture'",
  },
  {
    name: "du",
    manifest: du,
    args: ["-xs", "/fixture"],
    command: "exec du '-xs' -- '/fixture'",
  },
  {
    name: "printenv",
    manifest: printenv,
    args: ["LANG"],
    command: "exec printenv -- 'LANG'",
  },
  {
    name: "hostname default",
    manifest: hostname,
    args: [],
    command: "exec hostname",
    stdout: "fixture\n",
  },
  {
    name: "hostname short",
    manifest: hostname,
    args: ["-s"],
    command: "exec hostname '-s'",
    stdout: "fixture\n",
  },
  {
    name: "hostname qualified",
    manifest: hostname,
    args: ["-f"],
    command: "exec hostname '-f'",
    stdout: "fixture.invalid\n",
  },
  {
    name: "hostname addresses",
    manifest: hostname,
    args: ["-II"],
    command: "exec hostname '-II'",
    stdout: "192.0.2.1 2001:db8::1 \n",
  },
  {
    name: "hostname invalid address",
    manifest: hostname,
    args: ["-I"],
    command: "exec hostname '-I'",
    stdout: "192.0.2.1 invalid \n",
    status: "error",
  },
])("maps checked $name arguments to the exact SSH command", async (sample) => {
  const { session, prepare } = commandFixture(sample.manifest);
  onTestFinished(() => session.close());
  const prepared = prepare(sample.args);
  assertPrepared(prepared);
  const { child, spawn } = transport();
  const code = sample.code ?? 0;
  const stdout = sample.stdout ?? "";
  spawn.mockImplementation(() => {
    queueMicrotask(() => {
      child.stdout.end(stdout);
      child.stderr.end();
      child.emit("close", code, null);
    });
    return child;
  });
  const result = await startReadCommand(target, prepared, { spawn });
  if (sample.status === "error") {
    expect(result).toEqual({ status: "error", code });
  } else {
    expect(result).toMatchObject({
      status: "ok",
      code,
      stdout: { value: stdout, sources: ["private"] },
    });
  }
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(spawn.mock.calls[0]?.[1].at(-1)).toBe(sample.command);
});

function assertPrepared(
  result: ReturnType<ReturnType<typeof createCommandTurn>>,
): asserts result is Extract<typeof result, { status: "prepared" }> {
  if (result.status !== "prepared") throw new Error(JSON.stringify(result));
}

test("a standalone Docker exec retains the Docker failure status and stderr", async () => {
  const { session, call, prepare } = commandFixture(dockerExec, grep);
  onTestFinished(() => session.close());
  const prepared = prepare(["nginx", call("grep", ["-F", "500", "/fixture/log"])]);
  assertPrepared(prepared);
  const { child, spawn } = transport();
  spawn.mockImplementation(() => {
    queueMicrotask(() => {
      child.stdout.end();
      child.stderr.end("Docker engine: container is no longer running\n");
      child.emit("close", 1, null);
    });
    return child;
  });
  await expect(startReadCommand(target, prepared, { spawn })).resolves.toMatchObject({
    status: "error",
    code: 1,
    stderr: { value: "Docker engine: container is no longer running\n", sources: ["private"] },
  });
});

test("maps checked compositions to exact SSH commands", async () => {
  const { session, scope, catalog, call, prepareCall } = commandFixture(
    ls,
    cat,
    head,
    hostname,
    grep,
  );
  onTestFinished(() => session.close());
  const hostnameCall = call("hostname", ["-s"]);
  const host = { _substitution: hostnameCall };
  const stages = [call("cat", ["/var/log/public-pattern"]), call("head", ["-n", "1"])];
  const requests = [
    { request: hostnameCall, command: "exec hostname '-s'" },
    {
      request: call("_pipeline", stages),
      command: "cat -- '/var/log/public-pattern' 2>/dev/null | head '-n' '1' 2>/dev/null",
    },
    {
      request: call("grep", ["-F", host, "/var/log/app.log"]),
      command: `grep '-F' -- "$(hostname '-s' 2>/dev/null)" '/var/log/app.log' 2>/dev/null`,
    },
    {
      request: call("grep", [
        "-o",
        "user_id=[0-9]\\+",
        { _concat: ["/var/log/", host, { _raw: "/app.log" }] },
      ]),
      command: `grep '-o' -- 'user_id=[0-9]\\+' '/var/log/'"$(hostname '-s' 2>/dev/null)"'/app.log' 2>/dev/null`,
    },
    {
      request: call("grep", [
        "-F",
        { _substitution: call("_pipeline", stages) },
        "/var/log/app.log",
      ]),
      command: `grep '-F' -- "$(cat -- '/var/log/public-pattern' 2>/dev/null | head '-n' '1' 2>/dev/null)" '/var/log/app.log' 2>/dev/null`,
    },
  ];
  async function executePublic(index: string, request: ReturnType<typeof call>, spawn: SshSpawn) {
    const invokeTool = createToolInvoker(
      catalog,
      async (_scope, action) => {
        expect(action.preparedCommand).toBeDefined();
        return {
          status: (await startReadCommand(target, action.preparedCommand!, { spawn })).status,
        };
      },
      { session },
    );
    const tools = createDiagnosticCatalog({ session, catalog, invokeTool });
    const { toolId, revision, args } = request;
    const result = await handleToolCall(
      tools,
      {
        profileId: "fixture",
        scope: session.scope(scope.chatId),
        threadId: "thread",
        turnId: "turn",
      },
      index,
      { tool: "execute_tool", toolId, revision, args: { target: target.alias, args } },
      { current: () => true, subscribe: () => () => {} },
    );
    return JSON.parse(
      ("response" in result ? result.response : result).contentItems[0]!.text,
    ) as object;
  }
  const sent: string[] = [];
  for (const [index, { request, command }] of requests.entries()) {
    const prepared = prepareCall(request, String(index));
    assertPrepared(prepared);
    const { child, spawn } = transport();
    spawn.mockImplementation(() => {
      queueMicrotask(() => {
        child.stdout.end(index === 0 ? "fixture\n" : "");
        child.stderr.end();
        child.emit("close", 0, null);
      });
      return child;
    });
    const result =
      index === 1
        ? await executePublic(String(index), request, spawn)
        : await startReadCommand(target, prepared, { spawn });
    expect(result).toMatchObject({ status: "ok" });
    expect(spawn).toHaveBeenCalledTimes(1);
    const actual = spawn.mock.calls[0]?.[1].at(-1);
    expect(actual).toBe(command);
    sent.push(actual!);
  }
  expect(sent[2]).toContain(`"$(${sent[0]!.slice("exec ".length)} 2>/dev/null)"`);
  expect(sent[4]).toContain(`"$(${sent[1]})"`);

  const { spawn } = transport();
  const forbidden = await executePublic(
    "forbidden",
    call("grep", ["-F", { _substitution: call("hostname", ["-z"]) }, "/var/log/app.log"]),
    spawn,
  );
  expect(forbidden).toMatchObject({
    status: "denied",
    code: "INVALID",
    reason: expect.stringContaining("hostname"),
  });
  expect(spawn).not.toHaveBeenCalled();
});

test("rejects unsupported compositions and stale commands before transport", () => {
  const { session, call, prepareCall } = commandFixture(cat, head, hostname, ps, sort);
  onTestFinished(() => session.close());
  const host = { _substitution: call("hostname", []) };
  const read = call("cat", ["/fixture/file"]);
  const pipeline = call("_pipeline", [read, call("head", ["-n", "1"])]);
  for (const [index, denied] of [
    call("_pipeline", [call("hostname", ["-I"]), call("head", ["-n", "1"])]),
    call("_pipeline", [read, call("sort", ["-u"])]),
    call("cat", [host]),
    call("ps", ["-p", host]),
    call("head", ["-n", host, "/fixture/file"]),
  ].entries()) {
    expect(prepareCall(denied, `invalid-${index}`)).toMatchObject({
      status: "denied",
      code: "INVALID",
    });
  }
  for (const [index, stale] of [
    { ...pipeline, revision: "2" },
    {
      ...pipeline,
      args: [{ ...read, revision: `stale-${read.revision}` }, pipeline.args[1]],
    },
  ].entries()) {
    expect(prepareCall(stale, `stale-${index}`)).toMatchObject({
      status: "denied",
      code: "STALE",
    });
  }
});

test.each(["/var/log/*.log", "/file with space*", "/bad[9-0]", "/file[", "/first\nsecond"])(
  "rejects invalid raw mask %j during command preparation",
  (raw) => {
    const { session, prepare } = commandFixture(ls);
    onTestFinished(() => session.close());
    expect(prepare([{ _raw: raw }])).toMatchObject({ status: "denied", code: "INVALID" });
  },
);

test("a checked command cannot start after the chat revokes its target", async () => {
  const { session, prepare } = commandFixture(ls);
  onTestFinished(() => session.close());
  const prepared = prepare(["/fixture"]);
  assertPrepared(prepared);
  session.setServers(prepared.scope.chatId, []);
  const { spawn } = transport();
  expect(await startReadCommand(target, prepared, { spawn })).toEqual({
    status: "notSent",
    reason: "CANCELLED",
  });
  expect(spawn).not.toHaveBeenCalled();
});

test.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  "checked SSH stages use only their own sudo setting (System %s, Docker %s)",
  async (system, docker) => {
    const imported = { status: "ready", targets: [target], revision: 1 } as const;
    const session = createSession(imported, "ssh-output", undefined, {
      grants: [{ ...target, system, docker }],
      save: () => {},
      resolve: async () => target,
      report: () => {},
    });
    onTestFinished(() => session.close());
    const { prepareCall, call, catalog, scope } = checkedFixture(
      session,
      ps,
      dockerPs,
      dockerExec,
      ls,
      cat,
      head,
      hostname,
      grep,
    );
    const elevated = (enabled: boolean) => (enabled ? "sudo -n -k -- " : "");
    const host = { _substitution: call("hostname", []) };
    const container = call("docker-exec", ["same-name", call("cat", ["/fixture/content"])], docker);
    for (const [request, expected] of [
      [call("ps", ["-e"], system), `exec ${elevated(system)}ps '-e'`],
      [call("docker-ps", [], docker), `exec ${elevated(docker)}docker ps`],
      [
        call("_pipeline", [container, call("grep", ["-F", "marker"])]),
        `${elevated(docker)}docker exec -- 'same-name' cat -- '/fixture/content' 2>/dev/null | grep '-F' -- 'marker' 2>/dev/null`,
      ],
      [
        call("_pipeline", [
          call("ls", [{ _concat: ["/fixture/", host] }], system),
          call("head", ["-n", "1"]),
        ]),
        `${elevated(system)}ls -- '/fixture/'"$(hostname 2>/dev/null)" 2>/dev/null | head '-n' '1' 2>/dev/null`,
      ],
    ] as const satisfies readonly (readonly [ReturnType<typeof call>, string])[]) {
      const prepared = prepareCall(request, request.toolId + expected);
      assertPrepared(prepared);
      expect(checkedCommand(prepared)).toBe(expected);
    }

    if (!docker || !system) return;
    for (const [index, blocked] of [
      call("hostname", [], true),
      call("_pipeline", [call("ps", ["-e"]), call("head", ["-n", "1"], true)]),
      call("ls", [{ _concat: ["/fixture/", { _substitution: call("hostname", [], true) }] }]),
    ].entries())
      expect(prepareCall(blocked, `blocked-${index}`)).toMatchObject({
        code: "INVALID",
        reason: expect.stringContaining("sudo"),
      });
    const plainFile = prepareCall(call("cat", ["/fixture/content"]), "plain-file");
    assertPrepared(plainFile);
    expect(checkedCommand(plainFile)).toBe("exec cat -- '/fixture/content'");

    const invoke = createToolInvoker(catalog, vi.fn(), { session });
    const tools = createDiagnosticCatalog({ session, catalog, invokeTool: invoke });
    const action = session.actionScope(scope, [target.alias])!;
    const oldDocker = tools.dockerContext!(scope);
    expect(oldDocker.settings).toEqual([
      { alias: target.alias, system: true, docker: true, dockerRevision: 0 },
    ]);
    const added = session.openChat("Add server during turn");
    const addedScope = session.contextScope(added);
    const beforeSelection = tools.dockerContext!(addedScope);
    session.setServers(added, [target.id], session.snapshot().revision);
    expect(beforeSelection.current(target.id)).toBe(false);
    expect(tools.dockerContext!(addedScope).current(target.id)).toBe(true);
    const oldRoute = session.bindContainerRoute(action, target.id, "same-engine-route")!;
    const decision = session.requestContainer(action, target.id, "same-name", undefined, oldRoute);
    session.decideContainer(session.snapshot().chats[0]!.containerRequests[0]!.requestId, true);
    expect(await decision).toBe(true);
    await session.applyServers(
      {
        chatId: scope.chatId,
        serverIds: [target.id],
        sudo: [{ id: target.id, system, docker: false }],
        revision: session.snapshot().revision,
        importRevision: imported.revision,
      },
      () => true,
    );
    expect(session.containerDecisions(action, target.id, oldRoute).size).toBe(0);
    expect(session.bindContainerRoute(action, target.id, "same-engine-route")).not.toBe(oldRoute);
    const reply = await tools.invokeTool(
      action,
      {
        ...container,
        args: { target: target.alias, args: container.args },
        key: {
          profileId: "fixture",
          sessionId: scope.sessionId,
          chatId: scope.chatId,
          dialogId: "thread",
          turnId: "turn",
          callId: "old-engine",
        },
      },
      { dockerCurrent: oldDocker.current },
    );
    expect(reply).toMatchObject({
      status: "denied",
      reason: expect.stringContaining("container identity"),
    });
  },
);

test("sudo revocation in another chat cancels pending checked commands and preserves an active send", async () => {
  const imported = { status: "ready", targets: [target], revision: 1 } as const;
  const session = createSession(imported, "ssh-output", undefined, {
    grants: [{ ...target, system: true, docker: false }],
    save: () => {},
    resolve: async () => target,
    report: () => {},
  });
  onTestFinished(() => session.close());
  const { prepare, prepareCall, call } = checkedFixture(session, ls, hostname, du);
  const other = session.openChat("Settings");
  const pending = prepare(["/fixture"]);
  const active = prepareCall(call("ls", ["/fixture"], true), "running");
  const ordinary = prepareCall(call("hostname", []), "ordinary");
  assertPrepared(pending);
  assertPrepared(active);
  assertPrepared(ordinary);
  const { child, kill, spawn } = transport();
  const observed: PinnedTarget = {
    ...target,
    terminal: (kind, at) => session.terminal.begin(active.scope, target.id, kind, at),
  };
  const result = startReadCommand(observed, active, { spawn });
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
  expect(spawn.mock.calls[0]?.[1].at(-1)).toBe("exec sudo -n -k -- ls -- '/fixture'");
  child.stdout.write("fixture\n");
  await session.applyServers(
    {
      chatId: other,
      serverIds: [],
      sudo: [{ id: target.id, system: false, docker: false }],
      revision: session.snapshot().revision,
      importRevision: imported.revision,
    },
    () => true,
  );
  expect(pending.claim()).toBe(false);
  expect(prepare(["/fixture"])).toMatchObject({ status: "denied" });
  expect(ordinary.guard.current()).toBe(true);
  expect(active.guard.afterStart?.()).toBe(true);
  expect(kill).not.toHaveBeenCalled();
  child.stdout.end();
  child.stderr.end();
  child.emit("close", 0, null);
  expect(await result).toMatchObject({ status: "ok", stdout: { value: "fixture\n" } });
  const page = session.terminal.read({
    sessionId: active.scope.sessionId,
    chatId: active.scope.chatId,
    serverId: target.id,
    operationId: null,
    after: 0,
  });
  expect(page?.entries.map(({ event }) => event)).toContainEqual(
    expect.objectContaining({
      kind: "sent",
      dispatch: { kind: "ssh", command: spawn.mock.calls[0]?.[1].at(-1) },
    }),
  );

  await session.applyServers(
    {
      chatId: other,
      serverIds: [],
      sudo: [{ id: target.id, system: true, docker: false }],
      revision: session.snapshot().revision,
      importRevision: imported.revision,
    },
    () => true,
  );
  expect(pending.claim()).toBe(false);
  const awaitingSend = prepareCall(call("du", ["-xs", "/fixture"], true), "route-change");
  assertPrepared(awaitingSend);
  const changedRoute = {
    ...target,
    refresh: async () => session.verifySudoRoute(target.id, { ...target, port: 2200 }),
  };
  const blocked = transport();
  const reserveWalk = vi.fn(() => () => {});
  expect(
    await startReadCommand(changedRoute, awaitingSend, { spawn: blocked.spawn, reserveWalk }),
  ).toEqual({
    status: "notSent",
    reason: "PERMISSION",
  });
  expect(blocked.spawn).not.toHaveBeenCalled();
  expect(reserveWalk).not.toHaveBeenCalled();
});

test.each<{ name: string; plan: Plan }>([
  { name: "another target", plan: { ...tail, action: { ...action, targetIds: ["server-2"] } } },
  {
    name: "a different approved command",
    plan: { ...validTail, sshCommand: { text: "hostname", matches: [] } },
  },
  { name: "another route", plan: { ...validTail, routeFingerprint: "other-route" } },
  {
    name: "an extra parameter",
    plan: {
      ...tail,
      action: {
        ...action,
        command: {
          ...action.command,
          parameters: { ...action.command.parameters, extra: true },
        },
      },
    },
  },
  {
    name: "a missing argument separator",
    plan: {
      ...tail,
      action: {
        ...action,
        command: {
          ...action.command,
          template: {
            ...action.command.template,
            args: ["-n", action.command.template.args[1], action.command.template.args[3]],
          },
        },
      },
    },
  },
])("startCommand refuses $name before launch", async ({ plan }) => {
  const spawn = vi.fn(() => {
    throw new Error("Unexpected launch");
  });
  const diagnostics = await prepareSshDiagnostics();
  expect(await startCommand(target, plan, { spawn, diagnostics })).toEqual({ status: "notSent" });
  expect(spawn).not.toHaveBeenCalled();
  expect(diagnostics.fd).toBe(-1);
});

test.each([
  ["private", "private"],
  ["agent", "public"],
] as const)("startCommand labels both streams for %s delivery", async (delivery, source) => {
  const { child, spawn } = transport();
  const diagnostics = await prepareSshDiagnostics();
  const result = startCommand(target, { ...validTail, delivery }, { spawn, diagnostics });
  child.stdout.end("latest log\n");
  child.stderr.end("test diagnostic\n");
  child.emit("close", 0, null);

  expect(await result).toEqual({
    status: "ok",
    code: 0,
    stdout: { value: "latest log\n", sources: [source] },
    stderr: { value: "test diagnostic\n", sources: [source] },
  });
  expect(diagnostics.fd).toBe(-1);
});

test("free command checks authorization again after refreshing the pinned route", async () => {
  const { spawn } = transport();
  const diagnostics = await prepareSshDiagnostics();
  const refresh = Promise.withResolvers<boolean>();
  const current = vi.fn(() => true);
  const plan = {
    ...validTail,
    effect: "unknown",
    action: { ...action, resources: [], command: { kind: "text", text: "hostname" } },
  } as const satisfies Plan;
  const pending = startCommand({ ...target, refresh: () => refresh.promise }, plan, {
    spawn,
    diagnostics,
    current,
  });
  current.mockReturnValue(false);
  refresh.resolve(true);
  await expect(pending).resolves.toEqual({ status: "notSent", reason: "CANCELLED" });
  expect(spawn).not.toHaveBeenCalled();
  expect(diagnostics.fd).toBe(-1);
});

test.each([
  { delivery: "agent", classify: false, stdout: "private", stderr: "private" },
  { delivery: "agent", classify: true, stdout: "public", stderr: "secret" },
  { delivery: "private", classify: true, stdout: "private", stderr: "private" },
] as const)(
  "free command classifies streams for $delivery with classifier=$classify",
  async (sample) => {
    const { child, spawn } = transport();
    const diagnostics = await prepareSshDiagnostics();
    const text = "  printf '%s' 'FiXtUrE.SSH'\nprintf 'test.PEM'  \n";
    const plan = {
      ...validTail,
      sshCommand: { text, matches: [".ssh", ".pem"] },
      delivery: sample.delivery,
      effect: "unknown",
      action: { ...action, resources: [], command: { kind: "text", text } },
    } as const satisfies Plan;
    const classifyOutput = vi.fn((_plan: Plan, stream: "stdout" | "stderr") =>
      stream === "stdout" ? (["public"] as const) : (["secret"] as const),
    );
    const pending = startCommand(target, plan, {
      spawn,
      diagnostics,
      ...(sample.classify && { classifyOutput }),
    });
    expect(spawn.mock.calls[0]?.[1].at(-1)).toBe(text);
    child.stdout.end("test stdout");
    child.stderr.end("SYNTHETIC_SECRET");
    child.emit("close", 0, null);
    expect(await pending).toMatchObject({
      status: "ok",
      stdout: { sources: [sample.stdout] },
      stderr: { sources: [sample.stderr] },
    });
    if (sample.delivery === "private") expect(classifyOutput).not.toHaveBeenCalled();
  },
);

test("revocation after exit 7 preserves the result until close", async () => {
  const { child, kill, spawn } = transport();
  const diagnostics = await prepareSshDiagnostics();
  let notify = () => {};
  const signal = {
    revoked: false,
    subscribe(listener: () => void) {
      notify = listener;
      return () => {};
    },
  };
  const plan = { ...validTail, scope: { ...validTail.scope, signal } };
  const pending = startCommand(target, plan, { spawn, diagnostics });
  child.emit("exit", 7, null);
  signal.revoked = true;
  notify();
  expect(kill).not.toHaveBeenCalled();
  expect(diagnostics.fd).not.toBe(-1);
  child.stdout.end("output");
  child.stderr.end("problem");
  child.emit("close", 7, null);
  expect(await pending).toMatchObject({
    status: "error",
    code: 7,
    stdout: { value: "output" },
    stderr: { value: "problem" },
  });
  expect(diagnostics.fd).toBe(-1);
});

test("split UTF-8 stays intact and the two streams drain before publishing exit 7", async () => {
  const { child, spawn } = transport();
  const diagnostics = await prepareSshDiagnostics();
  const result = openSsh(
    Object.freeze({ target, command: "/home/tester/fixtures/streams.sh split" }),
    diagnostics,
    spawn,
  );
  const emoji = Buffer.from("😀");
  child.stdout.write(emoji.subarray(0, 2));
  child.stderr.write("problem\n");
  child.emit("exit", 7, null);
  child.stdout.end(emoji.subarray(2));
  child.stderr.end();
  child.emit("close", 7, null);

  expect(await result).toMatchObject({
    status: "exited",
    code: 7,
    stdout: "😀",
    stderr: "problem\n",
  });
  const [file, args, options] = spawn.mock.calls[0]!;
  expect(file).toBe(target.sshPath);
  expect(args).toContain("-T");
  expect(args).not.toContain("-t");
  expect(args.slice(-2)).toEqual([target.alias, "/home/tester/fixtures/streams.sh split"]);
  expect(options.shell).toBe(false);
  expect(diagnostics.fd).toBe(-1);
});

test("overflow is reported and the combined output stays bounded", async () => {
  const { child, spawn } = transport();
  const diagnostics = await prepareSshDiagnostics();
  const result = openSsh(Object.freeze({ target, command: "streams" }), diagnostics, spawn);
  const budget = 128 * 1024;
  child.stdout.end(Buffer.alloc(budget - 1, "a"));
  child.stderr.end(Buffer.from("😀"));
  child.emit("close", 7, null);

  const reply = await result;
  expect(reply).toMatchObject({ status: "exited", code: 7, truncated: true });
  if (reply.status !== "exited") throw new Error("Expected the remote exit status");
  expect(Buffer.byteLength(reply.stdout) + Buffer.byteLength(reply.stderr)).toBeLessThanOrEqual(
    budget,
  );
  expect(reply.stderr).not.toContain("�");
  expect(diagnostics.fd).toBe(-1);
});

test("timeout requests process stop and waits for close before releasing diagnostics", async () => {
  const { child, kill, spawn } = transport();
  const diagnostics = await prepareSshDiagnostics();
  vi.useFakeTimers();
  try {
    const result = openSsh(Object.freeze({ target, command: "wait" }), diagnostics, spawn);
    const settled = vi.fn();
    const observed = result.then(settled);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(settled).not.toHaveBeenCalled();
    expect(diagnostics.fd).toBeGreaterThanOrEqual(0);
    child.stdout.end();
    child.stderr.end();
    child.emit("close", null, "SIGKILL");
    expect(await result).toMatchObject({ status: "unknown", reason: "TIMEOUT" });
    await observed;
    expect(vi.getTimerCount()).toBe(0);
    expect(diagnostics.fd).toBe(-1);
  } finally {
    vi.useRealTimers();
  }
});

test("timeout leaves no live local process", async () => {
  const diagnostics = await prepareSshDiagnostics();
  const child = spawn(
    process.execPath,
    ["-e", 'process.stdout.write("ready"); setInterval(() => {}, 1000)'],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const closed = once(child, "close");
  try {
    await once(child.stdout, "data");
    vi.useFakeTimers();
    const result = openSsh(Object.freeze({ target, command: "wait" }), diagnostics, () => child);
    await vi.advanceTimersByTimeAsync(30_000);
    await result;
    const [code, signal] = await closed;
    expect([code, signal]).toEqual([null, "SIGKILL"]);
    expect(child.pid).toBeDefined();
    expect(() => process.kill(child.pid!, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    expect(diagnostics.fd).toBe(-1);
  } finally {
    vi.useRealTimers();
    child.kill("SIGKILL");
    await closed;
    if (diagnostics.fd !== -1) await diagnostics.close();
  }
});

test("an ENOENT on the local launch port is a proven spawn failure", async () => {
  const child = new ChildProcess();
  const spawn = vi.fn(() => child);
  const diagnostics = await prepareSshDiagnostics();
  const result = openSsh(Object.freeze({ target, command: "hostname" }), diagnostics, spawn);
  child.emit("error", Object.assign(new Error("File missing"), { code: "ENOENT" }));
  child.emit("close", -2, null);
  expect(await result).toMatchObject({ status: "notStarted", code: "SPAWN" });
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(diagnostics.fd).toBe(-1);
});
