import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { once } from "node:events";
import { test } from "node:test";
import type { Intent } from "../../src/application/audit-types";

const target = { id: "test-prod", alias: "test-prod" };
const clientDirectory = "/home/node/.ssh";
const knownHosts = join(clientDirectory, "known_hosts");

await test("hostname honors the enrolled server and leaves trust files unchanged", async (t) => {
  // T12 runs each case with a fresh marker and restores its synthetic keys in the controller.
  assert.equal(process.env.SD_SSH_READY, "ssh-trust");
  assert.equal(process.env.HOME, "/home/node");
  assert.equal(process.env.SD_OUT, "/output");
  const scenario = process.env.SD_SSH_TRUST_CASE;
  assert.ok(
    scenario === "trusted" || scenario === "replaced",
    "expected a selected ssh-trust case",
  );
  const marker = process.env.SD_SSH_TRUST_MARKER;
  assert.ok(marker);
  assert.match(marker, /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
  const expectedHostname = process.env.SD_SSH_TRUST_HOSTNAME;
  assert.ok(expectedHostname);

  // T12 uses node:test. Resolve the app's extensionless TypeScript imports during loading.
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
    { createSshHostname },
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

  const directory = await mkdtemp(join("/tmp", "ssh-trust-"));
  const config = join(clientDirectory, "config");
  const original = await readFile(config, "utf8");
  const agentSocket = join(directory, "agent");
  const agent =
    scenario === "trusted"
      ? spawn("/usr/bin/ssh-agent", ["-D", "-a", agentSocket], {
          stdio: ["ignore", "pipe", "ignore"],
        })
      : undefined;
  const stopped = agent && once(agent, "close");
  if (agent) {
    t.after(async () => {
      agent.kill();
      await stopped;
      await writeFile(config, original);
    });
    await once(agent.stdout!, "data");
    execFileSync("/usr/bin/ssh-add", [join(clientDirectory, "id_ed25519")], {
      env: { PATH: "/usr/bin:/bin", SSH_AUTH_SOCK: agentSocket },
    });
    await writeFile(
      config,
      original
        .replace(
          "Host test-prod\n",
          "Host test-prod\n    ProxyJump test-stage\n    ForwardAgent yes\n    ForwardX11 yes\n    RequestTTY force\n",
        )
        .replaceAll(/IdentityFile .*$/gm, "IdentityFile none")
        .replaceAll("IdentityAgent none", "IdentityAgent SSH_AUTH_SOCK")
        .replaceAll("IdentitiesOnly yes", "IdentitiesOnly no"),
    );
  }
  const aliases = observeSshAliases("/home/node", (snapshot) => session.updateTargets(snapshot));
  const session = createSession(aliases.snapshot(), marker);
  await aliases.refresh();
  const chat = session.openChat("SSH");
  session.setServers(chat, [target.id], session.snapshot().revision);
  const scope = session.scope(chat);
  try {
    const trustBefore = await readFile(knownHosts);
    const auditOptions = {
      sessionId: scope.sessionId,
      now: Date.now,
      maxValueBytes: 1024,
      describe: () => ({ chat: "SSH", target: target.alias }),
    };
    const audit = await openAudit(directory, auditOptions);
    const intents: Intent[] = [];
    const facts = () => ({
      targetIds: new Set([target.id]),
      grants: {
        serverIds: new Set(session.snapshot().chats.find(({ id }) => id === chat)?.serverIds),
        containerDecisions: new Map(),
      },
      resourceAccess: () => "deny" as const,
      isTemplateAllowed: () => true,
    });
    const approval = createApproval({
      current: (scope) => session.current(scope),
      binding: (plan) => ({ documentId: 1, routeRevision: plan.scope.generation }),
      evaluate: (plan) => evaluate(plan, facts()),
      revise: () => undefined,
      publish: () => assert.fail("The trusted hostname template is already approved"),
      maxPending: 1,
      timeoutMs: 2000,
    });
    const catalog = createCatalog(parseManifest);
    const raw: unknown = JSON.parse(
      await readFile(new URL("../../plugins/hostname/plugin.json", import.meta.url), "utf8"),
    );
    const registered = catalog.register(raw);
    if (registered.code !== "OK") assert.fail(registered.message);

    const refusals: { callId: string; code: "HOST_KEY" | "AUTH" }[] = [];
    let attempts = 0;
    const ssh = createSshHostname({
      system: { aliases, ...(agent && { env: { ...process.env, SSH_AUTH_SOCK: agentSocket } }) },
      sshPath: "/usr/bin/ssh",
      session,
      catalog,
      facts,
      reportRefusal: (refusal) => refusals.push(refusal),
      spawn(file, args, options) {
        assert.equal(file, "/usr/bin/ssh");
        assert.equal(options?.shell, false);
        assert.ok(args.includes("StrictHostKeyChecking=yes"));
        assert.deepEqual(args.slice(-2), [target.alias, "/usr/bin/hostname"]);
        const child = spawn(file, [...args], options);
        attempts++;
        return child;
      },
    });
    const execute = createExecution({
      ...ssh,
      session,
      audit: {
        ...audit,
        async prepare(...args) {
          const intent = await audit.prepare(...args);
          intents.push(intent);
          return intent;
        },
      },
      approval,
      maxPending: 1,
      authorizeReplay: (caller, key) =>
        caller.sessionId === key.sessionId && caller.chatId === key.chatId,
    });
    const invokeTool = createToolInvoker(catalog, execute);
    const reply = await invokeTool(scope, {
      key: {
        profileId: "ssh-trust",
        sessionId: scope.sessionId,
        chatId: chat,
        dialogId: "ssh-trust",
        turnId: "turn-1",
        callId: marker,
      },
      toolId: registered.tool.id,
      revision: registered.tool.revision,
      args: { target: target.alias },
    });

    assert.equal(attempts, 1, "expected one SSH process for the selected profile");
    assert.equal(intents.length, 1, "expected one durable intent");
    const intent = intents[0]!;
    assert.deepEqual(await readFile(knownHosts), trustBefore);
    const reopened = await openAudit(directory, auditOptions);
    assert.deepEqual(await reopened.unresolved(), []);
    const final = await reopened.lookup(intent.key);
    assert.equal(final?.kind, "final");
    const entries = await reopened.entries({});
    if (scenario === "trusted") {
      assert.equal(reply.status, "ok");
      assert.ok("output" in reply);
      assert.equal(reply.output?.stdout?.value.trimEnd(), expectedHostname);
      assert.deepEqual(refusals, []);
      assert.equal(entries.length, 1);
      assert.equal(entries[0]?.status, "ok");
      assert.equal(final?.status, "ok");
    } else {
      assert.deepEqual(reply, { status: "notSent" });
      assert.deepEqual(refusals, [{ callId: marker, code: "HOST_KEY" }]);
      assert.deepEqual(entries, []);
      assert.equal(final?.status, "notSent");
    }

    // The controller supplies this marker to the server-side observer and reads its own records.
    await writeFile(`/output/ssh-trust-${scenario}.json`, JSON.stringify({ marker }), {
      flag: "wx",
    });
  } finally {
    aliases.close();
    await session.close();
    await rm(directory, { recursive: true, force: true });
  }
});
