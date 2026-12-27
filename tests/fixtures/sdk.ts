import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, vi } from "vitest";
import hostname from "../../plugins/hostname/plugin.json";
import cat from "../../plugins/cat/plugin.json";
import compare from "../../plugins/nginx-compare/plugin.json";
import sshCommand from "../../plugins/ssh-exec/plugin.json";
import grep from "../../plugins/grep/plugin.json";
import tail from "../../plugins/tail/plugin.json";
import { createApproval } from "../../src/application/approval";
import { createExecution } from "../../src/application/execute";
import { createFiles } from "../../src/application/files";
import { createToolInvoker, createToolPreparation } from "../../src/application/plugins/invoke";
import { createSdk } from "../../src/application/plugins/sdk";
import type { SdkPorts } from "../../src/application/plugins/sdk";
import type { Scope } from "../../src/application/session";
import type { ApprovalPrompt } from "../../src/contracts/approval";
import type { SdkToolSpec } from "../../src/contracts/plugin";
import type { FormPrompt, SdkCapability } from "../../src/contracts/sdk";
import type { Facts } from "../../src/domain/policy";
import { prod, targets } from "./session";
import { createCatalog } from "../../src/application/plugins/catalog";
import { createResults } from "../../src/application/results";
import { createSession } from "../../src/application/session";
import { parseManifest } from "../../src/contracts/plugin";
import { openAudit } from "../../src/host/audit/jsonl";

const all = [
  "ssh",
  "ssh-proposal",
  "files",
  "pipeline",
  "form",
  "editor",
  "table",
  "results",
  "invoke",
] as const satisfies readonly SdkCapability[];
export const publicRow = "sdk-public-row";
export const source = { serverId: prod.id, path: "/fixture/source" };
export const destination = { serverId: prod.id, path: "/fixture/destination" };
export const privateOutput = "sdk-private-output";
export const secretOutput = "sdk-secret-output";
const encode = (value: string) => new TextEncoder().encode(value);

export async function sdkFixture(
  options: {
    maxCalls?: number;
    maxDepth?: number;
    grants?: readonly SdkCapability[];
    finalPrepare?: () => Promise<void>;
    afterRead?: () => Promise<void>;
  } = {},
) {
  const directory = await mkdtemp(join(tmpdir(), "server-debugger-sdk-"));
  const session = createSession(targets, "sdk-fixture");
  onTestFinished(async () => {
    await session.close();
    await rm(directory, { recursive: true, force: true });
  });
  const chat = (title: string) => {
    const id = session.openChat(title);
    session.setServers(id, [prod.id]);
    return session.scope(id);
  };
  const scope = chat("Owner");
  const foreign = chat("Foreign");
  const results = createResults(session);
  const audit = await openAudit(directory, {
    sessionId: scope.sessionId,
    now: Date.now,
    maxValueBytes: 4096,
    describe: ({ action }) => ({ chat: "Fixture", target: action.targetIds[0] ?? "" }),
  });
  const catalog = createCatalog(parseManifest);
  for (const manifest of [hostname, cat, compare, sshCommand, grep, tail]) {
    if (catalog.register(manifest).code !== "OK") throw new Error("Unavailable test manifest");
  }

  const actionPrompts: ApprovalPrompt[] = [];
  const approval = createApproval({
    current: (scope) => session.current(scope),
    binding: (plan) => ({ documentId: 1, routeRevision: plan.scope.generation }),
    evaluate: () => "auto",
    revise: () => undefined,
    publish: (prompt) => {
      actionPrompts.push(prompt);
    },
    maxPending: 16,
    timeoutMs: 2000,
  });
  const facts = (owner: Scope): Facts => ({
    targetIds: new Set([prod.id]),
    grants: {
      serverIds: new Set(session.snapshot().chats.find(({ id }) => id === owner.chatId)?.serverIds),
      containerDecisions: new Map(),
    },
    resourceAccess: ({ targetId }) => (targetId === prod.id ? "allow" : "deny"),
    isTemplateAllowed: () => true,
  });
  const sshStarts = vi.fn(() =>
    Promise.resolve({
      status: "ok" as const,
      stdout: { value: publicRow, sources: ["public"] as const },
      stderr: { value: privateOutput, sources: ["private"] as const },
      errorText: { value: secretOutput, sources: ["secret"] as const },
    }),
  );
  const authorize = (owner: Scope, key: { sessionId: string; chatId: string; dialogId: string }) =>
    owner.sessionId === key.sessionId && owner.chatId === key.chatId && key.dialogId === "dialog";
  const common = { session, audit, approval, results, maxPending: 16, authorizeReplay: authorize };
  const prepare = createToolPreparation(catalog, {
    resolveTarget: (alias) => (alias === prod.alias ? prod : undefined),
    facts,
  });
  const execute = createExecution({
    ...common,
    executor: { start: sshStarts },
    async prepareAction(owner, request, final) {
      if (final) await options.finalPrepare?.();
      return prepare(owner, request, final);
    },
  });
  let nextId = 0;
  const storage = new Map([
    [source.path, encode("source")],
    [destination.path, encode("destination")],
  ]);
  const transfers = vi.fn();
  const files = createFiles({
    ...common,
    facts,
    id: () => `diff-${++nextId}`,
    async open() {
      return {
        fingerprint: "fixture",
        async release() {},
        async transfer(plan, operation) {
          if (!operation.current() || plan.action.kind !== "sftp") return { status: "notSent" };
          const { source, destination } = plan.action;
          const bytes = storage.get(source.path);
          if (!bytes) return { status: "notSent" };
          if (operation.kind === "read") operation.receive(bytes);
          else {
            const old = destination && storage.get(destination.path);
            if (!destination || !old || !operation.matches(bytes, old))
              return { status: "notSent" };
            storage.set(destination.path, new Uint8Array(operation.bytes));
          }
          transfers(operation.kind);
          if (operation.kind === "read") await options.afterRead?.();
          return { status: "ok" };
        },
      };
    },
  });
  const diffs: Awaited<ReturnType<typeof files.compare>>[] = [];
  const invokeTool = createToolInvoker(catalog, execute, {
    session,
    compare: (owner, pair, request) =>
      files.invokeCompare(owner, pair, request, (diff) => {
        diffs.push(diff);
      }),
  });
  const manifests = new Map<string, SdkToolSpec>();
  function declare(id: string, capabilities: readonly SdkCapability[], revision = "v1") {
    manifests.set(id, { id, revision, input: {}, capabilities });
  }
  declare("root", options.grants ?? all);
  declare("child", all);
  declare("sibling", all);
  declare("leaf", all);

  let access = { revision: {}, capabilities: all as readonly SdkCapability[] };
  let operator = {};
  let now = 0;
  const listeners = new Set<() => void>();
  function changed() {
    for (const listener of [...listeners]) listener();
  }
  const prompts: FormPrompt[] = [];
  const dismiss = vi.fn();
  const showTable = vi.fn();
  const ports: SdkPorts = {
    session,
    catalog,
    results,
    invokeTool,
    files,
    maxCalls: options.maxCalls ?? 40,
    maxDepth: options.maxDepth ?? 3,
    authorize,
    describe: (_owner, id) => manifests.get(id),
    access: () => access,
    onChange(_owner, notify) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    run: () => Promise.resolve(undefined),
    showTable,
    forms: {
      binding: () => operator,
      publish: (_scope, prompt) => {
        prompts.push(prompt);
      },
      dismiss,
      now: () => now,
      maxPending: 4,
      timeoutMs: 500,
    },
  };
  const sdk = createSdk(ports);
  const key = {
    profileId: "fixture",
    sessionId: scope.sessionId,
    chatId: scope.chatId,
    dialogId: "dialog",
    turnId: "turn",
    callId: "sdk",
  };
  const root = sdk.begin(scope, key, "root", "v1");
  if (!root) throw new Error("Root not issued");

  return {
    catalog,
    session,
    results,
    audit,
    foreign,
    sdk,
    key,
    ports,
    root,
    scope,
    declare,
    changed,
    sshStarts,
    actionPrompts,
    actionApproval: approval,
    diffs,
    transfers,
    storage,
    formPrompts: prompts,
    dismiss,
    showTable,
    listeners,
    binding: () => operator,
    replaceOperator: () => {
      operator = {};
      changed();
    },
    advance: (by: number) => {
      now += by;
    },
    replaceAccess: (capabilities: readonly SdkCapability[]) => {
      access = { revision: {}, capabilities };
      changed();
    },
  };
}
