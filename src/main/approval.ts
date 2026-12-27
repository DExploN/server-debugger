import { isPromptDecision } from "../contracts/approval";
import { createApproval } from "../application/approval";
import type { FormPorts } from "../application/plugins/forms";
import type { Session } from "../application/session";
import type {
  ApprovalPrompt,
  CommandPrompt,
  PromptDecision,
  WorkbenchPrompt,
} from "../contracts/approval";
import type { FormValues } from "../contracts/sdk";
import type { SessionView } from "../contracts/session";
import { containerCommandText, containerRestartId, nginxLogsId } from "../domain/container";
import type { Template } from "../domain/action";

function commandPrompt(
  prompt: ApprovalPrompt,
  selectedAliases: () => readonly string[],
): CommandPrompt {
  const { action, id, targetIds, warning, effect } = prompt;
  if (action.kind !== "ssh" || action.redirect || action.command.kind === "pipeline") {
    throw new Error("This operation has no approval card");
  }
  const { command, containerId } = action;
  const proposal = command.kind === "text" ? command.proposal : undefined;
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
          : arg.type === "variable"
            ? `Имя переменной окружения: ${value}`
            : `${arg.parameter} = ${value} (разрешённый путь)`,
      );
      return String(value);
    });
    text =
      containerId && (restart || template?.utilityId === nginxLogsId)
        ? containerCommandText(containerId, { kind: restart ? "restart" : "logs" })
        : [command.template.executable, ...words].join(" ");
    args.unshift(`Исполняемый файл ${command.template.executable}`);
    if (command.template.edition) args.push(`Редакция ${command.template.edition}`);
    for (const field of ["start_line", "end_line", "mask"]) {
      const value = command.parameters[field];
      if (value !== undefined) args.push(`${field}: ${value}`);
    }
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
  const purpose =
    proposal?.purpose ??
    (restart
      ? "В docker compose параметр -p shop выбирает проект shop, а restart nginx перезапускает контейнеры сервиса nginx. Проверенная команда перезапустит один указанный экземпляр и может прервать его работу."
      : template?.executable === "/usr/bin/hostname"
        ? "Прочитать имя выбранного сервера"
        : (template?.description ?? "Выполнить предложенную SSH-команду"));
  return {
    kind: prompt.templateId ? "template" : "command",
    id,
    targetIds,
    containerId: containerId ?? "",
    text,
    stdin: command.kind === "text" ? (command.stdin ?? null) : null,
    purpose: prompt.diagnostic
      ? `${purpose}. Согласие разрешает передать разрешённый вывод агенту этого чата.`
      : purpose,
    effect,
    warning: warning ?? "",
    edited: prompt.edited === true,
    editable: prompt.editable === true,
    templateId: prompt.templateId ?? "",
    arguments: args,
    ...(prompt.agentSshExec && { agentSshExec: true }),
    ...(proposal && {
      sshExec: {
        target: proposal.target,
        details: proposal.details,
        targets: prompt.editable ? selectedAliases() : [],
      },
    }),
  };
}

export function createWorkbenchApproval(
  session: Session,
  options: {
    allowTemplate?(this: void, template: Template): void;
    timeoutMs?: number;
  } = {},
) {
  type Published = Exclude<WorkbenchPrompt, { kind: "container" }>;
  const prompts = new Map<
    string,
    { chatId: string; view: Published; cancel(): void; reply?: (values: unknown) => boolean }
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
      const { action, id, chatId } = prompt;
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
      publish(
        chatId,
        commandPrompt(prompt, () => session.selectedAliases(session.scope(chatId))),
        cancel,
      );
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
      document = confirmed ? { documentId: ++nextDocument, routeRevision: 0 } : undefined;
      if (!confirmed) for (const prompt of prompts.values()) prompt.cancel();
    },
    snapshot(chats: SessionView["chats"]): SessionView["chats"] {
      return chats.map((chat) => {
        const views = Array.from(prompts.values(), ({ chatId, view }) =>
          chatId === chat.id ? view : undefined,
        ).filter((view) => view !== undefined);
        return views.length ? { ...chat, prompts: views } : chat;
      });
    },
    replyPrompt(id: string, decision: PromptDecision) {
      const pending = prompts.get(id);
      const view = pending?.view;
      if (!document || !view || view.kind === "fields" || !isPromptDecision(decision)) {
        throw new Error("Prompt unavailable");
      }
      if (view.kind === "file-read" || view.kind === "file-copy") {
        if (decision.kind !== "allow" && decision.kind !== "deny")
          throw new Error("File operation requires a fixed decision");
        approval.decide(id, decision);
        return;
      }
      if (
        (decision.kind === "decline" && !view.agentSshExec) ||
        (decision.kind === "deny" && view.agentSshExec) ||
        (decision.kind === "allow" && view.targetIds.length !== 1) ||
        (decision.kind === "edit" &&
          (!view.editable || !view.sshExec?.targets.includes(decision.target)))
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
