import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { createApproval } from "../../src/application/approval";
import { createExecution } from "../../src/application/execute";
import { createCatalog } from "../../src/application/plugins/catalog";
import { createToolInvoker, createToolPreparation } from "../../src/application/plugins/invoke";
import { createSession } from "../../src/application/session";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import { parseManifest } from "../../src/contracts/plugin";
import { evaluate } from "../../src/domain/policy";
import { openAudit } from "../../src/host/audit/jsonl";
import { attachDynamicTools } from "../../src/host/codex/dynamic";
import { createPluginWorkspace } from "../../src/host/plugins/workspace";
import { settleIO } from "../fixtures/codex/peer";
import { threadId, toolPeer, turnId } from "../fixtures/codex/tool-call";
import { controlledExecutor } from "../fixtures/executor";
import { gate } from "../fixtures/gate";
import { versionDirectory } from "../fixtures/plugins/versions";
import { prod, stage, targets } from "../fixtures/session";

async function setup(atBarrier = false, toolId: "hostname" | "ssh-command" = "hostname") {
  const directory = await mkdtemp(join(tmpdir(), "tool-races-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const session = createSession(targets, "fixture-session");
  const chatId = session.openChat("A");
  session.setServers(chatId, [prod.id, stage.id]);
  const scope = session.scope(chatId);
  const profileId = "fixture-profile";
  const catalog = createCatalog(parseManifest);
  const raw: unknown = JSON.parse(
    await readFile(new URL(`../../plugins/${toolId}/plugin.json`, import.meta.url), "utf8"),
  );
  expect(catalog.register(raw)).toMatchObject({ code: "OK" });
  const tool = catalog.describe(scope, toolId);
  if (!tool) throw new Error("Expected hostname fixture");

  const audit = await openAudit(directory, {
    sessionId: scope.sessionId,
    now: Date.now,
    maxValueBytes: 1024,
    describe: ({ action }) => ({ chat: "A", target: action.targetIds[0] ?? "" }),
  });
  const barrier = gate();
  const prepare = vi.fn<typeof audit.prepare>(async (plan, identity) => {
    const intent = await audit.prepare(plan, identity);
    if (atBarrier) await barrier.wait();
    return intent;
  });
  const executor = controlledExecutor();
  const facts = () => ({
    targetIds: new Set([prod.id, stage.id]),
    grants: { serverIds: new Set([prod.id, stage.id]), containerDecisions: new Map() },
    resourceAccess: () => "deny" as const,
    isTemplateAllowed: () => false,
  });
  const prompts: ApprovalPrompt[] = [];
  const approval = createApproval({
    current: (candidate) => session.current(candidate),
    binding: (plan) => ({ documentId: 1, routeRevision: plan.scope.generation }),
    evaluate: (plan) => evaluate(plan, facts()),
    revise: () => undefined,
    publish: (prompt) => {
      prompts.push(prompt);
    },
    maxPending: 8,
    timeoutMs: 2000,
  });
  const execute = createExecution({
    session,
    audit: { ...audit, prepare },
    executor,
    approval,
    maxPending: 8,
    authorizeReplay: (actual, key) => actual === scope && actual.chatId === key.chatId,
    prepareAction: createToolPreparation(catalog, {
      facts,
      resolveTarget: (alias) => targets.find((target) => target.alias === alias),
    }),
  });
  const invokeTool = vi.fn(createToolInvoker(catalog, execute));
  const peer = await toolPeer();
  const router = attachDynamicTools(peer.transport, {
    profileId,
    scope,
    threadId,
    tools: { search: catalog.search, describe: catalog.describe, invokeTool },
  });
  onTestFinished(async () => {
    router.close();
    peer.close();
    barrier.release();
    executor.complete();
    await session.close();
  });
  router.start(turnId);
  const args = {
    toolId: tool.id,
    revision: tool.revision,
    args: { target: prod.alias, ...(toolId === "ssh-command" && { command: "whoami" }) },
  };
  return {
    approval,
    prompts,
    audit,
    invokeTool,
    args,
    barrier,
    executor,
    peer,
    prepare,
    session,
    scope,
    tool,
    async nextPrompt(this: void) {
      await vi.waitFor(() => expect(prompts.length).toBeGreaterThan(0));
      const prompt = prompts.shift();
      if (!prompt) throw new Error("Expected operator prompt");
      return prompt;
    },
    actionKey: JSON.stringify([
      profileId,
      scope.sessionId,
      chatId,
      threadId,
      turnId,
      "call",
      "tool",
    ]),
  };
}

test("one operation for two waiting RPCs", async () => {
  const fixture = await setup();
  const { args, executor, approval, invokeTool, peer } = fixture;
  peer.call(1, "execute_tool", args);
  peer.call(2, "execute_tool", args);
  peer.item("execute_tool", args);
  const prompt = await fixture.nextPrompt();
  peer.withdraw(1);
  await settleIO();
  approval.decide(prompt.id, { kind: "allow" });
  await executor.entered;
  executor.complete();
  await vi.waitFor(() =>
    expect(peer.replies()).toEqual([
      {
        id: 2,
        result: { success: true, contentItems: [{ type: "inputText", text: '{"status":"ok"}' }] },
      },
    ]),
  );
  expect(invokeTool).toHaveBeenCalledTimes(1);
  expect(executor.starts).toHaveLength(1);
});

test.each([false, true])(
  "after consent on the journal barrier, second recipient remains: %s",
  async (remaining) => {
    const fixture = await setup(true);
    const { args, executor, approval, barrier, peer, audit, actionKey } = fixture;
    peer.item("execute_tool", args);
    peer.call(1, "execute_tool", args);
    if (remaining) peer.call(2, "execute_tool", args);
    approval.decide((await fixture.nextPrompt()).id, { kind: "allow" });
    await barrier.entered;
    peer.withdraw(1);
    await settleIO();
    barrier.release();
    executor.complete();
    await vi.waitFor(async () => {
      expect(await audit.lookup(actionKey)).toMatchObject({
        kind: "final",
        status: remaining ? "ok" : "notSent",
      });
    });
    expect(executor.starts).toHaveLength(remaining ? 1 : 0);
    if (remaining) await vi.waitFor(() => expect(peer.replies()).toHaveLength(1));
    expect(peer.replies()).toEqual(remaining ? [expect.objectContaining({ id: 2 })] : []);
    expect(await audit.entries({})).toHaveLength(remaining ? 1 : 0);
  },
);

test("withdrawal before the item cancels the wait even if the item arrives later", async () => {
  const { args, invokeTool, peer } = await setup();
  peer.call(1, "execute_tool", args);
  peer.withdraw(1);
  peer.item("execute_tool", args);
  peer.call(2, "execute_tool", args);
  await settleIO();
  expect(invokeTool).not.toHaveBeenCalled();
  expect(peer.replies()).toEqual([
    expect.objectContaining({
      id: 2,
      result: expect.objectContaining({ success: false }),
    }),
  ]);
});

test.each([false, true])(
  "execution keeps the revised target when switching chats, withdrawn after start: %s",
  async (withdrawn) => {
    const fixture = await setup();
    const { args, approval, executor, peer, prepare, session, scope, audit, actionKey, tool } =
      fixture;
    peer.call(1, "execute_tool", args);
    peer.item("execute_tool", args);
    const first = await fixture.nextPrompt();
    const other = session.scope(session.openChat("B"));
    expect(other.chatId).not.toBe(scope.chatId);
    approval.decide(first.id, { kind: "edit", input: { ...args, args: { target: stage.alias } } });
    const next = await fixture.nextPrompt();
    expect(next.targetIds).toEqual([stage.id]);
    approval.decide(next.id, { kind: "allow" });
    await executor.entered;
    expect(executor.starts).toEqual([
      expect.objectContaining({
        scope,
        utilityVersion: tool.version,
        action: expect.objectContaining({ targetIds: [stage.id] }),
      }),
    ]);
    if (withdrawn) {
      peer.withdraw(1);
      await settleIO();
    }
    executor.complete();
    await vi.waitFor(async () => {
      expect(await audit.lookup(actionKey)).toMatchObject({
        kind: "final",
        status: "ok",
        serverId: stage.id,
        fingerprint: audit.fingerprint(tool.version, args),
      });
    });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(await audit.entries({ chatId: scope.chatId })).toHaveLength(1);
    expect(await audit.entries({ chatId: other.chatId })).toHaveLength(0);
    if (withdrawn) {
      expect(peer.replies()).toEqual([]);
    } else {
      await vi.waitFor(() =>
        expect(peer.replies()).toEqual([
          expect.objectContaining({
            id: 1,
            result: expect.objectContaining({
              success: true,
              contentItems: [{ type: "inputText", text: expect.stringContaining('"edited":true') }],
            }),
          }),
        ]),
      );
    }
  },
);

test.each([false, true])(
  "development handoff holds RPC authority until transfer (withdrawn: %s)",
  async (withdrawn) => {
    const { approval, args, executor, peer, nextPrompt } = await setup(false, "ssh-command");
    const project = await versionDirectory();
    onTestFinished(project.close);
    const workspace = createPluginWorkspace({
      projectRoot: project.root,
      stateRoot: project.root,
      catalog: createCatalog(parseManifest),
      installer: "/unused",
      beginInstall: () => () => {},
    });
    peer.call("develop", "execute_tool", args);
    peer.item("execute_tool", args);
    const { id } = await nextPrompt();
    const barrier = gate();
    const transfer = approval.develop(id, async (resolution, current) => {
      await barrier.wait();
      return workspace.editPlugin({ id: "handoff", resolution, includeSource: true }, current);
    });
    const outcome = withdrawn
      ? expect(transfer).rejects.toThrow("DENIED")
      : expect(transfer).resolves.toMatchObject({ id: "handoff", source: "whoami" });
    try {
      await settleIO();
      expect(peer.replies()).toEqual([]);
      expect(() => approval.decide(id, { kind: "allow" })).toThrow(
        "Development transfer in progress",
      );
      if (withdrawn) {
        peer.withdraw("develop");
        await settleIO();
      }
    } finally {
      barrier.release();
    }
    await outcome;
    if (withdrawn) expect(await workspace.readDraft("handoff")).toBeUndefined();
    else {
      expect((await workspace.readDraft("handoff"))?.draft.source).toBe("whoami");
      await vi.waitFor(() =>
        expect(peer.replies()).toMatchObject([
          {
            id: "develop",
            result: {
              success: false,
              contentItems: [{ text: '{"status":"denied"}' }],
            },
          },
        ]),
      );
    }
    expect(executor.starts).toHaveLength(0);
  },
);
