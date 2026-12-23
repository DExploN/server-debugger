import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { DiffView } from "../../src/application/files";
import type { Facts } from "../../src/domain/policy";

const selected = process.env.SD_SFTP_CASE;

await test(
  "only the confirmed destination changes",
  { skip: process.env.SD_SSH_READY !== "sftp", timeout: 45_000 },
  async (t) => {
    assert.ok(
      selected &&
        ["cancel", "stale-source", "stale-destination", "direction", "allow"].includes(selected),
    );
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
      { createFileTools },
      { createSession },
      { parseManifest },
      { evaluate },
      { openAudit },
      { createSftp },
      { leakSites },
      { binaryConfig, configRoot, configTargets, fullFileMarker, prodConfig, stageConfig },
    ] = await Promise.all([
      import("../../src/application/approval"),
      import("../../src/application/plugins/catalog"),
      import("../../src/application/plugins/invoke"),
      import("../../src/application/session"),
      import("../../src/contracts/plugin"),
      import("../../src/domain/policy"),
      import("../../src/host/audit/jsonl"),
      import("../../src/host/ssh/sftp"),
      import("../fixtures/leaks"),
      import("../fixtures/remote/configs"),
    ]).finally(() => hook.deregister());

    const directory = await mkdtemp("/tmp/sd-sftp-");
    const session = createSession(configTargets, `sftp-${selected}`);
    t.after(async () => {
      try {
        await session.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
    const chat = session.openChat("SFTP");
    const ids = configTargets.map(({ id }) => id);
    session.setServers(chat, ids);
    const scope = session.scope(chat);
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
    const approval = createApproval({
      current: () => session.current(scope),
      binding: () => ({ documentId: 1, routeRevision: scope.generation }),
      evaluate: (plan) => evaluate(plan, facts()),
      revise: () => undefined,
      async publish(prompt) {
        if (prompt.effect === "read") {
          assert.equal(prompt.action.kind, "sftp");
          approval.decide(prompt.id, { kind: "allow" });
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
        if (selected === "direction") {
          approval.decide(prompt.id, {
            kind: "edit",
            input: { from: prodConfig, to: stageConfig },
          });
        } else {
          approval.decide(prompt.id, { kind: selected === "cancel" ? "deny" : "allow" });
        }
      },
      maxPending: 4,
      timeoutMs: 15_000,
    });
    let starts = 0;
    const open = createSftp({
      profile: { directory: "/home/node/.ssh", configFile: "config", targets: configTargets },
      sshPath: "/usr/bin/ssh",
      session,
      onSftpStart: () => {
        starts++;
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
      selected === "allow" ? "ok" : selected.startsWith("stale-") ? "notSent" : "denied",
    );
    assert.equal(
      starts - beforeCopy,
      selected === "allow" ? 3 : selected.startsWith("stale-") ? 2 : 0,
    );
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

      const reopened = await openJournal();
      for (const [ref, expected] of [
        [prodConfig, 1],
        [stageConfig, 0],
      ] as const) {
        assert.equal(
          (await reopened.entries({ serverId: ref.serverId })).filter(
            (entry) => entry.type === "SFTP" && entry.action === "copy",
          ).length,
          expected,
        );
      }
      const limit = `${configRoot}/limit`;
      assert.equal(
        (
          await files.compare(
            scope,
            { ...stageConfig, path: limit },
            { ...prodConfig, path: limit },
          )
        ).kind,
        "equal",
      );

      const locked = `${configRoot}/locked`;
      const lockedDiff = await files.compare(
        scope,
        { ...stageConfig, path: locked },
        {
          ...prodConfig,
          path: locked,
        },
      );
      if (lockedDiff.kind !== "different") assert.fail("Expected different read-only files");
      assert.deepEqual(await files.copy(scope, lockedDiff.id), {
        status: "error",
        reason: "PERMISSION",
      });
      assert.deepEqual(await files.copy(scope, lockedDiff.id), { status: "denied", code: "STALE" });

      for (const name of ["large", "unreadable"]) {
        const path = `${configRoot}/${name}`;
        assert.equal(
          (await files.compare(scope, { ...stageConfig, path }, { ...prodConfig, path })).kind,
          "unavailable",
        );
      }
      const failures = (await audit.entries({})).slice(-2);
      assert.deepEqual(
        failures.map(({ status, truncated }) => [status, truncated]),
        [
          ["error", true],
          ["error", false],
        ],
      );
      const logs = await Promise.all(
        (await readdir(directory, { recursive: true }))
          .filter((name) => name.endsWith(".jsonl"))
          .map((name) => readFile(join(directory, name), "utf8")),
      );
      assert.deepEqual(leakSites({ modelReply, operatorView, logs }, [fullFileMarker]), []);
    }
  },
);
