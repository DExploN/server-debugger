import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createApproval } from "../../src/application/approval";
import { createExecution } from "../../src/application/execute";
import { createCatalog } from "../../src/application/plugins/catalog";
import { createToolInvoker, createToolPreparation } from "../../src/application/plugins/invoke";
import { createSession } from "../../src/application/session";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import { parseManifest } from "../../src/contracts/plugin";
import { evaluate, type Facts } from "../../src/domain/policy";
import { openAudit } from "../../src/host/audit/jsonl";
import { openTemplateGrants } from "../../src/host/storage/template-grants";
import { controlledExecutor } from "../fixtures/executor";
import { prod } from "../fixtures/session";

test("a legacy hostname alias keeps its reviewed template grant after a description change", async () => {
  const manifest = JSON.parse(
    await readFile(
      new URL("../../src/main/stock-plugins/hostname/plugin.json", import.meta.url),
      "utf8",
    ),
  ) as Record<string, unknown>;
  const profile = await mkdtemp(join(tmpdir(), "server-debugger-hostname-"));
  const sessionId = "hostname";
  const session = createSession([prod], sessionId);
  try {
    const chatId = session.openChat("Hostname");
    session.setServers(chatId, [prod.id]);
    const scope = session.scope(chatId);
    const grantsFile = join(profile, "template-grants.json");
    let grants = await openTemplateGrants(grantsFile);
    const facts: Facts = {
      targetIds: new Set([prod.id]),
      grants: { serverIds: new Set([prod.id]), containerDecisions: new Map() },
      resourceAccess: () => "deny",
      isTemplateAllowed: (key) => grants.has(key),
    };
    const audit = await openAudit(profile, {
      sessionId,
      now: Date.now,
      maxValueBytes: 1024,
      maxJournalBytes: 100_000,
      describe: () => ({ chat: "Hostname", target: prod.alias }),
    });
    const executor = controlledExecutor();
    executor.complete();
    const consent = Promise.withResolvers<ApprovalPrompt>();
    const publish = vi.fn(consent.resolve);
    const approval = createApproval({
      current: (caller) => session.current(caller),
      binding: (plan) => ({ documentId: 1, routeRevision: plan.scope.generation }),
      evaluate: (plan) => evaluate(plan, facts),
      revise: () => undefined,
      publish,
      maxPending: 4,
      timeoutMs: 2000,
    });
    function register(raw: unknown) {
      const catalog = createCatalog(parseManifest);
      const { allowedArgs: _allowedArgs, ...legacy } = raw as Record<string, unknown>;
      catalog.register({ ...legacy, id: "hostname.legacy" });
      const tool = catalog.describe(scope, "hostname.legacy");
      if (!tool) throw new Error("Hostname was not published");
      const execute = createExecution({
        session,
        audit,
        executor,
        approval,
        maxPending: 4,
        authorizeReplay: (caller, key) =>
          key.sessionId === caller.sessionId && key.chatId === caller.chatId,
        prepareAction: createToolPreparation(catalog, {
          resolveTarget: (alias: string) => (alias === prod.alias ? prod : undefined),
          facts: () => facts,
        }),
      });
      const invokeTool = createToolInvoker(catalog, execute);
      return {
        tool,
        invoke: (callId: string) =>
          invokeTool(scope, {
            key: {
              profileId: "fixture-profile",
              sessionId,
              chatId,
              dialogId: "diagnostics",
              turnId: "turn-1",
              callId,
            },
            toolId: tool.id,
            revision: tool.revision,
            args: { target: prod.alias },
          }),
      };
    }

    const initial = register(manifest);
    const once = initial.invoke("once");
    const shown = await Promise.race([consent.promise, once.then(() => undefined)]);
    if (!shown || shown.action.kind !== "ssh" || shown.action.command.kind !== "template") {
      throw new Error("Expected a consent prompt for the hostname template");
    }
    const { template } = shown.action.command;
    expect(template).toMatchObject({ executable: "hostname", args: [], effect: "read" });
    const review = grants.review(template);
    expect(grants.has(review.key)).toBe(false);
    expect(executor.starts).toHaveLength(0);
    approval.decide(shown.id, { kind: "allow" });
    expect(await once).toMatchObject({ status: "ok" });
    expect(grants.has(review.key)).toBe(false);

    review.allowTemplate(review.key);
    grants = await openTemplateGrants(grantsFile);
    expect(grants.has(review.key)).toBe(true);
    expect(await initial.invoke("reviewed")).toMatchObject({ status: "ok" });

    const description = "Read the host name for inventory";
    const updated = register({ ...manifest, description });
    expect(updated.tool.description).toBe(description);
    expect(await updated.invoke("updated")).toMatchObject({ status: "ok" });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(executor.starts).toHaveLength(3);
    expect(await audit.entries({})).toHaveLength(3);
  } finally {
    await session.close();
    await rm(profile, { recursive: true, force: true });
  }
});
