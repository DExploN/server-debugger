import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import type { Intent } from "../../src/application/audit-types";

const target = { id: "server-1", alias: "test-prod" };
const clientDirectory = "/home/node/.ssh";
const knownHosts = join(clientDirectory, "known_hosts");
const profile = { directory: clientDirectory, configFile: "config", targets: [target] };

await test("hostname honors the enrolled server and leaves trust files unchanged", async () => {
  // T12 runs each case with a fresh marker and restores its synthetic keys in the controller.
  assert.equal(process.env.SD_SSH_READY, "ssh-trust");
  assert.equal(process.env.HOME, "/home/node");
  assert.equal(process.env.SD_OUT, "/output");
  const scenario = process.env.SD_SSH_TRUST_CASE;
  assert.ok(
    scenario === "trusted" ||
      scenario === "missing" ||
      scenario === "replaced" ||
      scenario === "bad-client",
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

  const directory = await mkdtemp(join("/tmp", "ssh-trust-"));
  const session = createSession(profile.targets, marker);
  const chat = session.openChat("SSH");
  session.setServers(chat, [target.id]);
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
      profile,
      sshPath: "/usr/bin/ssh",
      session,
      catalog,
      facts,
      reportRefusal: (refusal) => refusals.push(refusal),
      spawn(file, args, options) {
        assert.equal(file, "/usr/bin/ssh");
        assert.equal(options?.shell, false);
        assert.ok(args.includes("-F"), "expected an explicit pinned config");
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
      assert.deepEqual(refusals, [
        { callId: marker, code: scenario === "bad-client" ? "AUTH" : "HOST_KEY" },
      ]);
      assert.deepEqual(entries, []);
      assert.equal(final?.status, "notSent");
    }

    // The controller supplies this marker to the server-side observer and reads its own records.
    await writeFile(`/output/ssh-trust-${scenario}.json`, JSON.stringify({ marker }), {
      flag: "wx",
    });
  } finally {
    await session.close();
    await rm(directory, { recursive: true, force: true });
  }
});
