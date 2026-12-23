import assert from "node:assert/strict";
import { ChildProcess, spawn } from "node:child_process";
import { appendFile, chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ApprovalPrompt, Decision } from "../../src/contracts/approval";
import type { Resource } from "../../src/domain/action";

// The integration runner uses node:test, while application imports omit the extension.
const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    return nextResolve(
      /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier) ? `${specifier}.ts` : specifier,
      context,
    );
  },
});
const [
  { createExecution },
  { createToolInvoker },
  { createCatalog },
  { createSession },
  { parseManifest },
  { createApproval },
  { evaluate },
  { openAudit },
  { createSshCommands },
] = await Promise.all([
  import("../../src/application/execute"),
  import("../../src/application/plugins/invoke"),
  import("../../src/application/plugins/catalog"),
  import("../../src/application/session"),
  import("../../src/contracts/plugin"),
  import("../../src/application/approval"),
  import("../../src/domain/policy"),
  import("../../src/host/audit/jsonl"),
  import("../../src/host/ssh/hostname"),
]).finally(() => hook.deregister());

const target = { id: "server-1", alias: "test-prod" };
const live = process.env.SD_SSH_READY === "ssh-exec";
const fixtures = "/home/tester/fixtures";
const workRoot = "/home/tester/work";
const testIdentity = "00000000-0000-4000-8000-000000000001:1 1:2:1,1:2:2,1:2:3,1:2:4 1:2:5";

function readArguments(path: string) {
  return ` -- '${path}' '${workRoot}' 'explicit' ''`;
}
const publicText = (value: string) => ({ value, sources: ["public"] as const });

async function fixture(
  testContext: TestContext,
  launch: NonNullable<Parameters<typeof createSshCommands>[0]["spawn"]>,
  command = "/usr/bin/hostname",
  options: {
    decide?: (
      prompt: ApprovalPrompt,
      count: number,
      edit: (command: string) => Decision,
    ) => Decision;
    readPath?: string;
    publicCommands?: readonly string[];
    permissionCommand?: string;
    live?: boolean;
  } = {},
) {
  const directory = await mkdtemp("/tmp/ssh-exec-");
  const session = createSession([target], "ssh-exec");
  testContext.after(async () => {
    await session.close();
    await rm(directory, { recursive: true, force: true });
  });
  const chat = session.openChat("SSH");
  session.setServers(chat, [target.id]);
  const scope = session.scope(chat);
  const facts = () => ({
    targetIds: new Set([target.id]),
    grants: {
      serverIds: new Set(session.snapshot().chats.find(({ id }) => id === chat)?.serverIds),
      containerDecisions: new Map(),
    },
    resourceAccess: (resource: Resource) =>
      resource.kind === "file" &&
      resource.access === "read" &&
      resource.targetId === target.id &&
      resource.path === options.readPath
        ? ("allow" as const)
        : ("deny" as const),
    isTemplateAllowed: () => false,
  });
  const catalog = createCatalog(parseManifest);
  const manifest: unknown = JSON.parse(
    await readFile(new URL("../../plugins/ssh-command/plugin.json", import.meta.url), "utf8"),
  );
  const registered = catalog.register(manifest);
  if (registered.code !== "OK") assert.fail(registered.message);
  const { id: toolId, revision } = registered.tool;
  const toolInput = (text: string, stdin?: string) => ({
    toolId,
    revision,
    args: { target: target.alias, command: text, ...(stdin !== undefined && { stdin }) },
  });
  const prompts: ApprovalPrompt[] = [];
  const approval = createApproval({
    current: (scope) => session.current(scope),
    binding: (plan) => ({ documentId: 1, routeRevision: plan.scope.generation }),
    evaluate: (plan) => evaluate(plan, facts()),
    revise: () => undefined,
    publish(prompt) {
      prompts.push(prompt);
      approval.decide(
        prompt.id,
        options.decide?.(prompt, prompts.length, (text) => ({
          kind: "edit",
          input: toolInput(text),
        })) ?? { kind: "allow" },
      );
    },
    maxPending: 2,
    timeoutMs: 2000,
  });
  const audit = await openAudit(directory, {
    sessionId: scope.sessionId,
    now: Date.now,
    maxValueBytes: 1024,
    describe: ({ action }) => ({
      chat: "SSH",
      target: target.alias,
      ...(action.kind === "ssh" && {
        ...(action.command.kind === "text"
          ? {
              text: {
                value: action.command.text,
                sources: ["/usr/bin/hostname", "/usr/bin/whoami"].includes(action.command.text)
                  ? ["public"]
                  : ["private"],
              },
              ...(action.command.stdin !== undefined && {
                stdin: { value: action.command.stdin, sources: ["private"] },
              }),
            }
          : action.command.kind === "template"
            ? { text: publicText(action.command.template.executable) }
            : {}),
      }),
    }),
  });
  const attempts: string[] = [];
  const probes: string[] = [];
  if (!options.live) {
    const config = [
      `Host ${target.alias}`,
      "HostName server-1.invalid",
      "User tester",
      `IdentityFile ${directory}/identity`,
      `UserKnownHostsFile ${directory}/known_hosts`,
    ].join("\n");
    await Promise.all([
      writeFile(join(directory, "config"), config + "\n", { mode: 0o600 }),
      writeFile(join(directory, "identity"), "fixture identity\n", { mode: 0o600 }),
      writeFile(join(directory, "known_hosts"), "fixture trust\n", { mode: 0o600 }),
    ]);
  }
  const ssh = createSshCommands({
    session,
    catalog,
    facts,
    readBoundary(id, path) {
      if (id !== target.id || path !== options.readPath || !path.startsWith(`${workRoot}/`)) {
        return undefined;
      }
      return { targetId: id, namespace: { kind: "host", id }, root: workRoot, exclusions: [] };
    },
    profile: {
      directory: options.live ? "/home/node/.ssh" : directory,
      configFile: "config",
      targets: [target],
    },
    sshPath: options.live ? "/usr/bin/ssh" : "/usr/bin/true",
    ...(!options.live && {
      async readConfig(_file: string, args: readonly string[]) {
        const profilePath = args[args.indexOf("-F") + 1];
        assert.ok(args.includes("-G") && args.includes("-F") && profilePath);
        const config = await readFile(profilePath, "utf8");
        const identity = /^identityfile (.+)$/im.exec(config)?.[1];
        const knownHosts = /^userknownhostsfile (.+)$/im.exec(config)?.[1];
        assert.ok(identity && knownHosts);
        return `host ${target.alias}
hostname server-1.invalid
user tester
port 2222
identityfile ${identity}
userknownhostsfile ${knownHosts}
globalknownhostsfile /dev/null
hostkeyalias server-1
identitiesonly yes
identityagent none
batchmode yes
stricthostkeychecking true
updatehostkeys false
`;
      },
    }),
    ...(options.publicCommands && {
      classifyOutput: ({ action }) =>
        action.kind === "ssh" &&
        action.command.kind === "text" &&
        options.publicCommands?.includes(action.command.text)
          ? ["public"]
          : ["private"],
    }),
    classifyExit: ({ action }, code) =>
      code === 1 &&
      action.kind === "ssh" &&
      action.command.kind === "text" &&
      action.command.text === options.permissionCommand
        ? "PERMISSION"
        : undefined,
    spawn(file, args, spawnOptions) {
      assert.equal(spawnOptions.shell, false);
      assert.ok(args.includes("-T"));
      const sent = args.at(-1);
      assert.ok(sent);
      if (sent.startsWith("exec /usr/bin/env -i LC_ALL=C /usr/bin/perl -e ")) {
        const path = options.readPath;
        assert.ok(path, "Unexpected SSH resource operation");
        const boundaryArgs = readArguments(path);
        if (sent.endsWith(boundaryArgs)) {
          probes.push(path);
          if (options.live) return launch(file, args, spawnOptions);
          const child = channel();
          queueMicrotask(() => finish(child, 0, `${testIdentity}\n`));
          return child;
        }
        assert.ok(sent.includes(`${boundaryArgs} '`), "Expected a read bound to the fixture path");
        const child = launch(file, args, spawnOptions);
        if (child.pid !== undefined) attempts.push(`/usr/bin/cat ${path}`);
        return child;
      }

      const child = launch(file, args, spawnOptions);
      if (child.pid !== undefined) attempts.push(sent);
      return child;
    },
  });
  const execute = createExecution({
    ...ssh,
    session,
    audit,
    approval,
    maxPending: 2,
    authorizeReplay: (caller, key) =>
      caller.sessionId === key.sessionId && caller.chatId === key.chatId,
  });
  const invoke = createToolInvoker(catalog, execute);
  const invokeTool = (callId: string, text = command, stdin?: string) =>
    invoke(scope, {
      key: {
        profileId: "ssh-exec",
        sessionId: scope.sessionId,
        chatId: chat,
        dialogId: "ssh-exec",
        turnId: "turn-1",
        callId,
      },
      ...toolInput(text, stdin),
    });
  return { directory, audit, attempts, probes, prompts, invokeTool };
}

function channel() {
  return Object.assign(new ChildProcess(), {
    pid: 1,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
}

function finish(child: ReturnType<typeof channel>, code: number | null, stdout = "", stderr = "") {
  child.stdout.end(stdout);
  child.stderr.end(stderr);
  child.emit("close", code, code === null ? "SIGKILL" : null);
}

await test(
  "drop after durable append on the substituted transport",
  { timeout: 5000 },
  async (t) => {
    const started = Promise.withResolvers<ReturnType<typeof channel>>();
    let journalPath: string;
    const marker = "t14-durable-marker";
    const readPath = `${workRoot}/${marker}`;
    const verify = `/usr/bin/cat ${readPath}`;
    const run = await fixture(
      t,
      (_file, args) => {
        const child = channel();
        if (args.at(-1)?.endsWith(`${readArguments(readPath)} '${testIdentity}'`)) {
          readFile(journalPath, "utf8").then(
            (text) => finish(child, 0, text),
            () => finish(child, 1),
          );
        } else {
          assert.equal(args.at(-1), `${fixtures}/append-wait.sh ${marker} marker`);
          appendFile(journalPath, `${marker}\n`).then(
            () => started.resolve(child),
            (error: unknown) => started.reject(error),
          );
        }
        return child;
      },
      "/home/tester/fixtures/append-wait.sh t14-durable-marker marker",
      { readPath, publicCommands: [verify] },
    );
    journalPath = join(run.directory, "marker");
    const pending = run.invokeTool(marker);
    const child = await started.promise;
    assert.equal(await readFile(journalPath, "utf8"), `${marker}\n`);
    finish(child, null);
    assert.deepEqual(await pending, { status: "unknown", reason: "STATUS_LOST" });
    assert.deepEqual(await run.invokeTool(marker), { status: "unknown" });
    assert.equal(run.attempts.length, 1);
    assert.equal((await run.audit.entries({})).length, 1);

    assert.equal(
      (await run.invokeTool("forbidden-read", "/usr/bin/cat /home/tester/work/other")).status,
      "denied",
    );
    assert.deepEqual(run.probes, []);
    const verified = await run.invokeTool("verify", verify);
    assert.deepEqual(run.probes, [readPath, readPath]);
    assert.deepEqual(run.attempts, [`${fixtures}/append-wait.sh ${marker} marker`, verify]);
    const prompt = run.prompts.at(-1);
    assert.equal(prompt?.effect, "read");
    assert.ok(prompt.warning);
    assert.deepEqual(prompt.action.resources, [
      { kind: "file", access: "read", targetId: target.id, path: readPath },
    ]);
    assert.equal(verified.status, "ok");
    assert.ok("output" in verified);
    assert.equal(verified.output?.stdout?.value, `${marker}\n`);
    const entries = await run.audit.entries({});
    const lost = entries.find(({ status }) => status === "unknown");
    const read = entries.find(({ status }) => status === "ok");
    assert.ok(lost && read);
    assert.ok(read.seq > lost.seq);
    assert.equal(await readFile(journalPath, "utf8"), `${marker}\n`);
  },
);

await test("a remote SSH-looking stderr and exit 255 leave the write unknown", async (t) => {
  const marker = "t14-ambiguous-marker";
  let journalPath: string;
  const run = await fixture(
    t,
    () => {
      const child = channel();
      appendFile(journalPath, `${marker}\n`).then(
        () => finish(child, 255, "", "tester@server-1.invalid: Permission denied (publickey).\n"),
        () => finish(child, 1),
      );
      return child;
    },
    "/home/tester/fixtures/append-wait.sh t14-ambiguous-marker marker",
  );
  journalPath = join(run.directory, "marker");
  assert.deepEqual(await run.invokeTool(marker), { status: "unknown", reason: "STATUS_LOST" });
  assert.deepEqual(await run.invokeTool(marker), { status: "unknown" });
  assert.equal(await readFile(journalPath, "utf8"), `${marker}\n`);
  assert.equal(run.attempts.length, 1);
  const [entry, ...rest] = await run.audit.entries({});
  assert.equal(entry?.status, "unknown");
  assert.equal(entry?.stderr, undefined);
  assert.deepEqual(rest, []);
});

await test(
  "a started command times out with TIMEOUT and replays only unknown",
  { timeout: 5000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const started = Promise.withResolvers<void>();
    const run = await fixture(
      t,
      () => {
        const child = channel();
        t.mock.method(child, "kill", (signal: NodeJS.Signals) => {
          assert.equal(signal, "SIGKILL");
          queueMicrotask(() => finish(child, null));
          return true;
        });
        started.resolve();
        return child;
      },
      `${fixtures}/append-wait.sh timeout marker`,
    );
    const pending = run.invokeTool("timeout");
    await Promise.race([
      started.promise,
      pending.then(() => assert.fail("The command settled before the transport started")),
    ]);
    t.mock.timers.tick(30_000);
    assert.deepEqual(await pending, { status: "unknown", reason: "TIMEOUT" });
    assert.deepEqual(await run.invokeTool("timeout"), { status: "unknown" });
    assert.equal(run.attempts.length, 1);
    assert.equal((await run.audit.entries({}))[0]?.status, "unknown");
  },
);

await test("editing hostname to whoami executes and records only the approved revision", async (t) => {
  const run = await fixture(
    t,
    (_file, args) => {
      assert.equal(args.at(-1), "/usr/bin/whoami");
      const child = channel();
      queueMicrotask(() => finish(child, 0, "tester\n"));
      return child;
    },
    undefined,
    {
      decide: (_prompt, count, edit) => (count === 1 ? edit("/usr/bin/whoami") : { kind: "allow" }),
    },
  );
  const reply = await run.invokeTool("edit");
  assert.equal(reply.status, "ok");
  assert.ok("action" in reply && reply.action?.edited);
  assert.deepEqual(run.attempts, ["/usr/bin/whoami"]);
  assert.equal(run.prompts.length, 2);
  assert.notEqual(run.prompts[0]?.id, run.prompts[1]?.id);
  assert.equal((await run.audit.entries({}))[0]?.text, "/usr/bin/whoami");
});

await test("denial starts nothing", async (t) => {
  const run = await fixture(t, () => assert.fail("Unexpected launch"), undefined, {
    decide: () => ({ kind: "deny" }),
  });
  assert.deepEqual(await run.invokeTool("denied"), { status: "denied" });
  assert.deepEqual(run.attempts, []);
  assert.deepEqual(await run.audit.entries({}), []);
});

await test("a new call of the same script warns again and runs only if allowed", async (t) => {
  const run = await fixture(
    t,
    () => {
      const child = channel();
      queueMicrotask(() => finish(child, 0));
      return child;
    },
    "/home/tester/fixtures/repeat.sh",
    { decide: (_prompt, count) => (count === 1 ? { kind: "allow" } : { kind: "deny" }) },
  );
  assert.equal((await run.invokeTool("first")).status, "ok");
  assert.deepEqual(await run.invokeTool("second"), { status: "denied" });
  assert.equal(run.prompts.filter(({ warning }) => warning).length, 2);
  assert.deepEqual(run.attempts, ["/home/tester/fixtures/repeat.sh"]);
});

await test("a started program can return an OS permission error", async (t) => {
  let path: string;
  const command = "/home/tester/fixtures/append-wait.sh denied root-only";
  const run = await fixture(
    t,
    () =>
      spawn(
        process.execPath,
        [
          "-e",
          `try {
        require("node:fs").appendFileSync(process.argv[1], "unexpected");
      } catch (error) {
        if (error.code !== "EACCES") throw error;
        process.stderr.write("write failed");
        process.exitCode = 1;
      }`,
          path,
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      ),
    command,
    { publicCommands: [command], permissionCommand: command },
  );
  path = join(run.directory, "protected");
  await writeFile(path, "protected\n", { mode: 0o400 });
  const reply = await run.invokeTool("os-denied");
  assert.equal(reply.status, "error");
  assert.ok("output" in reply);
  assert.equal(reply.output?.code, 1);
  assert.equal(reply.output?.stderr?.value, "write failed");
  assert.equal(reply.reason, "PERMISSION");
  assert.equal(run.attempts.length, 1);
  assert.equal((await run.audit.entries({}))[0]?.status, "error");
  await chmod(path, 0o600);
  assert.equal(await readFile(path, "utf8"), "protected\n");
});

await test("approval leaves unclassified command input and both streams private", async (t) => {
  const secret = "SYNTHETIC_SECRET";
  const command = `/usr/bin/printf '${secret}'`;
  const stdin = `${secret}:stdin\n`;
  const received = Promise.withResolvers<string>();
  const run = await fixture(
    t,
    (_file, _args, options) => {
      assert.deepEqual(options.stdio, ["pipe", "pipe", "pipe"]);
      const child = Object.assign(channel(), { stdin: new PassThrough() });
      let input = "";
      child.stdin.setEncoding("utf8").on("data", (chunk: string) => {
        input += chunk;
      });
      child.stdin.on("end", () => {
        received.resolve(input);
        finish(child, 0, `${secret}:stdout\n`, `${secret}:stderr\n`);
      });
      return child;
    },
    command,
  );
  const reply = await run.invokeTool("private", command, stdin);
  assert.deepEqual(reply, { status: "ok" });
  assert.deepEqual(run.attempts, [command]);
  assert.equal(run.prompts[0]?.delivery, "private");
  assert.equal(await received.promise, stdin);
  const [entry] = await run.audit.entries({});
  assert.ok(entry);
  for (const field of ["text", "stdin", "stdout", "stderr"]) {
    assert.ok(!Object.hasOwn(entry, field), field);
  }
  const journal = (await readdir(run.directory, { recursive: true })).filter((name) =>
    name.endsWith(".jsonl"),
  );
  assert.ok(journal.length > 0);
  for (const name of journal) {
    assert.ok(!(await readFile(join(run.directory, name), "utf8")).includes(secret));
  }
});

await test("an absent local executable yields zero launches and zero audit entries", async (t) => {
  const run = await fixture(t, (_file, args, options) =>
    spawn(join("/tmp", "missing-server-debugger-executable", "ssh"), [...args], options),
  );
  assert.deepEqual(await run.invokeTool("missing-binary"), { status: "notSent", reason: "SPAWN" });
  assert.deepEqual(run.attempts, []);
  assert.deepEqual(await run.audit.entries({}), []);
});

if (live) {
  await test("ssh-exec fixture through the enrolled route", { timeout: 45_000 }, async (t) => {
    assert.equal(process.env.HOME, "/home/node");
    assert.equal(process.env.SD_OUT, "/output");
    const scenario = process.env.SD_SSH_EXEC_CASE;
    assert.ok(
      scenario === "streams" ||
        scenario === "drop" ||
        scenario === "timeout" ||
        scenario === "ambiguous" ||
        scenario === "permission",
    );
    const marker = process.env.SD_SSH_EXEC_MARKER;
    assert.ok(marker);
    assert.match(marker, /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
    const path = `${workRoot}/${marker}`;
    const evidence = `/output/ssh-exec-${marker}`;
    const verify = `/usr/bin/cat ${path}`;
    const append = `${fixtures}/append-wait.sh ${marker} ${path}`;
    const command = {
      streams: `test ! -t 0 && test ! -t 1 && test ! -t 2 && exec ${fixtures}/streams.sh ${marker}`,
      drop: append,
      timeout: append,
      ambiguous: `printf '%s\\n' '${marker}' >> '${fixtures}/.starts/${marker}' && printf '%s\\n' '${marker}' >> '${path}' || exit 1; printf '%s\\n' 'Host key verification failed.' >&2; exit 255`,
      permission: `${fixtures}/append-wait.sh ${marker} /home/tester/root-only`,
    }[scenario];

    const connection = Promise.withResolvers<ChildProcess>();
    const run = await fixture(
      t,
      (file, args, options) => {
        assert.equal(file, "/usr/bin/ssh");
        const child = spawn(file, [...args], options);
        if (args.at(-1) === command) connection.resolve(child);
        return child;
      },
      command,
      {
        live: true,
        readPath: path,
        publicCommands: scenario === "permission" || scenario === "streams" ? [command] : [verify],
        ...(scenario === "permission" && { permissionCommand: command }),
      },
    );
    const pending = run.invokeTool(marker);
    if (scenario === "drop") {
      const child = await Promise.race([
        connection.promise,
        pending.then(() => assert.fail("The command settled before the write barrier")),
      ]);
      try {
        // The controller creates this receipt only after independently reading the unique line.
        const deadline = Date.now() + 15_000;
        for (;;) {
          const receipt = await readFile(`${evidence}.drop`, "utf8").catch((error: unknown) => {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            return undefined;
          });
          if (receipt !== undefined) {
            assert.equal(receipt, `${marker}\n`);
            break;
          }
          assert.ok(Date.now() < deadline, "Controller did not observe the durable append");
          await delay(25);
        }
        assert.equal(child.exitCode, null);
      } finally {
        assert.ok(child.kill("SIGKILL"), "Expected to close the specific test client");
      }
    }

    const reply = await pending;
    assert.deepEqual(run.probes, []);
    assert.deepEqual(run.attempts, [command]);
    const first = (await run.audit.entries({}))[0];
    assert.ok(first);
    if (scenario === "streams") {
      assert.equal(reply.status, "error");
      assert.ok("output" in reply);
      assert.equal(reply.output?.code, 7);
      assert.equal(reply.output?.stdout?.value, "output\n");
      assert.equal(reply.output?.stderr?.value, "problem\n");
    } else if (scenario === "permission") {
      assert.equal(reply.status, "error");
      assert.ok("output" in reply);
      assert.equal(reply.output?.code, 1);
      assert.match(reply.output?.stderr?.value ?? "", /Permission denied/i);
      assert.equal(reply.reason, "PERMISSION");
    } else {
      assert.deepEqual(reply, {
        status: "unknown",
        reason: scenario === "timeout" ? "TIMEOUT" : "STATUS_LOST",
      });
      assert.deepEqual(await run.invokeTool(marker), { status: "unknown" });
      assert.deepEqual(run.attempts, [command]);
      const reconciliation = await run.invokeTool("verify", verify);
      assert.deepEqual(run.probes, [path, path]);
      assert.equal(reconciliation.status, "ok");
      assert.ok("output" in reconciliation);
      assert.equal(reconciliation.output?.stdout?.value, `${marker}\n`);
      const verified = (await run.audit.entries({})).find(({ status }) => status === "ok");
      assert.ok(verified && verified.seq > first.seq);
      assert.deepEqual(run.attempts, [command, verify]);
    }
    await writeFile(`${evidence}.json`, JSON.stringify({ scenario, marker }), { flag: "wx" });
  });
}
