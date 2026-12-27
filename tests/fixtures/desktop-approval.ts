import { toolResponse } from "../../src/application/agent/tools";
import { join } from "node:path";
import { createExecution } from "../../src/application/execute";
import { compareId, createCatalog, sshExecId } from "../../src/application/plugins/catalog";
import {
  createToolInvoker,
  createToolPreparation,
  readTemplate,
} from "../../src/application/plugins/invoke";
import { createHash } from "node:crypto";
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

export async function desktopApproval(session: Session, directory: string, now: () => number) {
  const catalog = createCatalog(parseManifest);
  for (const id of [nginxLogsId, sshExecId, compareId]) {
    const result = catalog.register(await readPluginManifest(process.cwd(), id));
    if (result.code !== "OK") throw new Error(result.code);
  }
  const fixture = createContainerEngine();
  fixture.put("prod", { ...nginx, id: "3".repeat(64) });
  const grants = await openTemplateGrants(join(directory, "template-grants.json"));
  const editions = await openTemplateGrants(join(directory, "plugin-grants.json"));
  const hostnameId = "hostname.legacy";
  const { allowedArgs: _allowedArgs, ...shippedHostname } = parseManifest(
    await readPluginManifest(process.cwd(), "hostname"),
  );
  const hostnameManifest = {
    ...shippedHostname,
    id: hostnameId,
  };
  const digest = (value: unknown) =>
    createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const stock = catalog.registerStock(hostnameManifest, digest(hostnameManifest));
  const hostname = stock.templates[0];
  if (!hostname) throw new Error("Missing hostname template");
  editions.seed(readTemplate(stock, hostname));
  let grantCount = 0;
  const executedTexts: string[] = [];
  const executedInputs: (string | undefined)[] = [];
  const prompts = createWorkbenchApproval(session, {
    allowTemplate(template) {
      const review = (template.edition ? editions : grants).review(template);
      review.allowTemplate(review.key);
      grantCount++;
    },
  });
  const journal = await openAudit(directory, {
    sessionId: session.snapshot().sessionId,
    now,
    maxValueBytes: 4096,
    describe: ({ scope, action }) => {
      const text =
        action.kind === "ssh" && action.command.kind === "text"
          ? {
              value: action.command.text,
              sources:
                action.command.text === "whoami" ? (["public"] as const) : (["private"] as const),
            }
          : undefined;
      return {
        chat: session.snapshot().chats.find(({ id }) => id === scope.chatId)?.title ?? "",
        target:
          action.kind === "sftp"
            ? (action.destination ?? action.source).targetId
            : (action.targetIds[0] ?? ""),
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
    isTemplateAllowed: (key: string) => grants.has(key) || editions.has(key),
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
  const callIds = new WeakMap<Awaited<ReturnType<typeof journal.prepare>>, string>();
  const containerStarts: {
    callId: string;
    chatId: string;
    seq: number;
    target: string;
    container: { id: string; operation: "logs" | "restart" };
  }[] = [];
  const execute = createExecution({
    session,
    approval: prompts.approval,
    audit: {
      ...journal,
      async prepare(plan, identity, sessionOnly) {
        const intent = await journal.prepare(plan, identity, sessionOnly);
        callIds.set(intent, plan.callId);
        return intent;
      },
      sent(intent) {
        const seq = journal.sent(intent);
        const { chatId, serverId: target, fields } = intent;
        if (fields.type === "SSH" && fields.container) {
          containerStarts.push({
            callId: callIds.get(intent) ?? "",
            chatId,
            seq,
            target,
            container: fields.container,
          });
        }
        return seq;
      },
      async finish(...args) {
        await journal.finish(...args);
        session.invalidate();
      },
    },
    executor: {
      start({ action, scope }) {
        if (
          action.kind === "ssh" &&
          action.command.kind === "template" &&
          action.command.template.utilityId === hostnameId
        ) {
          executedTexts.push(action.command.template.executable);
          const operation = session.terminal.begin(scope, action.targetIds[0]!, "ssh");
          operation?.sent({ kind: "ssh", command: action.command.template.executable });
          operation?.output("stdout", "fixture-host\n");
          operation?.finish({
            status: "ok",
            delivery: "sent",
            reason: null,
            exitCode: 0,
            durationMs: 0,
          });
          return Promise.resolve({
            status: "ok",
            stdout: { value: "fixture-host\n", sources: ["public"] },
          });
        }
        if (action.kind !== "ssh" || action.command.kind !== "text")
          throw new Error("Missing plan");
        const { text } = action.command;
        executedTexts.push(text);
        executedInputs.push(action.command.stdin);
        const operation = session.terminal.begin(scope, action.targetIds[0]!, "ssh");
        operation?.sent({ kind: "ssh", command: text });
        if (action.command.stdin !== undefined) operation?.stdin(action.command.stdin);
        if (text === "echo fixture-unreachable") {
          operation?.finish({
            status: "unknown",
            delivery: "sent",
            reason: "status-lost",
            exitCode: null,
            durationMs: 0,
          });
          return Promise.resolve({ status: "unknown" });
        }
        const value = "fixture private stdout";
        operation?.output("stdout", value);
        operation?.finish({
          status: "ok",
          delivery: "sent",
          reason: null,
          exitCode: 0,
          durationMs: 0,
        });
        return Promise.resolve({ status: "ok", stdout: { value, sources: ["private"] } });
      },
    },
    prepareAction(scope, request, final) {
      return /^(text|hostname)-/.test(request.key.callId)
        ? prepareText(scope, request, final)
        : ssh.prepareAction(scope, request, final);
    },
    authorizeReplay: (scope, key) => scope.chatId === key.chatId,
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
  const toolReplies = new Map<string, unknown>();
  const settled = new Map<string, ActionReply["status"] | "form" | "cancelled">();
  function start(
    chatId: string,
    callId: string,
    command?: string,
    stdin?: string,
    serverId = stage.id,
    turnId = "1",
    plugin = false,
    diagnostic?: true,
    details = command,
  ) {
    const alias = targets.find(({ id }) => id === serverId)?.alias;
    if (!alias) throw new Error("Unknown fixture target");
    const scope =
      command === undefined
        ? session.scope(chatId)
        : session.actionScope(session.contextScope(chatId), [alias]);
    if (!scope) {
      settled.set(callId, "denied");
      return Promise.resolve("denied" as const);
    }
    const key = {
      chatId,
      callId,
      sessionId: scope.sessionId,
      profileId: "fixture",
      dialogId: "a",
      turnId,
    };
    async function call(scope: Scope) {
      if (callId.startsWith("restart-")) {
        const ref = await containers.resolveContainer(scope, serverId, "nginx");
        return ref
          ? execute(scope, containers.restartRequest(scope, key, ref))
          : { status: "denied" as const };
      }
      const toolId = callId.startsWith("hostname-")
        ? hostnameId
        : command === undefined
          ? nginxLogsId
          : sshExecId;
      const tool = catalog.describe(scope, toolId);
      if (!tool) throw new Error("Missing test tool");
      return invoke(
        scope,
        {
          key,
          toolId,
          revision: tool.revision,
          args:
            toolId === hostnameId
              ? { target: alias }
              : command === undefined
                ? { target: alias, container: "nginx" }
                : {
                    target: alias,
                    command,
                    purpose: "Выполнить проверку",
                    details,
                    ...(stdin !== undefined && { stdin }),
                  },
        },
        plugin ? { pluginRecipient: { owner: {} } } : diagnostic && { diagnostic },
      );
    }
    const complete = (status: ActionReply["status"]) => {
      settled.set(callId, status);
      return status;
    };
    return call(scope).then(
      (reply) => {
        toolReplies.set(callId, plugin ? reply : toolResponse(reply.status === "ok", reply));
        return complete(reply.status);
      },
      () => complete("denied"),
    );
  }
  return {
    prompts,
    comparison,
    controls: {
      async replaceHostname(description: string) {
        const manifest = { ...hostnameManifest, description };
        catalog.observe(hostnameId);
        return catalog.refresh(
          hostnameId,
          async () => ({ raw: manifest, fingerprint: digest(manifest) }),
          async () => true,
        );
      },
      start(...args: Parameters<typeof start>) {
        void start(...args).catch(() => settled.set(args[1], "error"));
      },
      run: start,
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
            commands: fixture.commands,
            containerStarts,
            restarts: fixture.restarts,
            grantCount,
            executedTexts,
            executedInputs,
          },
          settled: Object.fromEntries(settled),
          toolReplies: Object.fromEntries(toolReplies),
          journal: await journal.entries({}),
        };
      },
    },
  };
}
