import { ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, onTestFinished, test, vi } from "vitest";
import cat from "../../plugins/cat/plugin.json";
import df from "../../plugins/df/plugin.json";
import du from "../../plugins/du/plugin.json";
import grep from "../../plugins/grep/plugin.json";
import head from "../../plugins/head/plugin.json";
import hostname from "../../plugins/hostname/plugin.json";
import ls from "../../plugins/ls/plugin.json";
import printenv from "../../plugins/printenv/plugin.json";
import ps from "../../plugins/ps/plugin.json";
import sort from "../../plugins/sort/plugin.json";
import tailUtility from "../../plugins/tail/plugin.json";
import { createCommandTurn, type PreparedCommand } from "../../src/application/agent/command-turn";
import { createCatalog } from "../../src/application/plugins/catalog";
import { createToolInvoker, createToolPreparation } from "../../src/application/plugins/invoke";
import { createSession } from "../../src/application/session";
import { parseManifest } from "../../src/contracts/plugin";
import type { Plan } from "../../src/domain/action";
import { evaluate, type Facts } from "../../src/domain/policy";
import { openSsh, prepareSshDiagnostics, type SshSpawn } from "../../src/host/ssh/client";
import { startCommand, startReadCommand } from "../../src/host/ssh/command";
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
          executable: "/usr/bin/tail",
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
        expect(command).toMatch(/^\/usr\/bin\/tail -n 1 -- /);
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

const maskCommand = [
  "exec /usr/bin/env -i LC_ALL=C /usr/bin/bash -c 'shopt -s nullglob globskipdots || exit 65",
  "args=()",
  "overflow=0",
  "append_mask() {",
  '  if (( $# == 0 )); then printf "%s\\n" "Path mask did not match any files" >&2; exit 64; fi',
  "  if (( overflow || ${#args[@]} + $# > 256 )); then overflow=1; return; fi",
  '  args+=("$@")',
  "}",
  'limit() { printf "%s\\n" "Expanded command exceeds argument limits" >&2; exit 65; }',
  "args+=('\\''-d'\\'')",
  "args+=(--)",
  "append_mask '\\''/fixture dir/'\\''[a-c]*.log",
  "if (( overflow || ${#args[@]} > 256 )); then limit; fi",
  "bytes=0",
  'for arg in "${args[@]}"; do',
  "  (( bytes += ${#arg} + 1 ))",
  "  if (( ${#arg} > 4095 || bytes > 65536 )); then limit; fi",
  "done",
  'exec /usr/bin/ls "${args[@]}"' + "'",
].join("\n");

function commandFixture(manifest: unknown, ...children: unknown[]) {
  const session = createSession([target], "ssh-output");
  const chat = session.openChat("Checked commands");
  session.setServers(chat, [target.id]);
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
        source.args[0].args[0] === "/var/run/app.pid"
          ? "public"
          : source.toolId === "hostname"
            ? "public"
            : "private",
      subscribe: () => () => {},
    },
  );
  const call = (toolId: string, args: readonly unknown[]) => ({
    toolId,
    revision: toolId === "_pipeline" ? "1" : revisions.get(toolId),
    args,
  });
  return {
    session,
    call,
    prepareCall: ({ toolId, revision, args }: ReturnType<typeof call>, callId = "call") =>
      prepare(
        callId,
        { toolId, revision, args: { target: target.alias, args } },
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
    command: "exec /usr/bin/ls '-d' -- '/fixture dir/[a-c]*.log'",
  },
  {
    name: "ls mask",
    manifest: ls,
    args: ["-d", { _concat: ["/fixture dir/", { _raw: "[a-c]*.log" }] }],
    command: maskCommand,
  },
  {
    name: "cat separate",
    manifest: cat,
    args: ["/fixture/first", "/second"],
    command: "exec /usr/bin/cat -- '/fixture/first' '/second'",
  },
  {
    name: "cat concat",
    manifest: cat,
    args: [{ _concat: ["/fixture/first", "/second"] }],
    command: "exec /usr/bin/cat -- '/fixture/first/second'",
  },
  {
    name: "grep",
    manifest: grep,
    args: ["-o", "--", "-' id=[0-9]\\+ ; > *", "/test's file"],
    command: "exec /usr/bin/grep '-o' -- '-'\\'' id=[0-9]\\+ ; > *' '/test'\\''s file'",
    code: 1,
  },
  {
    name: "head",
    manifest: head,
    args: ["-n", "20", "/fixture"],
    command: "exec /usr/bin/head '-n' '20' -- '/fixture'",
  },
  {
    name: "tail",
    manifest: tailUtility,
    args: ["-c", "12", "/fixture"],
    command: "exec /usr/bin/tail '-c' '12' -- '/fixture'",
  },
  {
    name: "ps",
    manifest: ps,
    args: ["-p", { _concat: ["12", "3"] }, "-o", "pid,comm"],
    command: "exec /usr/bin/ps '-p' '123' '-o' 'pid,comm'",
  },
  {
    name: "df",
    manifest: df,
    args: ["--output=source,size", "/fixture"],
    command: "exec /usr/bin/df '--output=source,size' -- '/fixture'",
  },
  {
    name: "du",
    manifest: du,
    args: ["-xs", "/fixture"],
    command: "exec /usr/bin/du '-xs' -- '/fixture'",
  },
  {
    name: "printenv",
    manifest: printenv,
    args: ["LANG"],
    command: "exec /usr/bin/printenv -- 'LANG'",
  },
  {
    name: "hostname default",
    manifest: hostname,
    args: [],
    command: "exec /usr/bin/hostname",
    stdout: "fixture\n",
  },
  {
    name: "hostname short",
    manifest: hostname,
    args: ["-s"],
    command: "exec /usr/bin/hostname '-s'",
    stdout: "fixture\n",
  },
  {
    name: "hostname qualified",
    manifest: hostname,
    args: ["-f"],
    command: "exec /usr/bin/hostname '-f'",
    stdout: "fixture.invalid\n",
  },
  {
    name: "hostname addresses",
    manifest: hostname,
    args: ["-II"],
    command: "exec /usr/bin/hostname '-II'",
    stdout: "192.0.2.1 2001:db8::1 \n",
  },
  {
    name: "hostname invalid address",
    manifest: hostname,
    args: ["-I"],
    command: "exec /usr/bin/hostname '-I'",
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
): asserts result is PreparedCommand {
  if (result.status !== "prepared") throw new Error(JSON.stringify(result));
}

test("maps checked compositions to exact SSH commands", async () => {
  const expected = (await readFile(new URL("../fixtures/checked-ssh.txt", import.meta.url), "utf8"))
    .trimEnd()
    .split("\n===\n");
  const { session, call, prepareCall } = commandFixture(ls, cat, head, sort, hostname, grep, ps);
  onTestFinished(() => session.close());
  const listing = call("ls", ["-lat", "/var/log"]);
  const host = { _substitution: call("hostname", []) };
  const requests = [
    listing,
    call("_pipeline", [listing, call("head", ["-n", "20"])]),
    call("_pipeline", [call("cat", ["/var/log/app.log"]), call("sort", ["-u"])]),
    call("grep", ["-F", host, "/var/log/app.log"]),
    call("grep", ["-o", "user_id=[0-9]\\+", { _concat: ["/var/log/", host, { _raw: "/*.log" }] }]),
    call("ps", [
      "-p",
      {
        _substitution: call("_pipeline", [
          call("cat", ["/var/run/app.pid"]),
          call("head", ["-n", "1"]),
        ]),
      },
    ]),
  ];
  expect(expected).toHaveLength(requests.length);
  const frames = [
    "",
    "pipeline call1 start\npipeline call1 end 0 ls=0 head=0\n",
    "pipeline call1 start\npipeline call1 end 0 cat=0 sort=0\n",
    "",
    "",
    "pipeline call2 start\npipeline call2 end 0 cat=0 head=0\n",
  ];
  for (const [index, request] of requests.entries()) {
    const prepared = prepareCall(request, String(index));
    assertPrepared(prepared);
    const { child, spawn } = transport();
    spawn.mockImplementation(() => {
      queueMicrotask(() => {
        if (index > 0) child.stderr.end(`${frames[index]}checked exit=0\n`);
        child.emit("close", 0, null);
      });
      return child;
    });
    expect(await startReadCommand(target, prepared, { spawn })).toMatchObject({ status: "ok" });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0]?.[1].at(-1)).toBe(expected[index]);
  }
  for (const [index, stderr] of [
    "checked exit=0\n",
    "pipeline call1 start\npipeline call1 end 0 ls=0\nchecked exit=0\n",
    "pipeline call1 start\npipeline call1 end 0 head=0 ls=0\nchecked exit=0\n",
  ].entries()) {
    const prepared = prepareCall(requests[1]!, `invalid-frame-${index}`);
    assertPrepared(prepared);
    const { child, spawn } = transport();
    spawn.mockImplementation(() => {
      queueMicrotask(() => {
        child.stderr.end(stderr);
        child.emit("close", 0, null);
      });
      return child;
    });
    expect(await startReadCommand(target, prepared, { spawn })).toMatchObject({
      status: "partial",
    });
  }

  const forbidden = prepareCall(
    call("grep", ["-F", { _substitution: call("hostname", ["-z"]) }, "/var/log/app.log"]),
  );
  const { child, spawn } = transport();
  spawn.mockImplementation(() => {
    queueMicrotask(() => child.emit("close", 0, null));
    return child;
  });
  if (forbidden.status === "prepared") await startReadCommand(target, forbidden, { spawn });
  expect(forbidden).toMatchObject({
    status: "denied",
    code: "INVALID",
    reason: expect.stringContaining("hostname"),
  });
  expect(spawn).not.toHaveBeenCalled();
});

test.each(["/file with space*", "/bad[9-0]", "/file[", "/first\nsecond"])(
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
  [
    "grep",
    grep,
    { path: "/path with space", pattern: "-x | >" },
    "exec /usr/bin/grep -aF -- '-x | >' '/path with space'",
    "auto",
  ],
  ["printenv", printenv, { name: "LANG" }, "exec /usr/bin/printenv -- 'LANG'", "auto"],
  ["ps", ps, {}, "exec /usr/bin/ps -eo pid,ppid,user,stat,rss,comm", "auto"],
  [
    "df",
    df,
    { path: "/path with space" },
    "exec /usr/bin/df -B1 --output=source,size,used,avail,pcent,itotal,iused,iavail,ipcent,target -- '/path with space'",
    "auto",
  ],
  [
    "du",
    du,
    { path: "/path; echo test" },
    "exec /usr/bin/du -x -B1 --max-depth=1 -- '/path; echo test'",
    "auto",
  ],
] as const)(
  "maps %s model input to a fixed SSH command",
  async (_id, manifest, parameters, command, verdict) => {
    const catalog = createCatalog(parseManifest);
    const tool = catalog.registerStock(manifest, "fixture");
    const scope = validTail.scope;
    const facts: Facts = {
      targetIds: new Set([target.id]),
      grants: { serverIds: new Set([target.id]), containerDecisions: new Map() },
      resourceAccess: () => "deny",
      isTemplateAllowed: () => true,
    };
    const prepare = createToolPreparation(catalog, {
      resolveTarget: (alias) => (alias === target.alias ? target : undefined),
      facts: () => facts,
    });
    const { child, spawn } = transport();
    const execute = vi.fn<Parameters<typeof createToolInvoker>[1]>(async (owner, request) => {
      const { plan } = await prepare(owner, request, false);
      expect(evaluate(plan, facts)).toBe(verdict);
      const diagnostics = await prepareSshDiagnostics();
      const result = startCommand(target, plan, { spawn, diagnostics });
      child.stdout.end(manifest.id === "grep" ? "" : "sample\n");
      child.stderr.end();
      child.emit("close", manifest.id === "grep" ? 1 : 0, null);
      const outcome = await result;
      expect(outcome.status).toBe("ok");
      if (outcome.status === "ok") {
        expect(outcome.stdout?.sources).toEqual([
          manifest.id === "printenv" || manifest.id === "grep" ? "private" : "public",
        ]);
      }
      return { status: "ok" };
    });
    const invoke = createToolInvoker(catalog, execute);
    const call = {
      key: { ...scope, profileId: "fixture", dialogId: "dialog", turnId: "turn", callId: "call" },
      toolId: tool.id,
      revision: tool.revision,
      args: { target: target.alias, ...parameters },
    };
    if (manifest.id === "printenv") {
      expect(await invoke(scope, call)).toMatchObject({ code: "DENIED" });
      expect(
        await invoke(
          scope,
          {
            ...call,
            args: { target: target.alias, name: "--help" },
          },
          { diagnostic: true },
        ),
      ).toMatchObject({ code: "INVALID" });
      expect(execute).not.toHaveBeenCalled();
    }
    if (manifest.id === "grep") {
      expect(
        await invoke(scope, { ...call, args: { ...call.args, path: "relative.log" } }),
      ).toMatchObject({ code: "INVALID" });
      expect(execute).not.toHaveBeenCalled();
    }
    expect(await invoke(scope, call, { diagnostic: true })).toEqual({ status: "ok" });
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn.mock.calls[0]?.[1].at(-1)).toBe(command);
  },
);

test.each<{ name: string; plan: Plan }>([
  { name: "another target", plan: { ...tail, action: { ...action, targetIds: ["server-2"] } } },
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

test.each([
  { delivery: "agent", classify: false, stdout: "private", stderr: "private" },
  { delivery: "agent", classify: true, stdout: "public", stderr: "secret" },
  { delivery: "private", classify: true, stdout: "private", stderr: "private" },
] as const)(
  "free command classifies streams for $delivery with classifier=$classify",
  async (sample) => {
    const { child, spawn } = transport();
    const diagnostics = await prepareSshDiagnostics();
    const plan = {
      ...validTail,
      delivery: sample.delivery,
      effect: "unknown",
      action: { ...action, resources: [], command: { kind: "text", text: "/usr/bin/whoami" } },
    } as const satisfies Plan;
    const classifyOutput = vi.fn((_plan: Plan, stream: "stdout" | "stderr") =>
      stream === "stdout" ? (["public"] as const) : (["secret"] as const),
    );
    const pending = startCommand(target, plan, {
      spawn,
      diagnostics,
      ...(sample.classify && { classifyOutput }),
    });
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
