import { join } from "node:path";
import { createDrafts } from "../../src/application/plugins/drafts";
import { createExecution } from "../../src/application/execute";
import { compareId, createCatalog, sshCommandId } from "../../src/application/plugins/catalog";
import { createToolInvoker, createToolPreparation } from "../../src/application/plugins/invoke";
import { createForms } from "../../src/application/plugins/forms";
import type { ActionReply } from "../../src/application/ports";
import type { Scope, Session } from "../../src/application/session";
import { parseManifest } from "../../src/contracts/plugin";
import { nginxLogsId } from "../../src/domain/container";
import { openAudit } from "../../src/host/audit/jsonl";
import { readPluginManifest } from "../../src/host/plugins/read";
import { createSshCommands } from "../../src/host/ssh/hostname";
import { openTemplateGrants } from "../../src/host/storage/template-grants";
import { createWorkbenchApproval } from "../../src/main/approval";
import { createContainerEngine, nginx } from "./container-engine";
import { desktopComparison } from "./desktop-comparison";
import { stage, targets } from "./session";

export async function desktopApproval(session: Session, directory: string) {
  const catalog = createCatalog(parseManifest);
  for (const id of [nginxLogsId, sshCommandId, compareId]) {
    const result = catalog.register(await readPluginManifest(process.cwd(), id));
    if (result.code !== "OK") throw new Error(result.code);
  }
  const fixture = createContainerEngine();
  const grants = await openTemplateGrants(join(directory, "template-grants.json"));
  let grantCount = 0;
  const executedTexts: string[] = [];
  const executedInputs: (string | undefined)[] = [];
  const draftSources: (string | undefined)[] = [];
  const drafts = createDrafts({
    read: () => Promise.resolve(undefined),
    create(draft, _proposal, current) {
      if (!current()) throw new Error("Draft expired");
      draftSources.push(draft.source);
      return Promise.resolve(draft);
    },
  });
  const prompts = createWorkbenchApproval(session, {
    canDevelop: true,
    allowTemplate(template) {
      const review = grants.review(template);
      review.allowTemplate(review.key);
      grantCount++;
    },
  });
  const journal = await openAudit(directory, {
    sessionId: session.snapshot().sessionId,
    now: Date.now,
    maxValueBytes: 4096,
    describe: ({ action }) => {
      const text =
        action.kind === "ssh" && action.command.kind === "text"
          ? {
              value: action.command.text,
              sources:
                action.command.text === "whoami" ? (["public"] as const) : (["private"] as const),
            }
          : undefined;
      return {
        chat: "fixture",
        target: action.kind === "sftp" ? (action.destination ?? action.source).targetId : stage.id,
        ...(text && { text }),
        ...(action.kind === "ssh" &&
          action.command.kind === "text" &&
          action.command.stdin !== undefined && {
            stdin: { value: action.command.stdin, sources: ["private"] as const },
          }),
      };
    },
  });
  const facts = (scope: Scope) => ({
    targetIds: new Set(targets.map(({ id }) => id)),
    grants: {
      serverIds: new Set(session.snapshot().chats.find(({ id }) => id === scope.chatId)?.serverIds),
      containerDecisions: new Map(),
    },
    resourceAccess: () => "deny" as const,
    isTemplateAllowed: grants.has,
  });
  const ssh = createSshCommands({
    profile: { directory, configFile: join(directory, "config"), targets },
    sshPath: "/never-spawn-ssh",
    session,
    catalog,
    facts,
    containerEngine: fixture.engine,
    isContainerTemplateAllowed: grants.has,
  });
  if (!ssh.containers) throw new Error("Missing fixture container engine");
  const containers = ssh.containers;
  const prepareText = createToolPreparation(catalog, {
    facts,
    resolveTarget: (alias) => targets.find((target) => target.alias === alias),
  });
  const execute = createExecution({
    session,
    approval: prompts.approval,
    audit: {
      ...journal,
      async finish(...args) {
        await journal.finish(...args);
        session.invalidate();
      },
    },
    executor: {
      start({ action }) {
        if (action.kind !== "ssh" || action.command.kind !== "text")
          throw new Error("Missing plan");
        const { text } = action.command;
        executedTexts.push(text);
        executedInputs.push(action.command.stdin);
        if (text === "echo fixture-unreachable") return Promise.resolve({ status: "unknown" });
        return Promise.resolve({
          status: "ok",
          stdout: { value: "fixture private stdout", sources: ["private"] },
        });
      },
    },
    prepareAction(scope, request, final) {
      return request.key.callId.startsWith("text-")
        ? prepareText(scope, request, final)
        : ssh.prepareAction(scope, request, final);
    },
    authorizeReplay: (scope, key) => scope.chatId === key.chatId,
    async onDevelop(resolution, current) {
      await drafts.openDraft({ id: "fixture-draft", resolution, includeSource: true }, current);
    },
    maxPending: 8,
  });
  const invoke = createToolInvoker(catalog, execute);
  const comparison = desktopComparison(session, catalog, {
    approval: prompts.approval,
    facts: (scope) => ({ ...facts(scope), resourceAccess: () => "allow" }),
    audit: {
      ...journal,
      async finish(...args) {
        await journal.finish(...args);
        session.invalidate();
      },
    },
    authorizeReplay: (scope, key) =>
      scope.chatId === key.chatId && scope.sessionId === key.sessionId,
    maxPending: 4,
  });
  const forms = createForms(prompts.forms, { save: () => "fixture-result" }, (_scope, notify) =>
    session.onChange(notify),
  );
  const settled = new Map<string, ActionReply["status"] | "form" | "cancelled">();
  function start(chatId: string, callId: string, command?: string, stdin?: string) {
    const scope = session.scope(chatId);
    const key = {
      chatId,
      callId,
      sessionId: scope.sessionId,
      profileId: "fixture",
      dialogId: "a",
      turnId: "1",
    };
    async function call() {
      if (callId.startsWith("restart-")) {
        const ref = await containers.resolveContainer(scope, stage.id, "nginx");
        return ref
          ? execute(scope, containers.restartRequest(scope, key, ref))
          : { status: "denied" as const };
      }
      const toolId = command === undefined ? nginxLogsId : sshCommandId;
      const tool = catalog.describe(scope, toolId);
      if (!tool) throw new Error("Missing test tool");
      return invoke(scope, {
        key,
        toolId,
        revision: tool.revision,
        args:
          command === undefined
            ? { target: stage.alias, container: "nginx" }
            : { target: stage.alias, command, ...(stdin !== undefined && { stdin }) },
      });
    }
    void call().then(
      ({ status }) => settled.set(callId, status),
      () => settled.set(callId, "denied"),
    );
  }
  return {
    prompts,
    comparison,
    entries: () => journal.entries({}),
    controls: {
      start,
      form(chatId: string, callId: string) {
        const scope = session.scope(chatId);
        const guard = {
          current: () => session.current(scope),
          subscribe: (cancel: () => void) => scope.signal.subscribe(cancel),
        };
        void forms
          .requestForm(
            { scope, callId, toolId: "fixture", revision: "1", guard },
            {
              title: "Параметры проверки",
              fields: [
                { id: "sample", label: "Образец", type: "text", privacy: "public", required: true },
              ],
            },
            "form",
          )
          .then(
            (reply) => settled.set(callId, reply?.values.sample === "тест" ? "form" : "cancelled"),
            () => settled.set(callId, "cancelled"),
          );
      },
      replace() {
        fixture.put(stage.id, { ...nginx, id: "2".repeat(64) });
      },
      removeTool() {
        catalog.remove(nginxLogsId);
      },
      async report() {
        return {
          ...{
            reads: fixture.reads,
            restarts: fixture.restarts,
            grantCount,
            executedTexts,
            executedInputs,
            draftSources,
          },
          settled: Object.fromEntries(settled),
          journal: await journal.entries({}),
        };
      },
    },
  };
}
