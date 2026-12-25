import { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import type { TestContext } from "node:test";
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
  { observeSshAliases },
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
  import("../../src/host/ssh/import"),
]).finally(() => hook.deregister());

export const target = { id: "test-prod", alias: "test-prod" };
export const fixtures = "/home/tester/fixtures";
export const workRoot = "/home/tester/work";
export const testIdentity = "00000000-0000-4000-8000-000000000001:1 1:2:1,1:2:2,1:2:3,1:2:4 1:2:5";

export function readArguments(path: string) {
  return ` -- '${path}' '${workRoot}' 'explicit' ''`;
}
const publicText = (value: string) => ({ value, sources: ["public"] as const });

export async function fixture(
  testContext: TestContext,
  launch: NonNullable<Parameters<typeof createSshCommands>[0]["spawn"]>,
  command = "/usr/bin/hostname",
  options: {
    decide?: (
      prompt: ApprovalPrompt,
      count: number,
      edit: (command: string, stdin?: string) => Decision,
    ) => Decision;
    waitForDecision?: (prompt: ApprovalPrompt) => void;
    readPath?: string;
    publicCommands?: readonly string[];
    permissionCommand?: string;
    live?: boolean;
  } = {},
) {
  const directory = await mkdtemp("/tmp/ssh-exec-");
  const aliases =
    options.live && observeSshAliases("/home/node", (snapshot) => session.updateTargets(snapshot));
  const session = createSession(aliases ? aliases.snapshot() : [target], "ssh-exec");
  if (aliases) await aliases.refresh();
  testContext.after(async () => {
    if (aliases) aliases.close();
    await session.close();
    await rm(directory, { recursive: true, force: true });
  });
  const chat = session.openChat("SSH");
  session.setServers(chat, [target.id], session.snapshot().revision);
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
      if (
        options.waitForDecision &&
        prompt.action.kind === "ssh" &&
        prompt.action.command.kind === "text" &&
        prompt.action.command.text === command
      ) {
        options.waitForDecision(prompt);
        return;
      }
      approval.decide(
        prompt.id,
        options.decide?.(prompt, prompts.length, (text, stdin) => ({
          kind: "edit",
          input: toolInput(text, stdin),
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
    ...(aliases
      ? { system: { aliases } }
      : { profile: { directory, configFile: "config", targets: [target] } }),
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
  return {
    directory,
    audit,
    attempts,
    probes,
    prompts,
    pendingApprovals: approval.pendingCount,
    invokeTool,
    invoke,
    session,
    scope,
    catalog,
  };
}

export function channel() {
  return Object.assign(new ChildProcess(), {
    pid: 1,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
}

export function finish(
  child: ReturnType<typeof channel>,
  code: number | null,
  stdout = "",
  stderr = "",
) {
  child.stdout.end(stdout);
  child.stderr.end(stderr);
  child.emit("close", code, code === null ? "SIGKILL" : null);
}
