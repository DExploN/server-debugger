import { rename, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import stockHostname from "../../src/main/stock-plugins/hostname/plugin.json";
import { createApproval } from "../../src/application/approval";
import { createExecution } from "../../src/application/execute";
import { createToolInvoker, createToolPreparation } from "../../src/application/plugins/invoke";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import { evaluate, type Facts } from "../../src/domain/policy";
import { templateKey } from "../../src/domain/action";
import { readCommandRevision } from "../../src/domain/read-command";
import { watchPlugins } from "../../src/host/plugins/watch";
import { sdkFixture } from "../fixtures/sdk";
import { prod } from "../fixtures/session";
import { versionDirectory } from "../fixtures/plugins/versions";

const { allowedArgs: _allowedArgs, ...hostname } = stockHostname;

test("reload requires a fresh edition grant and discards unanswered decisions on update or removal", async () => {
  const f = await sdkFixture();
  const id = "hostname.fixture";
  const files = await versionDirectory(id);
  await files.write("plugin.json", JSON.stringify({ ...hostname, id }));
  const report = vi.fn();
  const watch = watchPlugins({
    projectRoot: files.root,
    catalog: f.catalog,
    report,
    intervalMs: 60_000,
  });
  const current = () => f.catalog.describe(f.scope, id);
  const grants = new Set<string>();
  const facts = (): Facts => ({
    targetIds: new Set([prod.id]),
    grants: { serverIds: new Set([prod.id]), containerDecisions: new Map() },
    resourceAccess: () => "deny",
    isTemplateAllowed: (key) => grants.has(key),
  });
  let shown = Promise.withResolvers<ApprovalPrompt>();
  const publish = vi.fn((prompt: ApprovalPrompt) => shown.resolve(prompt));
  const approval = createApproval({
    current: (scope) => f.session.current(scope),
    binding: () => ({ documentId: 1, routeRevision: 1 }),
    evaluate: (plan) => evaluate(plan, facts()),
    revise: () => undefined,
    publish,
    allowTemplate(template) {
      grants.add(templateKey(template));
    },
    maxPending: 3,
    timeoutMs: 2000,
  });
  const entered = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<{ status: "ok" }>();
  const start = vi.fn(() => Promise.resolve({ status: "ok" as const }));

  const prepare = createToolPreparation(f.catalog, { resolveTarget: () => prod, facts });
  const invoke = createToolInvoker(
    f.catalog,
    createExecution({
      session: f.session,
      audit: f.audit,
      approval,
      maxPending: 3,
      authorizeReplay: () => true,
      prepareAction: prepare,
      executor: { start },
    }),
  );
  function call(callId: string) {
    return {
      toolId: id,
      revision: current()!.revision,
      key: { ...f.key, callId },
      args: { target: prod.alias },
    };
  }
  try {
    await watch.ready;
    expect(current()?.templates).toEqual([
      { id: "hostname", target: "target", executable: "hostname", args: [] },
    ]);
    const obsolete = call("old-revision");
    const prefix = `${readCommandRevision}-`;
    expect(obsolete.revision.startsWith(prefix)).toBe(true);
    await expect(
      invoke(f.scope, { ...obsolete, revision: obsolete.revision.slice(prefix.length) }),
    ).resolves.toMatchObject({ status: "denied", code: "STALE" });
    expect(start).not.toHaveBeenCalled();
    const pending = invoke(f.scope, call("old"));
    const old = await shown.promise;
    const initial = await prepare(f.scope, {
      ...call("review"),
      input: { toolId: id, revision: current()!.revision, args: { target: prod.alias } },
      key: { ...f.key, actionId: "tool" },
      utilityVersion: hostname.version,
    });
    if (initial.plan.action.kind !== "ssh" || initial.plan.action.command.kind !== "template")
      throw new Error("Expected an SSH template");
    grants.add(templateKey(initial.plan.action.command.template));

    const migrated = { ...hostname, id, description: "Changed description" };
    await files.write("plugin.json", JSON.stringify(migrated));
    await watch.scan();
    expect(() => approval.decide(old.id, { kind: "allow" })).toThrow("no longer active");
    await expect(pending).resolves.toMatchObject({ status: "denied" });
    expect(start).not.toHaveBeenCalled();
    shown = Promise.withResolvers<ApprovalPrompt>();
    const ungranted = invoke(f.scope, call("new-edition"));
    const fresh = await shown.promise;
    if (!fresh.templateId) throw new Error("Expected a fresh template approval");
    approval.decideTemplate(fresh.templateId, true);
    await expect(ungranted).resolves.toMatchObject({ status: "denied" });
    expect(start).not.toHaveBeenCalled();
    await expect(invoke(f.scope, call("granted-edition"))).resolves.toMatchObject({ status: "ok" });
    expect(publish).toHaveBeenCalledTimes(2);

    const widened = {
      ...migrated,
      input: {
        target: { ...hostname.input.target, maxLength: hostname.input.target.maxLength + 1 },
      },
    };
    start.mockImplementationOnce(() => {
      entered.resolve();
      return complete.promise;
    });
    const started = invoke(f.scope, call("started-before-update"));
    await Promise.race([
      entered.promise,
      started.then(() => {
        throw new Error("Expected granted action to start");
      }),
    ]);
    shown = Promise.withResolvers<ApprovalPrompt>();
    await files.write("plugin.json", JSON.stringify(widened));
    await watch.scan();
    complete.resolve({ status: "ok" });
    await expect(started).resolves.toMatchObject({ status: "ok" });
    const waiting = invoke(f.scope, call("wider-template"));
    const prompt = await shown.promise;
    expect(publish).toHaveBeenCalledTimes(3);
    const pluginRoot = join(files.root, "plugins");
    const replacement = join(files.root, "previous-plugins");
    const beforeRemoval = current()!.revision;
    await rename(pluginRoot, replacement);
    await symlink(replacement, pluginRoot);
    await watch.scan();
    expect(current()?.revision).toBe(beforeRemoval);
    expect(approval.pendingCount()).toBe(1);
    await unlink(pluginRoot);
    await watch.scan();
    expect(() => approval.decide(prompt.id, { kind: "allow" })).toThrow("no longer active");
    await expect(waiting).resolves.toMatchObject({ status: "denied" });
    expect(start).toHaveBeenCalledTimes(2);
    expect(current()).toBeUndefined();

    await rename(replacement, pluginRoot);
    await watch.scan();
    expect(current()).toMatchObject({ description: widened.description });
    expect(current()!.revision).not.toBe(beforeRemoval);
    await files.write(
      "plugin.json",
      JSON.stringify({
        ...widened,
        templates: [{ ...widened.templates[0], executable: "/usr/bin/hostname" }],
      }),
    );
    await watch.scan();
    expect(report).toHaveBeenCalledWith(id, "Use a short utility name in templates.executable");
    expect(current()).toBeUndefined();
    await files.write("plugin.json", "{");
    await watch.scan();
    expect(report).toHaveBeenCalledWith(id, "INVALID_JSON");
    expect(current()).toBeUndefined();
  } finally {
    complete.resolve({ status: "ok" });
    await watch.close();
    await files.close();
    await f.session.close();
  }
});
