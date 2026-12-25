import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import type { Scope } from "../../src/application/session";
import type { DiffView } from "../../src/application/files";
import type { Facts } from "../../src/domain/policy";

const selected = process.env.SD_SFTP_CASE;

await test(
  "only the confirmed destination changes",
  { skip: process.env.SD_SSH_READY !== "sftp", timeout: 45_000 },
  async (t) => {
    assert.ok(selected && ["stale-destination", "allow", "route-changed"].includes(selected));
    assert.equal(process.env.HOME, "/home/node");
    assert.equal(process.env.SD_OUT, "/output");
    const hook = registerHooks({
      resolve(specifier, context, nextResolve) {
        return nextResolve(
          /^\.\.?\//.test(specifier) && !/\.[a-z]+$/i.test(specifier)
            ? `${specifier}.ts`
            : specifier,
          context,
        );
      },
    });
    const [
      { createApproval },
      { createCatalog },
      { createFileTools, createToolInvoker },
      { createExecution },
      { createSshCommands },
      { createSession },
      { parseManifest },
      { evaluate },
      { openAudit },
      { createSftp },
      { observeSshAliases },
      { leakSites },
      { binaryConfig, configRoot, configPath, fullFileMarker },
    ] = await Promise.all([
      import("../../src/application/approval"),
      import("../../src/application/plugins/catalog"),
      import("../../src/application/plugins/invoke"),
      import("../../src/application/execute"),
      import("../../src/host/ssh/hostname"),
      import("../../src/application/session"),
      import("../../src/contracts/plugin"),
      import("../../src/domain/policy"),
      import("../../src/host/audit/jsonl"),
      import("../../src/host/ssh/sftp"),
      import("../../src/host/ssh/import"),
      import("../fixtures/leaks"),
      import("../fixtures/remote/configs"),
    ]).finally(() => hook.deregister());

    const directory = await mkdtemp("/tmp/sd-sftp-");
    const aliases = observeSshAliases("/home/node", () => {});
    let published = aliases.snapshot();
    const session = createSession(published, `sftp-${selected}`);
    // Publish only on explicit refresh to exercise delays in the background observer.
    const system = {
      aliases: {
        snapshot: () => published,
        async refresh() {
          published = await aliases.refresh();
          session.updateTargets(published);
          return published;
        },
      },
    };
    await system.aliases.refresh();
    const prodConfig = { serverId: "test-prod", path: configPath };
    const stageConfig = { serverId: "test-stage", path: configPath };
    let closeMaster: (() => Promise<void>) | undefined;
    t.after(async () => {
      try {
        await closeMaster?.();
      } finally {
        aliases.close();
        try {
          await session.close();
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      }
    });
    const chat = session.openChat("SFTP");
    const ids = [prodConfig.serverId, stageConfig.serverId];
    session.setServers(chat, ids, session.snapshot().revision);
    let scope = session.scope(chat);
    let denyWrite = false;
    const facts = (): Facts => ({
      targetIds: new Set(ids),
      grants: { serverIds: new Set(ids), containerDecisions: new Map() },
      resourceAccess: (file) =>
        file.kind === "file" && !(denyWrite && file.access === "write") ? "allow" : "deny",
      isTemplateAllowed: () => false,
    });
    const openJournal = () =>
      openAudit(directory, {
        sessionId: scope.sessionId,
        now: Date.now,
        maxValueBytes: 4096,
        describe: ({ action }) => ({
          chat: "SFTP",
          target: action.targetIds.at(-1) ?? "",
          ...(action.kind === "sftp" && {
            paths: [
              action.source.path,
              ...(action.destination ? [action.destination.path] : []),
            ].map((value) => ({ value, sources: ["public"] })),
          }),
        }),
      });
    const audit = await openJournal();
    let onReadPrompt: ((prompt: ApprovalPrompt) => void) | undefined;
    const approval = createApproval({
      current: session.current,
      binding: (plan) => ({ documentId: 1, routeRevision: plan.scope.generation }),
      evaluate: (plan) => evaluate(plan, facts()),
      revise: () => undefined,
      async publish(prompt) {
        if (prompt.effect === "read") {
          assert.equal(prompt.action.kind, "sftp");
          if (onReadPrompt) onReadPrompt(prompt);
          else approval.decide(prompt.id, { kind: "allow" });
          return;
        }
        assert.equal(prompt.action.kind, "sftp");
        assert.equal(prompt.action.source.targetId, stageConfig.serverId);
        assert.equal(prompt.action.destination?.targetId, prodConfig.serverId);
        if (selected.startsWith("stale-")) {
          await writeFile(`/output/${selected}.approval`, "", { flag: "wx" });
          const deadline = Date.now() + 12_000;
          for (;;) {
            if (
              await access(`/output/${selected}.ready`).then(
                () => true,
                () => false,
              )
            )
              break;
            assert.ok(Date.now() < deadline, "controller did not update the fixture");
            await delay(50);
          }
        }
        approval.decide(prompt.id, { kind: "allow" });
      },
      maxPending: 4,
      timeoutMs: 15_000,
    });
    let starts = 0;
    let observeSftp: ((child: ChildProcess) => void) | undefined;
    let probes = 0;
    let atProbe: { index: number; run: () => void } | undefined;
    const open = createSftp({
      system,
      spawn(file, args, options) {
        const child = spawn(file, args, options);
        if (++probes === atProbe?.index) child.once("exit", atProbe.run);
        return child;
      },
      sshPath: "/usr/bin/ssh",
      session,
      onSftpStart(child) {
        starts++;
        observeSftp?.(child);
      },
      controlledRoot: (id) => (ids.some((candidate) => candidate === id) ? configRoot : undefined),
    });
    const catalog = createCatalog(parseManifest);
    const manifest: unknown = JSON.parse(
      await readFile(new URL("../../plugins/nginx-compare/plugin.json", import.meta.url), "utf8"),
    );
    const registered = catalog.register(manifest);
    if (registered.code !== "OK") assert.fail(registered.message);
    const tool = catalog.describe(scope, registered.tool.id);
    assert.ok(tool);
    let operatorView: DiffView | undefined;
    let cards = 0;
    const files = createFileTools(
      catalog,
      () => assert.fail("Unexpected SSH command"),
      {
        audit,
        session,
        approval,
        facts,
        open,
        id: randomUUID,
        maxPending: 4,
        authorizeReplay: (caller, key) =>
          key.profileId !== "forbidden" &&
          key.sessionId === caller.sessionId &&
          key.chatId === caller.chatId,
      },
      (_caller, view) => {
        operatorView = view;
        cards++;
      },
    );
    const diff = await files.compare(scope, stageConfig, prodConfig);
    if (diff.kind !== "different") assert.fail("Expected a comparison");
    assert.deepEqual([diff.from, diff.to], [stageConfig, prodConfig]);
    if (selected === "route-changed") {
      const config = "/home/node/.ssh/config";
      const original = await readFile(config, "utf8");
      const socket = join(directory, "user-master");
      const withMaster = original.replace(
        "Host test-prod\n",
        `Host test-prod\n    ControlMaster auto\n    ControlPath ${socket}\n`,
      );
      const rerouted = withMaster
        .replace("HostName server-1", "HostName server-2")
        .replace("HostKeyAlias server-1", "HostKeyAlias server-2");
      const sshPath = "/usr/bin/ssh";
      const master = (args: string[]) =>
        execFileSync(sshPath, [...args, "--", "test-prod"], {
          stdio: "ignore",
        });
      await writeFile(config, withMaster);
      closeMaster = async () => {
        try {
          master(["-S", socket, "-O", "exit"]);
        } finally {
          await writeFile(config, original);
        }
      };
      master(["-fNT", "-M", "-S", socket]);

      const commandManifest: unknown = JSON.parse(
        await readFile(new URL("../../plugins/ssh-exec/plugin.json", import.meta.url), "utf8"),
      );
      const commandTool = catalog.register(commandManifest);
      if (commandTool.code !== "OK") assert.fail(commandTool.message);
      let card = Promise.withResolvers<ApprovalPrompt>();
      let launches = 0;
      const holdCommand = "printf ready; exec /usr/bin/sleep 30";
      const connected = Promise.withResolvers<{ closed: Promise<unknown[]> }>();
      const commandApproval = createApproval({
        current: session.current,
        binding: (plan) => ({ documentId: 1, routeRevision: plan.scope.generation }),
        evaluate: (plan) => evaluate(plan, facts()),
        revise: () => undefined,
        publish: (prompt) => card.resolve(prompt),
        maxPending: 1,
        timeoutMs: 5_000,
      });
      const ssh = createSshCommands({
        session,
        catalog,
        facts,
        sshPath,
        system,
        classifyOutput: () => ["public"],
        spawn(file, args, options) {
          const child = spawn(file, args, options);
          launches++;
          if (args.at(-1) === holdCommand) {
            const closed = once(child, "close");
            const ready = connected;
            child.stdout!.once("data", () => ready.resolve({ closed }));
          } else {
            assert.deepEqual(args.slice(-3), ["--", "test-prod", "/usr/bin/hostname"]);
          }
          return child;
        },
      });
      const invoke = createToolInvoker(
        catalog,
        createExecution({
          ...ssh,
          session,
          audit,
          approval: commandApproval,
          maxPending: 2,
          authorizeReplay: (caller, key) => caller.chatId === key.chatId,
        }),
      );
      const command = (caller: Scope, alias: string, text = "/usr/bin/hostname") =>
        invoke(caller, {
          key: {
            profileId: "synthetic",
            sessionId: caller.sessionId,
            chatId: caller.chatId,
            dialogId: "route",
            turnId: "route",
            callId: randomUUID(),
          },
          toolId: commandTool.tool.id,
          revision: commandTool.tool.revision,
          args: { target: alias, command: text, purpose: "Check route", details: text },
        });

      const other = session.scope(session.openChat("Other"));
      assert.equal((await command(other, "test-prod")).status, "denied");
      const rejected = command(scope, "test-prod");
      commandApproval.decide((await card.promise).id, { kind: "deny" });
      assert.equal((await rejected).status, "denied");
      assert.equal(launches, 0);

      card = Promise.withResolvers<ApprovalPrompt>();
      const old = command(scope, "test-prod");
      const oldCard = await card.promise;
      await writeFile(config, rerouted);
      commandApproval.decide(oldCard.id, { kind: "allow" });
      assert.equal((await old).status, "denied");
      assert.equal(launches, 0);
      const before = starts;
      const beforeCopyProbe = probes;
      assert.equal((await files.copy(scope, diff.id)).status, "denied");
      assert.equal(starts, before);
      assert.equal(probes, beforeCopyProbe);

      card = Promise.withResolvers<ApprovalPrompt>();
      const approved = command(scope, "test-prod");
      commandApproval.decide((await card.promise).id, { kind: "allow" });
      const result = await approved;
      assert.ok(result.status === "ok" && "output" in result);
      assert.equal(result.output?.stdout?.value.trimEnd(), process.env.SD_SFTP_HOSTNAME);
      assert.equal(launches, 1);
      assert.equal((await files.compare(scope, stageConfig, prodConfig)).kind, "equal");
      assert.equal(starts, before + 2);
      master(["-S", socket, "-O", "check"]);

      const removed = rerouted
        .replace("Host test-prod\n", "Host *\n")
        .replace("Host test-prod test-stage", "Host *");
      const readCard = Promise.withResolvers<ApprovalPrompt>();
      onReadPrompt = readCard.resolve;
      const beforeRemoval = { starts, probes };
      const awaiting = files.compare(scope, stageConfig, prodConfig);
      const pendingRead = await readCard.promise;
      await writeFile(config, removed);
      await system.aliases.refresh();
      assert.equal((await awaiting).kind, "unavailable");
      assert.throws(() => approval.decide(pendingRead.id, { kind: "allow" }));
      assert.equal(starts, beforeRemoval.starts);
      assert.equal(probes, beforeRemoval.probes + 2);

      await writeFile(config, rerouted);
      await system.aliases.refresh();
      session.setServers(chat, ids, session.snapshot().revision);
      scope = session.scope(chat);
      onReadPrompt = (prompt) => {
        atProbe = { index: probes + 2, run: () => writeFileSync(config, removed) };
        approval.decide(prompt.id, { kind: "allow" });
      };
      const beforeProbeRemoval = probes;
      assert.equal((await files.compare(scope, stageConfig, prodConfig)).kind, "unavailable");
      assert.equal(probes, beforeProbeRemoval + 4);
      assert.equal(starts, beforeRemoval.starts);
      scope = session.scope(chat);
      assert.equal((await command(scope, "test-prod")).status, "denied");
      assert.equal((await command(scope, "server-1")).status, "denied");
      assert.equal(launches, 1);
      assert.equal(
        session
          .snapshot()
          .chats.find(({ id }) => id === chat)
          ?.serverIds.includes("test-prod"),
        false,
      );

      await writeFile(config, rerouted);
      await system.aliases.refresh();
      const selectedTargets = (id: string) =>
        session.snapshot().chats.find((entry) => entry.id === id)?.serverIds;
      assert.deepEqual(selectedTargets(chat), [stageConfig.serverId]);
      const second = session.openChat("Same target");
      const independent = session.openChat("Independent");
      session.setServers(chat, ids, session.snapshot().revision);
      session.setServers(second, [prodConfig.serverId], session.snapshot().revision);
      session.setServers(independent, [stageConfig.serverId], session.snapshot().revision);
      const independentScope = session.scope(independent);
      card = Promise.withResolvers<ApprovalPrompt>();
      const running = command(session.scope(chat), prodConfig.serverId, holdCommand);
      const ended = running.then(({ status }) =>
        assert.fail(`SSH ended before revocation: ${status}`),
      );
      commandApproval.decide((await Promise.race([card.promise, ended])).id, { kind: "allow" });
      const sshClient = await Promise.race([connected.promise, ended]);

      onReadPrompt = undefined;
      const connectedSftp = Promise.withResolvers<{ closed: Promise<unknown[]> }>();
      observeSftp = (child) => {
        const closed = once(child, "close");
        const stdout = child.stdout!;
        // Pause after the handshake reply so revocation reaches two open transports.
        stdout.prependOnceListener("readable", () => {
          if (stdout.readableLength && child.kill("SIGSTOP")) connectedSftp.resolve({ closed });
          else connectedSftp.reject(new Error("SFTP closed before revocation"));
        });
      };
      const reading = files.compare(session.scope(second), prodConfig, {
        serverId: prodConfig.serverId,
        path: `${configRoot}/private`,
      });
      const sftpClient = await Promise.race([
        connectedSftp.promise,
        reading.then(({ kind }) => assert.fail(`SFTP ended before revocation: ${kind}`)),
      ]);
      observeSftp = undefined;
      await writeFile(config, removed);
      await system.aliases.refresh();
      assert.deepEqual(await Promise.all([sshClient.closed, sftpClient.closed]), [
        [null, "SIGKILL"],
        [null, "SIGKILL"],
      ]);
      assert.equal((await running).status, "unknown");
      assert.equal((await reading).kind, "unavailable");
      assert.ok(session.current(independentScope));
      await writeFile(config, rerouted);
      await system.aliases.refresh();
      assert.deepEqual(
        [selectedTargets(chat), selectedTargets(second), selectedTargets(independent)],
        [[stageConfig.serverId], [], [stageConfig.serverId]],
      );
      assert.equal((await command(session.scope(second), prodConfig.serverId)).status, "denied");
      assert.equal(launches, 2);
      master(["-S", socket, "-O", "check"]);
      return;
    }

    if (selected === "allow") {
      denyWrite = true;
      assert.equal((await files.copy(scope, diff.id)).status, "denied");
      denyWrite = false;
    }
    const confirmed =
      selected === "allow" ? await files.compare(scope, stageConfig, prodConfig) : diff;
    if (confirmed.kind !== "different") assert.fail("Expected a fresh comparison");
    const beforeCopy = starts;
    assert.equal(
      (await files.copy(scope, confirmed.id)).status,
      selected === "allow" ? "ok" : "notSent",
    );
    assert.equal(starts - beforeCopy, selected === "allow" ? 3 : 2);
    const entries = await audit.entries({});
    const finalComparison = selected === "allow" ? entries.slice(2) : entries;
    assert.deepEqual(
      finalComparison.map((entry) => {
        assert.equal(entry.type, "SFTP");
        return [entry.action, entry.target, entry.status, entry.paths];
      }),
      [
        ["read", stageConfig.serverId, "ok", [stageConfig.path]],
        ["read", prodConfig.serverId, "ok", [prodConfig.path]],
        ...(selected === "allow"
          ? [["copy", prodConfig.serverId, "ok", [stageConfig.path, prodConfig.path]]]
          : []),
      ],
    );

    if (selected === "allow") {
      const route = await open(scope, [prodConfig]);
      try {
        const file = {
          kind: "file",
          targetId: prodConfig.serverId,
          path: prodConfig.path,
          access: "read",
        } as const;
        assert.deepEqual(
          await route.transfer(
            {
              scope,
              callId: "fixture-download",
              utilityVersion: "1.0.0",
              delivery: "private",
              effect: "read",
              action: { kind: "sftp", targetIds: [file.targetId], resources: [file], source: file },
            },
            {
              kind: "read",
              current: () => true,
              receive: (bytes) => assert.deepEqual([...bytes], [...binaryConfig]),
            },
          ),
          { status: "ok" },
        );
      } finally {
        await route.release();
      }

      assert.equal((await files.compare(scope, stageConfig, prodConfig)).kind, "equal");
      const call = {
        key: {
          profileId: "test",
          sessionId: scope.sessionId,
          chatId: chat,
          dialogId: "test",
          turnId: "test",
          callId: "compare",
        },
        toolId: tool.id,
        revision: tool.revision,
        args: {
          from_server_id: stageConfig.serverId,
          to_server_id: prodConfig.serverId,
          from_path: `${configRoot}/private`,
          to_path: `${configRoot}/private`,
        },
      };
      const beforeTool = starts;
      const [modelReply, concurrent] = await Promise.all([
        files.invoke(scope, call),
        files.invoke(scope, call),
      ]);
      assert.deepEqual(
        [modelReply, concurrent, await files.invoke(scope, call)],
        Array(3).fill({ status: "ok" }),
      );
      assert.deepEqual(
        await files.invoke(scope, { ...call, key: { ...call.key, profileId: "forbidden" } }),
        { status: "denied" },
      );
      assert.deepEqual(
        await files.invoke(scope, { ...call, args: { ...call.args, to_path: prodConfig.path } }),
        { status: "denied", code: "ID_REUSED" },
      );
      assert.equal(starts - beforeTool, 2);
      assert.equal(cards, 1);
      assert.equal((operatorView as DiffView | undefined)?.kind, "different");

      const logs = await Promise.all(
        (await readdir(directory, { recursive: true }))
          .filter((name) => name.endsWith(".jsonl"))
          .map((name) => readFile(join(directory, name), "utf8")),
      );
      assert.deepEqual(leakSites({ modelReply, operatorView, logs }, [fullFileMarker]), []);
    }
  },
);
