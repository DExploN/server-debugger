import type { Resolution } from "../application/approval";
import { createApproval } from "../application/approval";
import type { FormPorts } from "../application/plugins/forms";
import type { ActionReply } from "../application/ports";
import { classifiedSqlText } from "../application/audit-fields";
import { isDbError } from "../contracts/database";
import type { Scope, Session } from "../application/session";
import type {
  ApprovalPrompt,
  CommandPrompt,
  PromptDecision,
  SqlPrompt,
  SqlResultCard,
  WorkbenchPrompt,
} from "../contracts/approval";
import type { FormValues } from "../contracts/sdk";
import type { SessionView } from "../contracts/session";
import type { ResultSummary, ResultView } from "../contracts/results";
import { containerCommandText, containerRestartId, nginxLogsId } from "../domain/container";
import type { Template } from "../domain/action";

function commandPrompt(prompt: ApprovalPrompt, canDevelop: boolean): CommandPrompt {
  const { action, id, targetIds, warning, effect } = prompt;
  if (action.kind !== "ssh" || action.redirect || action.command.kind === "pipeline") {
    throw new Error("This operation has no approval card");
  }
  const { command, containerId } = action;
  const template = command.kind === "template" ? command.template : undefined;
  const restart = template?.utilityId === containerRestartId;
  let text = prompt.text ?? "";
  const args: string[] = [];
  if (command.kind === "template") {
    const words = command.template.args.map((arg) => {
      if (typeof arg === "string") {
        args.push(`Постоянный аргумент ${arg}`);
        return arg;
      }
      const value = command.parameters[arg.parameter];
      args.push(
        arg.type === "integer"
          ? `${arg.parameter} = ${value} (от ${arg.min} до ${arg.max})`
          : `${arg.parameter} = ${value} (разрешённый путь)`,
      );
      return String(value);
    });
    text =
      containerId && (restart || template?.utilityId === nginxLogsId)
        ? containerCommandText(containerId, { kind: restart ? "restart" : "logs" })
        : [command.template.executable, ...words].join(" ");
    args.unshift(`Исполняемый файл ${command.template.executable}`);
    for (const [name, field] of Object.entries(command.template.input ?? {})) {
      const range =
        field.type === "string"
          ? `длина от ${field.minLength} до ${field.maxLength}`
          : field.type === "number"
            ? `от ${field.min} до ${field.max}`
            : "да или нет";
      args.push(
        `Параметр ${name} (${field.required ? "обязательный" : "необязательный"}, ${range})`,
      );
    }
  }
  return {
    kind: prompt.templateId ? "template" : "command",
    id,
    targetIds,
    containerId: containerId ?? "",
    text,
    stdin: command.kind === "text" ? (command.stdin ?? null) : null,
    purpose: restart
      ? "В docker compose параметр -p shop выбирает проект shop, а restart nginx перезапускает контейнеры сервиса nginx. Проверенная команда перезапустит один указанный экземпляр и может прервать его работу."
      : template?.executable === "/usr/bin/hostname"
        ? "Прочитать имя выбранного сервера"
        : (template?.description ?? "Выполнить предложенную SSH-команду"),
    effect,
    warning: warning ?? "",
    edited: prompt.edited === true,
    editable: prompt.editable === true,
    develop: canDevelop && command.kind === "text",
    templateId: prompt.templateId ?? "",
    arguments: args,
  };
}

export function createWorkbenchApproval(
  session: Session,
  options: {
    allowTemplate?(this: void, template: Template): void;
    canDevelop?: boolean;
    timeoutMs?: number;
  } = {},
) {
  type Published = Exclude<WorkbenchPrompt, { kind: "container" }>;
  const prompts = new Map<
    string,
    { chatId: string; view: Published; cancel(): void; reply?: (values: unknown) => boolean }
  >();
  const sqlCards = new Map<string, { scope: Scope; view: SqlPrompt | SqlResultCard }>();
  const sqlResults = new Map<
    string,
    ResultSummary & {
      scope: Scope;
      agentData?: Extract<ResultView, { kind: "data" }>;
    }
  >();
  const templates = new Map<string, string>();
  let nextDocument = 0;
  let document: { documentId: number; routeRevision: number } | undefined;
  const maxPending = 16;
  const timeoutMs = options.timeoutMs ?? 120_000;

  function publish(
    chatId: string,
    view: Published,
    cancel: () => void,
    reply?: (values: unknown) => boolean,
  ) {
    if (!document || prompts.size >= maxPending) throw new Error("Prompt unavailable");
    prompts.set(view.id, { chatId, view, cancel, ...(reply && { reply }) });
    if (view.kind === "template") templates.set(view.templateId, view.id);
    session.invalidate();
  }

  function dismiss(id: string) {
    const view = prompts.get(id)?.view;
    if (!view) return;
    if (view.kind === "template") templates.delete(view.templateId);
    prompts.delete(id);
    session.invalidate();
  }

  const approval = createApproval({
    current: (scope) => session.current(scope),
    binding: () => document,
    evaluate: () => "auto",
    revise: () => undefined,
    publish: (prompt) => {
      const { action, id, chatId, delivery } = prompt;
      const develop = options.canDevelop === true;
      const cancel = () => approval.cancel(id);
      if (action.kind === "sftp") {
        const from = { serverId: action.source.targetId, path: action.source.path };
        if (!action.destination) {
          publish(chatId, { kind: "file-read", id, file: from }, cancel);
        } else if (prompt.filePreview) {
          const to = { serverId: action.destination.targetId, path: action.destination.path };
          publish(chatId, { kind: "file-copy", id, from, to, ...prompt.filePreview }, cancel);
        } else {
          throw new Error("File copy requires a preview");
        }
        return;
      }
      if (action.kind !== "sql") {
        publish(chatId, commandPrompt(prompt, develop), cancel);
        return;
      }
      const serverId = action.targetIds[0];
      if (!action.destination || !serverId || !action.reviewKey)
        throw new Error("Invalid SQL proposal");
      const view: SqlPrompt = {
        kind: "sql",
        id,
        key: action.reviewKey,
        serverId,
        connectionId: action.connectionId,
        destination: action.destination,
        sql: action.text,
        delivery,
        note: action.note ?? "",
        locks: action.locks === true,
        develop,
        retarget: action.retarget === true,
        editing: false,
      };
      if (!document || prompts.size >= maxPending) throw new Error("Prompt unavailable");
      sqlCards.set(view.key, { scope: session.scope(chatId), view });
      publish(chatId, view, cancel);
    },
    dismiss,
    onChange: (notify) => session.onChange(notify),
    maxPending,
    timeoutMs,
    ...(options.allowTemplate && { allowTemplate: options.allowTemplate }),
  });

  const forms: FormPorts = {
    binding: () => document,
    publish: (scope, prompt, reply, cancel) =>
      publish(
        scope.chatId,
        { kind: "fields", id: prompt.id, schema: prompt.schema },
        cancel,
        reply,
      ),
    dismiss: (_scope, id) => dismiss(id),
    timeoutMs,
    maxPending,
    now: Date.now,
  };

  return {
    approval,
    forms,
    bind(confirmed: boolean) {
      if (!confirmed) sqlCards.clear();
      document = confirmed ? { documentId: ++nextDocument, routeRevision: 0 } : undefined;
      if (!confirmed) for (const prompt of prompts.values()) prompt.cancel();
    },
    snapshot(chats: SessionView["chats"]): SessionView["chats"] {
      for (const [key, { scope }] of sqlCards) {
        if (!session.current(scope)) sqlCards.delete(key);
      }
      return chats.map((chat) => {
        const views = Array.from(prompts.values(), ({ chatId, view }) =>
          chatId === chat.id ? view : undefined,
        ).filter((view) => view !== undefined);
        for (const { scope, view } of sqlCards.values()) {
          if (scope.chatId === chat.id && view.kind === "sql-result") views.push(view);
        }
        return views.length ? { ...chat, prompts: views } : chat;
      });
    },
    *sqlResults(scope: Scope) {
      if (!session.current(scope)) return;
      for (const { scope: owner, ...result } of sqlResults.values()) {
        if (owner === scope) yield result;
      }
    },
    settleSql(
      this: void,
      scope: Scope,
      key: string,
      reply: ActionReply,
      current: (scope: Scope, id: string) => unknown,
    ) {
      const card = sqlCards.get(key);
      if (card?.scope !== scope || card.view.kind !== "sql" || !session.current(scope)) return;
      const {
        note: _note,
        develop: _develop,
        retarget: _retarget,
        editing: _editing,
        ...view
      } = card.view;
      const reason = reply.status !== "denied" && isDbError(reply.reason) ? reply.reason : "";
      const resultId = reply.status === "ok" ? (reply.operatorResultId ?? null) : null;
      const status =
        reply.status === "denied" || reply.status === "unknown"
          ? reply.status
          : reply.status === "ok" || reply.status === "notSent"
            ? reply.status
            : "error";
      const issue =
        reply.code === "AUDIT_IO" || reply.code === "RESULT_LIMIT"
          ? reply.code
          : status === "ok" && !resultId
            ? "DELIVERY"
            : null;
      sqlCards.set(key, {
        scope,
        view: { ...view, kind: "sql-result", status, reason, resultId, issue },
      });
      if (resultId && current(scope, resultId)) {
        for (const [id, { scope }] of sqlResults) {
          if (!current(scope, id)) sqlResults.delete(id);
        }
        sqlResults.set(resultId, {
          id: resultId,
          scope,
          serverId: view.serverId,
          mode: view.delivery,
          sql: classifiedSqlText(view.sql)?.value ?? "",
          ...(view.delivery === "agent" &&
            reply.status !== "denied" &&
            reply.result?.kind === "data" && { agentData: reply.result }),
        });
      }
      const finished = [...sqlCards].filter(([, entry]) => entry.view.kind === "sql-result");
      if (finished.length > 32 && finished[0]) sqlCards.delete(finished[0][0]);
      session.invalidate();
    },
    develop<T>(
      id: string,
      transfer: (
        resolution: Extract<Resolution, { kind: "develop" }>,
        current: () => boolean,
      ) => Promise<T>,
    ) {
      const view = prompts.get(id)?.view;
      if (
        !document ||
        !view ||
        !((view.kind === "sql" && !view.editing) || view.kind === "command") ||
        !view.develop
      )
        throw new Error("DENIED");
      return approval.develop(id, transfer);
    },
    replyPrompt(id: string, decision: PromptDecision) {
      const pending = prompts.get(id);
      const view = pending?.view;
      if (!document || !pending || !view || view.kind === "fields" || view.kind === "sql-result") {
        throw new Error("Prompt unavailable");
      }
      if (view.kind === "file-read" || view.kind === "file-copy") {
        if (decision.kind !== "allow" && decision.kind !== "deny")
          throw new Error("File operation requires a fixed decision");
        approval.decide(id, decision);
        return;
      }
      if (view.kind === "sql") {
        if (decision.kind === "beginSqlEdit") {
          if (approval.isDeveloping(id)) throw new Error("DENIED");
          if (!view.editing) {
            pending.view = { ...view, editing: true };
            session.invalidate();
          }
          return;
        }
        if (
          decision.kind === "edit" ||
          (decision.kind === "allow" && view.editing) ||
          (decision.kind === "develop" && (!view.develop || view.editing)) ||
          (decision.kind === "editSql" &&
            (view.retarget
              ? decision.delivery === "agent" || Boolean(decision.note)
              : decision.connectionId !== view.connectionId))
        )
          throw new Error("Invalid SQL decision");
        approval.decide(
          id,
          decision.kind === "editSql"
            ? {
                kind: "edit",
                input: {
                  connectionId: decision.connectionId,
                  sql: decision.sql,
                  delivery: decision.delivery,
                  note: decision.note,
                },
              }
            : decision,
        );
        return;
      }
      if (
        decision.kind === "editSql" ||
        decision.kind === "beginSqlEdit" ||
        (decision.kind === "develop" && !view.develop) ||
        (decision.kind === "allow" && view.targetIds.length !== 1) ||
        (decision.kind === "edit" &&
          (!view.editable || !view.targetIds.includes(decision.serverId)))
      ) {
        throw new Error("Command prompt unavailable");
      }
      approval.decide(id, decision.kind === "edit" ? { kind: "edit", input: decision } : decision);
    },
    replyFields(id: string, values: FormValues | null) {
      const pending = prompts.get(id);
      if (!document || !pending?.reply) throw new Error("Form unavailable");
      if (values === null) pending.cancel();
      else if (!pending.reply(values.values)) throw new Error("Invalid field values");
    },
    decideTemplate(id: string, allow: boolean) {
      if (!document || !templates.has(id)) throw new Error("Template prompt unavailable");
      approval.decideTemplate(id, allow);
    },
  };
}
