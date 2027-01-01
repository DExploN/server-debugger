import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { test } from "node:test";
import { promisify } from "node:util";
import type { ActionReply } from "../../src/application/ports";
import type { Scope, Session } from "../../src/application/session";
import type { TerminalPage, TerminalStream } from "../../src/contracts/terminal";
import type { Plan } from "../../src/domain/action";
import type { Facts } from "../../src/domain/policy";
import { registerSourceImports } from "./source-imports.ts";

const target = { id: "test-prod", alias: "test-prod" };
const log = "/var/log/nginx/access.log";
const fixtures = "/home/tester/fixtures";

await test("pipeline v2 streams one read-only SSH call", { timeout: 30_000 }, async (t) => {
  assert.equal(process.env.SD_SSH_READY, "pipeline");
  const testCase = process.env.SD_PIPELINE_CASE;
  assert.ok(testCase);
  const symfony = testCase === "symfony";
  const sudo = testCase === "sudo";
  const hook = registerSourceImports();
  const [
    { createSession },
    { createResults },
    { createCatalog },
    { parseManifest },
    { createExecution },
    { createToolInvoker },
    { createDiagnosticCatalog },
    { createApproval },
    { evaluate },
    { openAudit },
    { createSshCommands },
    { observeSshAliases },
    { createSystemTargetResolver },
    { handleToolCall },
    { createSdk },
  ] = await Promise.all([
    import("../../src/application/session"),
    import("../../src/application/results"),
    import("../../src/application/plugins/catalog"),
    import("../../src/contracts/plugin"),
    import("../../src/application/execute"),
    import("../../src/application/plugins/invoke"),
    import("../../src/application/agent/diagnostic-catalog"),
    import("../../src/application/approval"),
    import("../../src/domain/policy"),
    import("../../src/host/audit/jsonl"),
    import("../../src/host/ssh/hostname"),
    import("../../src/host/ssh/import"),
    import("../../src/host/ssh/target"),
    import("../../src/application/agent/tools"),
    import("../../src/application/plugins/sdk"),
  ]).finally(() => hook.deregister());
  const directory = await mkdtemp("/tmp/pipeline-test-");
  const aliases = observeSshAliases("/home/node", (snapshot) => session.updateTargets(snapshot));
  const session: Session = createSession(aliases.snapshot(), "pipeline", undefined, {
    grants: [],
    save: () => {},
    resolve: (target, snapshot) => sshSudo.resolveEndpoint(target, snapshot),
    report: () => {},
  });
  const system = { aliases, verifySudoRoute: session.verifySudoRoute };
  const sshSudo = createSystemTargetResolver({ system, session, sshPath: "/usr/bin/ssh" });
  await aliases.refresh();
  t.after(async () => {
    aliases.close();
    await session.close();
    await rm(directory, { recursive: true, force: true });
  });
  const chat = session.openChat("Pipeline");
  const stageId = "test-stage";
  session.setServers(
    chat,
    symfony || sudo ? [target.id, stageId] : [target.id],
    session.snapshot().revision,
  );
  const scope = session.actionScope(session.contextScope(chat), [target.alias]);
  assert.ok(scope);
  const catalog = createCatalog(parseManifest);
  const revisions = new Map<string, string>();
  const tools = ["cat", "head", "grep", "sort", "tail"];
  if (testCase === "checked") tools.push("hostname", "ls", "ps", "printenv", "ssh-exec");
  if (symfony) tools.push("docker-ps", "docker-inspect", "docker-logs", "docker-exec", "ls");
  if (sudo) tools.push("docker-ps", "docker-inspect", "docker-logs", "ps");
  for (const id of tools) {
    const raw: object = JSON.parse(
      await readFile(`src/main/stock-plugins/${id}/plugin.json`, "utf8"),
    );
    const manifest =
      id === "tail" && testCase === "limited"
        ? {
            ...raw,
            result: { type: "text", maxBytes: 1 },
          }
        : raw;
    const registered = catalog.register(manifest);
    assert.equal(registered.code, "OK");
    revisions.set(id, registered.tool.revision);
  }
  const audit = await openAudit(directory, {
    sessionId: scope.sessionId,
    now: Date.now,
    maxValueBytes: 4096,
    describe: () => ({ chat: "Pipeline", target: target.alias }),
  });
  const facts = (owner = scope): Facts => ({
    targetIds: new Set(symfony || sudo ? [target.id, stageId] : [target.id]),
    grants: { serverIds: session.authorizedTargets(owner), containerDecisions: new Map() },
    resourceAccess: () => "deny",
    isTemplateAllowed: () => false,
  });
  const dispatched: string[] = [];
  let preparedCommand: Plan["sshCommand"];
  const approvals: string[] = [];
  const approval = createApproval({
    current: (caller) => session.current(caller),
    binding: (plan) => ({ documentId: 1, routeRevision: plan.scope.generation }),
    evaluate: (plan) => evaluate(plan, facts(plan.scope)),
    revise: () => undefined,
    publish(prompt) {
      assert.deepEqual(prompt.reasons?.matches, [".env"]);
      assert.equal(prompt.text, preparedCommand?.text);
      assert.ok(prompt.text && prompt.text.includes(".env"));
      assert.equal(prompt.editable, undefined);
      assert.equal(prompt.templateId, undefined);
      assert.ok(!dispatched.includes(prompt.text));
      approvals.push(prompt.text);
      approval.decide(prompt.id, { kind: "allow" });
    },
    maxPending: 1,
    timeoutMs: 5000,
  });
  const privateRead = testCase === "private-match";
  const privateHead = testCase === "private-head";
  const privateGrepTail = testCase === "private-grep-tail";
  const grepFile = testCase === "grep-file";
  assert.ok(
    testCase === "checked" ||
      symfony ||
      sudo ||
      privateRead ||
      privateHead ||
      privateGrepTail ||
      grepFile ||
      testCase === "read" ||
      testCase === "limited",
  );
  const results = createResults(session);
  const operatorIds: string[] = [];
  const pendingReady = Promise.withResolvers<void>();
  const resumePending = Promise.withResolvers<void>();
  let waitForDocker: ((child: ChildProcess) => void) | undefined;
  const ssh = createSshCommands({
    system,
    sshPath: "/usr/bin/ssh",
    session,
    catalog,
    facts,
    ...(testCase === "checked" && { classifyOutput: () => ["secret"] }),
    ...(privateRead && {
      classifyOutput: (_plan, stream) => [stream === "stdout" ? "public" : "private"],
    }),
    ...(testCase !== "checked" &&
      !symfony &&
      !privateRead &&
      !privateHead &&
      !grepFile &&
      !privateGrepTail && {
        classifyOutput: (plan) => (plan.effect === "read" ? ["public"] : ["private"]),
      }),
    spawn(file, args, options) {
      assert.equal(file, "/usr/bin/ssh");
      assert.equal(options.shell, false);
      if (sudo || args.at(-1)?.startsWith("exec sudo ")) {
        assert.ok(!args.includes("-T"));
        assert.ok(!args.includes("BatchMode=yes"));
        assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe"]);
      }
      dispatched.push(args.at(-1)!);
      const child = spawn(file, [...args], options);
      if (sudo && args.at(-1) === "exec sudo -n -k -- docker ps '-a'") {
        let stdout = "";
        child.stdout?.on("data", (chunk: Buffer) => {
          stdout += chunk.toString();
          if (stdout === "synthetic docker started uid=0\n") waitForDocker?.(child);
        });
      }
      return child;
    },
  });
  const invoke = createToolInvoker(
    catalog,
    createExecution({
      ...ssh,
      async prepareAction(owner, request, final, expectedTransport) {
        if (final && request.key.callId === "sudo-pending") {
          pendingReady.resolve();
          await resumePending.promise;
        }
        const prepared = await ssh.prepareAction(owner, request, final, expectedTransport);
        if (!final) preparedCommand = prepared.plan.sshCommand;
        return prepared;
      },
      session,
      results,
      publishOperatorResult: (owner, id) => {
        assert.equal(owner, scope);
        operatorIds.push(id);
      },
      audit,
      approval,
      maxPending: sudo ? 2 : 1,
      authorizeReplay: (current, key) =>
        (sudo || current === scope) && current.chatId === key.chatId,
    }),
    {
      session,
      argumentPolicy: {
        classify: (_scope, source) => {
          if (source.toolId === "hostname") return "public";
          const first = source.kind === "pipeline" ? source.args[0] : source;
          if (first?.toolId !== "cat" || first.args.length !== 1) return "private";
          return ["literal-directory", "absent-input"].some(
            (name) => first.args[0] === `${fixtures}/${name}`,
          )
            ? "public"
            : "private";
        },
        subscribe: () => () => {},
      },
    },
  );
  const diagnostic = createDiagnosticCatalog({ session, catalog, invokeTool: invoke });
  const pipelineRevision = diagnostic.describe(scope, "_pipeline")?.revision;
  assert.ok(pipelineRevision);
  const binding = { profileId: "pipeline", scope, threadId: "dialog", turnId: "turn" };
  const guard = { current: () => true, subscribe: () => () => {} };
  async function executePublic(
    callId: string,
    input: {
      toolId: string;
      revision: string;
      args: Record<string, unknown>;
    },
    owner: Scope = binding.scope,
  ) {
    const result = await handleToolCall(
      diagnostic,
      { ...binding, scope: owner },
      callId,
      { tool: "execute_tool", ...input },
      guard,
    );
    return JSON.parse(
      ("response" in result ? result.response : result).contentItems[0]!.text,
    ) as ActionReply;
  }
  if (sudo) {
    const settings = session.openChat("Server settings");
    const stageScope = session.actionScope(session.contextScope(chat), [stageId]);
    assert.ok(stageScope);
    const setDocker = async (docker: boolean) => {
      const { revision, targetImport } = session.snapshot();
      await session.applyServers(
        {
          chatId: settings,
          serverIds: [stageId],
          sudo: [
            { id: target.id, system: true, docker: false },
            { id: stageId, system: false, docker },
          ],
          revision,
          importRevision: targetImport!.revision,
        },
        () => true,
      );
    };
    await setDocker(true);
    const uid = process.getuid?.();
    assert.ok(uid);
    const stage = (toolId: string, args: readonly unknown[]) => ({
      toolId,
      revision: toolId === "_pipeline" ? pipelineRevision : revisions.get(toolId)!,
      args,
    });
    const request = (
      toolId: string,
      args: readonly unknown[],
      alias: string,
      elevated = false,
    ) => ({
      ...stage(toolId, args),
      args: { target: alias, args, ...(elevated && { sudo: true }) },
    });
    const journal = (serverId: string, chatId = chat, after = 0) =>
      session.terminal.read({
        sessionId: scope.sessionId,
        chatId,
        serverId,
        operationId: null,
        after,
      });
    const stream = (page: TerminalPage, name: TerminalStream) =>
      page.entries
        .flatMap(({ event }) =>
          event.kind === "output" && event.stream === name ? [event.text] : [],
        )
        .join("");
    const sent = (page: TerminalPage) =>
      page.entries.flatMap(({ event }) => (event.kind === "sent" ? [event.dispatch] : []));
    const ps = ["-C", "ps", "-o", "uid", "--no-headers"];
    const psCommand = "ps '-C' 'ps' '-o' 'uid' '--no-headers'";
    const docker = "sudo -n -k -- docker ps";
    for (const [owner, alias, toolId, args] of [
      [scope, target.alias, "docker-ps", []],
      [stageScope, stageId, "ps", ps],
    ] as const) {
      const blocked = await executePublic(
        `disabled-${alias}`,
        request(toolId, args, alias, true),
        owner,
      );
      assert.equal(blocked.status, "denied");
      assert.match(JSON.stringify(blocked), /sudo is disabled/);
      assert.equal(journal(alias)?.latest ?? 0, 0);
    }
    assert.deepEqual(dispatched, []);
    async function check(
      owner: Scope,
      alias: string,
      toolId: string,
      args: readonly unknown[],
      command: string,
      elevated = false,
    ) {
      const before = journal(alias)?.latest ?? 0;
      const launches = dispatched.length;
      const reply = await executePublic(
        `sudo-${launches}`,
        request(toolId, args, alias, elevated),
        owner,
      );
      assert.equal(reply.status, "ok", JSON.stringify(reply));
      assert.deepEqual(dispatched.slice(launches), [command]);
      const events = journal(alias, chat, before)!;
      assert.deepEqual(sent(events), [{ kind: "ssh", command }]);
      assert.equal(stream(events, "stdout"), reply.output?.stdout?.value);
      assert.ok(events.entries.at(-1)?.event.kind === "finish");
      return reply.output!.stdout!.value.trim();
    }
    assert.equal(await check(scope, target.alias, "ps", ps, `exec ${psCommand}`), String(uid));
    assert.equal(
      await check(scope, target.alias, "ps", ps, `exec sudo -n -k -- ${psCommand}`, true),
      "0",
    );
    assert.equal(await check(stageScope, stageId, "ps", ps, `exec ${psCommand}`), String(uid));
    assert.equal(
      await check(scope, target.alias, "docker-ps", [], "exec docker ps"),
      `synthetic docker uid=${uid} nginx`,
    );
    for (const elevated of [false, true, false]) {
      const prefix = elevated ? "exec sudo -n -k -- docker" : "exec docker";
      const user: number = elevated ? 0 : uid;
      const listing = await check(stageScope, stageId, "docker-ps", [], `${prefix} ps`, elevated);
      assert.equal(listing, `synthetic docker uid=${user} nginx`);
      const inspected = await check(
        stageScope,
        stageId,
        "docker-inspect",
        ["nginx"],
        `${prefix} container inspect -- 'nginx'`,
        elevated,
      );
      const [instance] = JSON.parse(inspected) as { Name: string; Id: string }[];
      assert.ok(instance);
      assert.equal(instance.Name, "/nginx");
      assert.equal(instance.Id, String(user).padStart(64, "0"));
      assert.equal(
        await check(
          stageScope,
          stageId,
          "docker-logs",
          [instance.Id],
          `${prefix} logs -- '${instance.Id}'`,
          elevated,
        ),
        `nginx uid=${user}`,
      );
    }
    assert.equal(
      await check(
        stageScope,
        stageId,
        "_pipeline",
        [{ ...stage("docker-ps", []), sudo: true }, stage("head", ["-n", "1"])],
        `${docker} 2>/dev/null | head '-n' '1' 2>/dev/null`,
      ),
      "synthetic docker uid=0 nginx",
    );

    const launches = dispatched.length;
    const long = request("docker-ps", ["-a"], stageId, true);
    const longCommand = `exec ${docker} '-a'`;
    const before = journal(stageId)!;
    const startDocker = (id: string) => {
      const ready = Promise.withResolvers<ChildProcess>();
      waitForDocker = ready.resolve;
      const result = executePublic(id, long, stageScope);
      return {
        result,
        ready: Promise.race([
          ready.promise,
          result.then((reply) =>
            assert.fail(`Docker finished before the gate: ${JSON.stringify(reply)}`),
          ),
        ]),
      };
    };
    const active = startDocker("sudo-active");
    await active.ready;
    const pending = executePublic("sudo-pending", long, stageScope);
    await Promise.race([
      pendingReady.promise,
      pending.then((reply) =>
        assert.fail(`Call finished before the gate: ${JSON.stringify(reply)}`),
      ),
    ]);
    const waiting = journal(stageId, chat, before.latest)!;
    try {
      await setDocker(false);
      await setDocker(true);
    } finally {
      resumePending.resolve();
    }
    assert.equal((await pending).status, "denied");
    assert.deepEqual(journal(stageId, chat, before.latest), waiting);
    await promisify(execFile)(
      "/usr/bin/ssh",
      [
        "-T",
        "--",
        stageId,
        "exec /usr/bin/timeout 5 /bin/sh -c ': > /opt/server-debugger-test/docker-release'",
      ],
      { timeout: 7_000 },
    );
    const completed = await active.result;
    assert.equal(completed.status, "ok");
    const expected = "synthetic docker started uid=0\nsynthetic docker finished\n";
    assert.equal(completed.output?.stdout?.value, expected);
    const during = journal(stageId, chat, before.latest)!;
    assert.deepEqual(sent(during), [{ kind: "ssh", command: longCommand }]);
    assert.equal(stream(during, "stdout"), expected);
    const finish = during.entries.at(-1)?.event;
    assert.ok(finish?.kind === "finish");
    assert.equal(finish.outcome.exitCode, 0);

    const lost = startDocker("sudo-lost");
    const child = await lost.ready;
    assert.ok(child.kill("SIGKILL"));
    assert.equal((await lost.result).status, "unknown");
    assert.equal((await executePublic("sudo-lost", long, stageScope)).status, "unknown");
    const afterLoss = journal(stageId, chat, during.latest)!;
    assert.deepEqual(sent(afterLoss), [{ kind: "ssh", command: longCommand }]);
    assert.equal(stream(afterLoss, "stdout"), "synthetic docker started uid=0\n");
    const loss = afterLoss.entries.at(-1)?.event;
    assert.ok(loss?.kind === "finish");
    assert.equal(loss.outcome.status, "unknown");
    assert.equal(loss.outcome.delivery, "sent");
    assert.equal(loss.outcome.reason, "status-lost");
    assert.deepEqual(journal(stageId)?.entries.slice(0, before.entries.length), before.entries);
    assert.deepEqual(dispatched.slice(launches), [longCommand, longCommand]);
    for (const alias of [target.alias, stageId]) {
      assert.equal(journal(alias, settings)?.entries.length ?? 0, 0);
      assert.ok(journal(alias)?.entries.every(({ event }) => event.kind !== "stdin"));
    }
    return;
  }
  if (symfony) {
    const context = session.contextScope(chat);
    const other = session.openChat("Other chat");
    const call = (toolId: string, args: readonly unknown[]) => {
      const tool = diagnostic.describe(scope, toolId);
      assert.ok(tool?.checkedCommand && tool.revision, toolId);
      return { toolId, revision: tool.revision, args };
    };
    const request = ({ toolId, revision, args }: ReturnType<typeof call>) => ({
      tool: "execute_tool" as const,
      toolId,
      revision,
      args: { target: target.alias, args },
    });
    const journal = (chatId = chat, serverId = target.id, after = 0) =>
      session.terminal.read({
        sessionId: scope.sessionId,
        chatId,
        serverId,
        operationId: null,
        after,
      });
    assert.deepEqual(diagnostic.selectedAliases?.(context), [target.alias, stageId]);
    const list = request(call("docker-ps", ["-a"]));
    assert.equal(diagnostic.actionScope?.(context, list), scope);
    assert.equal(diagnostic.actionScope?.(session.contextScope(other), list), undefined);
    session.setServers(other, [target.id], session.snapshot().revision);

    let after = 0;
    let calls = 0;
    const app = "/srv/Symfony's app";
    const log = `${app}/var/log/prod.log`;
    const quotedApp = "'/srv/Symfony'\\''s app";
    const php = "a".repeat(64);
    const worker = "c".repeat(64);
    const checked = async (
      input: ReturnType<typeof request>,
      command: string,
      expected: { stdout?: string; stderr?: string; code?: number; truncated?: true } = {},
    ) => {
      const owner = diagnostic.actionScope?.(context, input);
      assert.ok(owner && owner === scope);
      const result = await executePublic(`symfony-${++calls}`, input, owner);
      assert.equal(dispatched.length, calls);
      assert.equal(dispatched.at(-1), command);
      assert.ok("output" in result && result.output, JSON.stringify(result).slice(0, 300));
      const { output } = result;
      const code = expected.code ?? 0;
      assert.equal(result.status, code === 0 ? "ok" : "error");
      assert.equal(output.code, code);
      assert.equal(output.truncated, expected.truncated);
      const page = journal(chat, target.id, after);
      assert.ok(page && page.droppedThrough === 0);
      assert.equal(page.nextAfter, page.latest);
      after = page.nextAfter;
      const { entries } = page;
      assert.deepEqual(
        entries.flatMap(({ event }) => (event.kind === "sent" ? [event.dispatch] : [])),
        [{ kind: "ssh", command: dispatched.at(-1) }],
      );
      assert.equal(new Set(entries.map(({ operation }) => operation.id)).size, 1);
      const finish = entries.at(-1)?.event;
      assert.ok(finish?.kind === "finish");
      assert.equal(finish.outcome.delivery, "sent");
      assert.equal(finish.outcome.status, code === 0 ? "ok" : "error");
      assert.equal(finish.outcome.exitCode, code);
      assert.equal(finish.outcome.reason, null);
      function stream(name: TerminalStream) {
        return entries
          .map(({ event }) => (event.kind === "output" && event.stream === name ? event.text : ""))
          .join("");
      }
      const stdout = output.stdout?.value ?? "";
      const stderr = output.stderr?.value ?? "";
      assert.equal(stdout, expected.stdout ?? stream("stdout"));
      assert.equal(stream("stdout"), stdout);
      const fullStderr = expected.stderr ?? "";
      const stderrBudget = 128 * 1024 - Buffer.byteLength(stdout);
      assert.equal(stderr, expected.truncated ? fullStderr.slice(0, stderrBudget) : fullStderr);
      assert.equal(stream("stderr"), fullStderr);
      assert.equal(journal(other)?.entries.length ?? 0, 0);
      assert.equal(journal(chat, stageId)?.entries.length ?? 0, 0);
      return stdout;
    };
    const ps = `exec docker ps '-a'`;
    const firstList = await checked(list, ps);
    assert.match(firstList, new RegExp(`^${php.slice(0, 12)}\\tsymfony-php\\tUp\\tphp$`, "m"));
    assert.match(
      firstList,
      new RegExp(`^${worker.slice(0, 12)}\\tsymfony-worker\\tExited \\(1\\)\\tworker$`, "m"),
    );
    async function inspect(name: string, id: string, status: string, exitCode: number) {
      const stdout = await checked(
        request(call("docker-inspect", [name])),
        `exec docker container inspect -- '${name}'`,
      );
      const [container] = JSON.parse(stdout) as { Id: string }[];
      assert.deepEqual(container, {
        Id: id,
        Config: { WorkingDir: app, Env: ["APP_SECRET=synthetic-dk03"] },
        State: { Status: status, ExitCode: exitCode },
      });
      return container.Id;
    }
    const phpId = await inspect("php", php, "running", 0);
    const workerId = await inspect("worker", worker, "exited", 1);
    const inside = (toolId: string, args: string[]) =>
      call("docker-exec", [phpId, call(toolId, args)]);
    const exec = `docker exec -- '${phpId}'`;
    const listing = await checked(
      request(inside("ls", ["-1", `${app}/var/log`])),
      `exec ${exec} ls '-1' -- ${quotedApp}/var/log'`,
      { stdout: "prod.log\n" },
    );
    const cat = inside("cat", [`${app}/var/log/${listing.trim()}`]);
    for (const [pattern, stdout] of [
      ["| checkout: ERROR", "request | checkout: ERROR latest\n"],
      ["| checkout: CRITICAL", ""],
    ] as const) {
      await checked(
        request(call("_pipeline", [cat, call("grep", ["-F", pattern]), call("tail", ["-n", "1"])])),
        `${exec} cat -- ${quotedApp}/var/log/prod.log' 2>/dev/null | grep '-F' -- '${pattern}' 2>/dev/null | tail '-n' '1' 2>/dev/null`,
        { stdout },
      );
    }
    await checked(
      request(inside("head", ["-n", "1", log])),
      `exec ${exec} head '-n' '1' -- ${quotedApp}/var/log/prod.log'`,
      {
        code: 127,
        stdout: "",
        stderr: 'OCI runtime exec failed: exec: "head": executable file not found in $PATH\n',
      },
    );
    const logs = (id: string) => request(call("docker-logs", ["--since=24h", "--tail=500", id]));
    const logCommand = (id: string) => `exec docker logs '--since=24h' '--tail=500' -- '${id}'`;
    await checked(logs(workerId), logCommand(workerId), {
      stdout: "",
      stderr: "Symfony worker: synthetic queue failure\n" + "x".repeat(128 * 1024) + "\n",
      truncated: true,
    });
    await checked(logs(phpId), logCommand(phpId), {
      stdout: "",
      stderr: "Symfony PHP: synthetic checkout failure\n",
    });
    await checked(logs(phpId), logCommand(phpId), {
      code: 1,
      stdout: "",
      stderr: `Error response from daemon: No such container: ${phpId}\n`,
    });
    const replacement = "b".repeat(64);
    const nextList = await checked(list, ps);
    assert.match(
      nextList,
      new RegExp(`^${replacement.slice(0, 12)}\\tsymfony-php\\tUp\\tphp$`, "m"),
    );
    assert.equal(nextList.includes(phpId.slice(0, 12)), false);
    const replacementId = await inspect("php", replacement, "running", 0);
    await checked(logs(replacementId), logCommand(replacementId), {
      stdout: "Symfony PHP: replacement ready\n",
    });

    const invalid = await executePublic(
      "symfony-invalid",
      request(inside("cat", ["relative.log"])),
    );
    assert.equal(invalid.status, "denied");
    assert.equal(invalid.code, "INVALID");
    assert.equal(journal(chat, target.id, after)?.entries.length, 0);
    session.setServers(chat, [stageId], session.snapshot().revision);
    assert.equal(scope.signal.revoked, true);
    assert.deepEqual(diagnostic.selectedAliases?.(context), [stageId]);
    assert.equal(diagnostic.actionScope?.(context, list), undefined);
    const revoked = await executePublic("symfony-revoked", list);
    assert.equal(revoked.status, "denied");
    assert.equal(dispatched.length, calls);
    assert.equal(journal(chat, target.id, after)?.entries.length, 0);
    const records = await audit.entries({});
    assert.equal(records.length, calls);
    assert.ok(
      records.every(
        (entry) => entry.type === "SSH" && entry.stdout === undefined && entry.stderr === undefined,
      ),
    );
    assert.equal(JSON.stringify(records).includes("synthetic-dk03"), false);
    return;
  }
  if (testCase === "checked") {
    const other = session.openChat("Other chat");
    session.setServers(other, [target.id], session.snapshot().revision);
    const call = (toolId: string, args: readonly unknown[]) => ({
      toolId,
      revision: toolId === "_pipeline" ? pipelineRevision : revisions.get(toolId)!,
      args,
    });
    const input = ({
      toolId,
      revision,
      args,
      sudo,
    }: ReturnType<typeof call> & { sudo?: boolean }) => ({
      toolId,
      revision,
      args: { target: target.alias, args, ...(sudo && { sudo }) },
    });
    const read = (name: string) => call("cat", [`${fixtures}/${name}`]);
    const head = (count: string) => call("head", ["-n", count]);
    const source = (name: string) => ({ _substitution: read(name) });
    const host = { _substitution: call("hostname", []) };
    const { revision, targetImport } = session.snapshot();
    const readTerminal = () =>
      session.terminal.read({
        sessionId: scope.sessionId,
        chatId: chat,
        serverId: target.id,
        operationId: null,
        after: 0,
      })?.latest;
    const path = "/opt/server-debugger-test/protected.env";
    const plain = call("cat", [path]);
    const elevated = { ...plain, sudo: true };
    const initial = readTerminal();
    const blocked = await executePublic(
      "disabled",
      input(call("_pipeline", [elevated, head("1")])),
    );
    assert.equal(blocked.code, "DENIED");
    assert.match(JSON.stringify(blocked), /system sudo is disabled/);
    assert.equal(readTerminal(), initial);
    assert.equal(dispatched.length, 0);
    assert.equal(approvals.length, 0);
    await session.applyServers(
      {
        chatId: other,
        serverIds: [target.id],
        sudo: [{ id: target.id, system: true, docker: false }],
        revision,
        importRevision: targetImport!.revision,
      },
      () => true,
    );
    const commands = [
      {
        name: "permission",
        request: plain,
        command: `exec cat -- '${path}'`,
        stdout: "",
        stderr: `cat: ${path}: Permission denied\n`,
        code: 1,
      },
      {
        name: "retry",
        request: elevated,
        command: `exec sudo -n -k -- cat -- '${path}'`,
        stdout: "synthetic first\nsynthetic second\n",
        code: 0,
      },
      {
        name: "nested",
        request: call("_pipeline", [elevated, head("1")]),
        command: `sudo -n -k -- cat -- '${path}' 2>/dev/null | head '-n' '1' 2>/dev/null`,
        stdout: "synthetic first\n",
        code: 0,
      },
      {
        name: "link",
        request: { ...call("cat", ["/opt/server-debugger-test/read-link"]), sudo: true },
        command: "exec sudo -n -k -- cat -- '/opt/server-debugger-test/read-link'",
        stdout: "synthetic first\nsynthetic second\n",
        code: 0,
      },
      {
        name: "large",
        request: call("_pipeline", [call("cat", [`${fixtures}/input ' ;.env`]), head("10")]),
        command: `cat -- '${fixtures}/input '\\'' ;.env' 2>/dev/null | head '-n' '10' 2>/dev/null`,
        stdout: "match | > first\nmiss\nmatch | > third\n" + "match | > outside\n".repeat(7),
        code: 0,
      },
      {
        name: "missing-stage",
        request: call("_pipeline", [read("absent-input"), head("1")]),
        command: `cat -- '${fixtures}/absent-input' 2>/dev/null | head '-n' '1' 2>/dev/null`,
        stdout: "",
        code: 0,
      },
      {
        name: "literal-substitution",
        request: call("cat", [
          {
            _concat: [
              `${fixtures}/prefix-`,
              { _substitution: call("_pipeline", [read("literal-directory"), head("1")]) },
              { _raw: "-suffix" },
            ],
          },
        ]),
        command: `cat -- '${fixtures}/prefix-'"$(cat -- '${fixtures}/literal-directory' 2>/dev/null | head '-n' '1' 2>/dev/null)"'-suffix' 2>/dev/null`,
        stdout: "literal path matched\n",
        code: 0,
      },
      {
        name: "missing-source",
        request: call("grep", ["-F", source("absent-input"), `${fixtures}/literal-directory`]),
        command: `grep '-F' -- "$(cat -- '${fixtures}/absent-input' 2>/dev/null)" '${fixtures}/literal-directory' 2>/dev/null`,
        stdout: "a b* ' ;\n",
        code: 0,
      },
      {
        name: "no-match",
        request: call("grep", ["-F", "missing marker", `${fixtures}/literal-directory`]),
        command: `exec grep '-F' -- 'missing marker' '${fixtures}/literal-directory'`,
        stdout: "",
        code: 1,
      },
    ];
    for (const { name, request, command, stdout, stderr = "", code } of commands) {
      const before: number = dispatched.length;
      const prior: number = approvals.length;
      const result = await executePublic(name, input(request));
      assert.deepEqual(preparedCommand, {
        text: command,
        matches: command.includes(".env") ? [".env"] : [],
      });
      assert.deepEqual(approvals.slice(prior), command.includes(".env") ? [command] : []);
      assert.equal(dispatched.length, before + 1);
      assert.equal(result.status, stderr ? "error" : "ok", JSON.stringify(result));
      assert.equal(result.output?.code, code);
      assert.equal(result.output?.stdout?.value ?? "", stdout);
      assert.equal(dispatched.at(-1), command);
      const journal = (chatId: string): TerminalPage | undefined =>
        session.terminal.read({
          sessionId: scope.sessionId,
          chatId,
          serverId: target.id,
          operationId: null,
          after: 0,
        });
      const entries = journal(chat)?.entries ?? [];
      const sent = entries.findLast(({ event }) => event.kind === "sent");
      assert.ok(sent?.event.kind === "sent" && sent.event.dispatch.kind === "ssh");
      assert.equal(sent.event.dispatch.command, dispatched.at(-1));
      assert.equal(journal(other)?.entries.length ?? 0, 0);
      const stream = (name: TerminalStream): string =>
        entries
          .filter(({ operation }) => operation.id === sent.operation.id)
          .map(({ event }) => (event.kind === "output" && event.stream === name ? event.text : ""))
          .join("");
      assert.equal(stream("stdout"), stdout);
      assert.equal(stream("stderr"), stderr);
      assert.equal(result.output?.stderr?.value ?? "", stderr);
    }
    const before = readTerminal();
    for (const [name, request, code, reason] of [
      [
        "private-sudo",
        call("ls", [{ _concat: ["/fixture/", { _substitution: elevated }] }]),
        "INVALID",
        /process arguments/,
      ],
      [
        "stdin-sudo",
        call("_pipeline", [elevated, { ...head("1"), sudo: true }]),
        "INVALID",
        /sudo is unavailable/,
      ],
      [
        "private",
        call("grep", ["-F", source("secret-input"), log]),
        "INVALID",
        /process arguments/,
      ],
      [
        "environment",
        call("grep", ["-F", { _substitution: call("printenv", ["SECRET"]) }, log]),
        "INVALID",
        /Environment values are forbidden/,
      ],
      ["raw-mask", call("cat", [{ _raw: `${fixtures}/*.log` }]), "INVALID", /no shell masks/],
      [
        "sort",
        call("_pipeline", [read("literal-directory"), call("sort", ["-u"])]),
        "INVALID",
        /temporary files/,
      ],
      ["pid", call("ps", ["-p", host]), "INVALID", /invalid value for -p/],
      ["raw-source", call("grep", ["-F", { _substitution: "hostname" }, log]), "INVALID"],
      [
        "free-command-source",
        call("grep", ["-F", { _substitution: call("ssh-exec", []) }, log]),
        "UNAVAILABLE",
      ],
      [
        "stale-pipeline",
        { ...call("_pipeline", [read("literal-directory"), head("1")]), revision: "1" },
        "STALE",
      ],
      [
        "stale-source",
        call("grep", [
          "-F",
          { _substitution: { ...read("literal-directory"), revision: "1" } },
          log,
        ]),
        "STALE",
      ],
    ] as const) {
      const denied = await executePublic(name, input(request));
      if (name !== "stale-pipeline") assert.equal(denied.status, "denied", name);
      assert.equal(denied.code, code, name);
      if (reason) assert.match(JSON.stringify(denied), reason);
    }
    assert.equal(readTerminal(), before);
    assert.equal(dispatched.length, commands.length);
    assert.equal((await audit.entries({})).length, commands.length);

    const failed = await executePublic(
      "sudo-failure",
      input({ ...call("ps", ["-e"]), sudo: true }),
    );
    assert.equal(failed.status, "error", JSON.stringify(failed));
    assert.equal(failed.output?.code, 1);
    const entries =
      session.terminal.read({
        sessionId: scope.sessionId,
        chatId: chat,
        serverId: target.id,
        operationId: null,
        after: before ?? 0,
      })?.entries ?? [];
    const sent = entries.find(({ event }) => event.kind === "sent");
    assert.ok(sent?.event.kind === "sent" && sent.event.dispatch.kind === "ssh");
    assert.equal(sent.event.dispatch.command, "exec sudo -n -k -- ps '-e'");
    const stderr = entries
      .map(({ event }) => (event.kind === "output" && event.stream === "stderr" ? event.text : ""))
      .join("");
    assert.equal(stderr, "sudo: a password is required\n");
    assert.equal(failed.output?.stderr?.value, stderr);
    assert.ok(entries.every(({ event }) => event.kind !== "stdin"));
    assert.equal(
      (await executePublic("sudo-failure", input({ ...call("ps", ["-e"]), sudo: true }))).status,
      "error",
    );
    assert.equal(dispatched.length, commands.length + 1);
    const record = (await audit.entries({})).find(
      (entry) => entry.type === "SSH" && entry.code === 1,
    );
    assert.ok(record);
    assert.equal(record.stderr, undefined);
    return;
  }
  const stage = (toolId: string) => ({ toolId, revision: revisions.get(toolId)! });
  const path = privateRead || privateGrepTail ? `${fixtures}/pipeline-one` : log;
  const stages = privateHead
    ? [
        { ...stage("cat"), args: [`${fixtures}/input ' ;.env`] },
        { ...stage("head"), args: ["-n", "10"] },
      ]
    : testCase === "read"
      ? [
          { ...stage("cat"), args: [`${fixtures}/input ' ;.env`] },
          { ...stage("head"), args: ["-n", "3"] },
          { ...stage("grep"), args: ["-F", "match | >"] },
        ]
      : [
          { ...stage("cat"), args: [path] },
          { ...stage("grep"), args: ["-F", privateRead || privateGrepTail ? "one" : " 502 "] },
          { ...stage("tail"), args: ["-n", "1"] },
        ];
  const key = {
    profileId: "pipeline",
    sessionId: scope.sessionId,
    chatId: chat,
    dialogId: "dialog",
    turnId: "turn",
    callId: testCase,
  };
  const call = grepFile
    ? {
        key,
        ...stage("grep"),
        args: { target: target.alias, args: ["-F", "one", `${fixtures}/pipeline-one`] },
      }
    : {
        key,
        toolId: "_pipeline",
        revision: pipelineRevision,
        args: {
          target: target.alias,
          args: stages,
        },
      };
  async function executeSdk(owner: Scope) {
    const capabilities = ["pipeline", "files"] as const;
    const tool = { id: "fixture", revision: "1", input: {}, capabilities };
    const access = { revision: {}, capabilities };
    const sdk = createSdk({
      session,
      catalog,
      results,
      invokeTool: invoke,
      forms: {
        binding: () => undefined,
        publish: () => assert.fail("Unexpected form"),
        dismiss: () => {},
        maxPending: 1,
        timeoutMs: 100,
        now: Date.now,
      },
      maxCalls: stages.length + 2,
      maxDepth: 1,
      access: () => access,
      authorize: (candidate) => candidate === owner,
      describe: (_owner, id) => (id === tool.id ? tool : undefined),
      onChange: (_owner, notify) => session.onChange(notify),
      run: () => assert.fail("Unexpected program"),
      showTable: () => assert.fail("Unexpected table"),
    });
    const ctx = sdk.begin(owner, key, tool.id, tool.revision);
    assert.ok(ctx);
    try {
      const revision = await sdk.handleSdk(ctx, { op: "commandRevision", toolId: "_pipeline" });
      assert.ok(revision.ok && revision.revision);
      const args = [];
      for (const stage of stages) {
        const snapshot = await sdk.handleSdk(ctx, { op: "commandRevision", toolId: stage.toolId });
        assert.ok(snapshot.ok && snapshot.revision);
        args.push({ toolId: stage.toolId, args: stage.args, revision: snapshot.revision });
      }
      const [first] = args;
      assert.ok(first);
      assert.deepEqual(
        await sdk.handleSdk(ctx, {
          op: "ssh",
          toolId: first.toolId,
          revision: first.revision,
          args: { target: target.alias, args: first.args },
        }),
        { ok: false, code: "DENIED" },
      );
      return await sdk.handleSdk(ctx, {
        op: "runPipeline",
        revision: revision.revision,
        args: { target: target.alias, args },
      });
    } finally {
      sdk.end(ctx);
    }
  }
  const reply = privateRead ? await executeSdk(scope) : await executePublic(testCase, call);
  assert.deepEqual(approvals, privateHead || testCase === "read" ? dispatched : []);
  assert.ok("status" in reply);
  assert.equal(reply.status, privateRead ? "withheld" : "ok");
  assert.equal(dispatched.length, 1);
  const entries = await audit.entries({});
  assert.equal(entries.length, dispatched.length);
  assert.equal(JSON.stringify([reply, entries]).includes("PRIVATE_INTERMEDIATE"), false);
  assert.notEqual(reply.status, "denied");
  if (reply.status === "withheld") {
    assert.deepEqual(reply, { ok: true, status: "withheld" });
    const entry = entries[0];
    assert.ok(entry && entry.type === "SSH");
    assert.equal(entry.status, "withheld");
    assert.equal(entry.code, undefined);
    assert.equal(entry.stdout, undefined);
    assert.equal(entry.stderr, undefined);
    assert.equal(entry.error, undefined);
    assert.equal(entry.truncated, false);
    const reopened = await openAudit(directory, {
      sessionId: scope.sessionId,
      now: Date.now,
      maxValueBytes: 4096,
      describe: () => ({ chat: "Pipeline", target: target.alias }),
    });
    assert.deepEqual(await reopened.entries({}), entries);
    assert.deepEqual(await reopened.unresolved(), []);
    assert.equal(operatorIds.length, 1);
    const id = operatorIds[0]!;
    assert.deepEqual(results.read(scope, id, { kind: "agent" }), {
      kind: "status",
      mode: "private",
    });
    const operator = results.read(scope, id, { kind: "operator" });
    assert.equal(operator.kind, "page");
    const values = Object.fromEntries(
      operator.columns.map(({ heading }, index) => [heading, operator.rows[0]?.cells[index]]),
    );
    assert.equal(values.stderr, "");
    assert.equal(values.stdout, "one\n");
    return;
  }
  const output = "output" in reply ? reply.output : undefined;
  if (grepFile) {
    assert.equal(output?.stdout?.value, "one earlier\none\n");
    assert.equal(output?.code, 0);
    assert.equal(entries[0]?.stdout, undefined);
  } else if (privateHead || privateGrepTail) {
    assert.equal(
      output?.stdout?.value,
      privateHead
        ? "match | > first\nmiss\nmatch | > third\n" + "match | > outside\n".repeat(7)
        : "one\n",
    );
    assert.equal(output?.stderr, undefined);
    assert.equal(output?.truncated, undefined);
    assert.equal(entries[0]?.stdout, undefined);
    assert.equal(entries[0]?.stderr, undefined);
    assert.equal(operatorIds.length, 0);
  } else if (testCase === "read") {
    assert.equal(output?.stdout?.value, "match | > first\nmatch | > third\n");
    assert.equal(output?.stderr, undefined);
    assert.equal(output?.code, 0);
    const entry = entries[0];
    assert.ok(entry?.type === "SSH");
    assert.equal(entry.stdout, undefined);
    assert.equal(entry.stderr, undefined);
    assert.equal(entry.code, 0);
    assert.equal(entry.truncated, false);
    assert.deepEqual(
      await invoke(scope, {
        key,
        ...stage("cat"),
        revision: revisions.get("cat")!,
        args: { target: target.alias, args: [log] },
      }),
      { status: "denied", code: "ID_REUSED" },
    );
    assert.equal(dispatched.length, 1);
    assert.equal((await audit.entries({})).length, 1);
  } else if (testCase === "limited") {
    assert.equal(output?.stdout?.value, "G");
    assert.equal(output?.stderr, undefined);
    assert.equal(output?.truncated, true);
    assert.equal(entries[0]?.stdout, undefined);
    assert.equal(entries[0]?.stderr, undefined);
    assert.equal(entries[0]?.truncated, true);
  }
});
