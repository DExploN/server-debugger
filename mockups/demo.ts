import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { Shell } from "../src/renderer/workbench/Shell";
import { chatActions } from "../src/main/chat-actions";
import { maxAgentTurns, type AgentTurn } from "../src/contracts/agent";
import type { CommandPrompt, FilePrompt } from "../src/contracts/approval";
import {
  archiveLimits,
  isArchiveView,
  isAuditEntries,
  type ArchiveView,
  type AuditEntry,
} from "../src/contracts/audit";
import type { CompareProposal } from "../src/contracts/files";
import type { ContainerLogView, Ide, ModelView, SessionView } from "../src/contracts/session";

type DemoChat = {
  id: string;
  title: string;
  model: ModelView;
  serverIds: readonly string[];
  turns: AgentTurn[];
  prompts: (CommandPrompt | FilePrompt)[];
  comparisons: CompareProposal[];
};

const sessionId = "mockup";
const models = [
  { id: "gpt-6.2-sol", displayName: "6.2 Sol", isDefault: true },
  { id: "gpt-6.3-astra", displayName: "6.3 Astra", isDefault: false },
] as const;
const servers = ["prod-web", "stage-web"].map((id) => ({ id, label: id }));
const path = "/etc/nginx/nginx.conf";
const configs = new Map([
  ["prod-web", "proxy_read_timeout 30s;"],
  ["stage-web", "proxy_read_timeout 60s;"],
]);
const logs = new Map<number, ContainerLogView>();
const entries: AuditEntry[] = [];
const listeners = new Set<() => void>();
const copyReplies = new Map<string, (allow: boolean) => void>();
let archive: ArchiveView | undefined;
let revision = 0;
let sequence = 0;

function id() {
  return String(++sequence);
}

function notify() {
  revision++;
  for (const listener of listeners) listener();
}

function createChat(title: string, model: ModelView = models[0]): DemoChat {
  return { id: id(), title, model, serverIds: [], turns: [], prompts: [], comparisons: [] };
}

function addTurn(chat: DemoChat, question: string, answer: string) {
  const turnId = id();
  chat.turns = [
    ...chat.turns.slice(1 - maxAgentTurns),
    {
      id: turnId,
      status: "completed",
      messages: [
        { id: id(), role: "user", text: question, complete: true },
        { id: id(), role: "assistant", text: answer, complete: true },
      ],
    },
  ];
  return turnId;
}

const openingChat = createChat("502 на /api/orders");
openingChat.serverIds = servers.map(({ id }) => id);
const chats = new Map([[openingChat.id, openingChat]]);

function agent(chat: DemoChat) {
  return {
    chatId: chat.id,
    availability: "connected" as const,
    partial: false,
    turns: chat.turns,
  };
}

type Operation =
  | { type: "SSH"; status: "ok" | "error"; code: number }
  | { type: "SFTP"; action: "read" | "copy"; paths: readonly string[] };

function addEntry(chat: DemoChat, target: string, operation: Operation) {
  const at = new Date().toISOString();
  const seq = entries.length + 1;
  entries.push({
    version: 1,
    session: sessionId,
    seq,
    at,
    completedAt: at,
    chatId: chat.id,
    chat: chat.title,
    target,
    status: "ok",
    truncated: false,
    ...operation,
  });
  return seq;
}

function ssh(chat: DemoChat, target: string, command: string) {
  const output = new Map([
    ["hostname", target],
    ["whoami", "operator"],
    ["nginx -t", "nginx: configuration file /etc/nginx/nginx.conf test is successful"],
    [
      "docker compose -p shop logs --since=2m --tail=50 nginx",
      '2026/12/26 10:15:34 [error] upstream timed out while reading response header from upstream, request: "POST /api/orders HTTP/1.1"',
    ],
  ]).get(command.trim());
  const error = output === undefined ? "Для этой команды нет демонстрационного вывода." : "";
  const seq = addEntry(chat, target, {
    type: "SSH",
    status: error ? "error" : "ok",
    code: error ? 127 : 0,
  });
  logs.set(seq, { command, stdout: output ?? "", stderr: error, error: "", truncated: false });
}

function command(chat: DemoChat, target: string, text: string, edited = false): CommandPrompt {
  return {
    kind: "command",
    id: id(),
    targetIds: [target],
    containerId: "",
    text,
    stdin: null,
    purpose: "Проверить состояние nginx.",
    effect: "unknown",
    warning: "Проверьте команду перед выполнением.",
    edited,
    editable: true,
    templateId: "",
    arguments: [],
    sshExec: { target, targets: chat.serverIds, details: text },
  };
}

addTurn(
  openingChat,
  "На prod-web снова 502 при оформлении заказа. Проверь nginx на обоих серверах.",
  "В журнале nginx виден тайм-аут при обращении к upstream. На обоих серверах nginx прошёл проверку синтаксиса. Предлагаю сравнить тайм-ауты.",
);
ssh(openingChat, "prod-web", "docker compose -p shop logs --since=2m --tail=50 nginx");
ssh(openingChat, "prod-web", "nginx -t");
ssh(openingChat, "stage-web", "nginx -t");

function findComparison(proposalId: string) {
  for (const chat of chats.values()) {
    const index = chat.comparisons.findIndex(({ id }) => id === proposalId);
    const proposal = chat.comparisons[index];
    if (proposal) return { chat, index, proposal };
  }
  throw new Error("Сравнение недоступно");
}

function pickArchive() {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".jsonl";
  return new Promise<File | undefined>((resolve) => {
    input.onchange = () => resolve(input.files?.[0]);
    input.oncancel = () => resolve(undefined);
    input.click();
  });
}

window.ide = {
  async terminalServers() {
    return { serverIds: [], nextAfter: 0, latest: 0 };
  },
  async readTerminal() {
    throw new Error("Terminal history is unavailable in the mockup");
  },
  onTerminalChange() {
    return () => {};
  },
  async snapshot(): Promise<SessionView> {
    const current = [...chats.values()].map((chat) => ({
      id: chat.id,
      title: chat.title,
      model: chat.model,
      serverIds: chat.serverIds,
      containerRequests: [],
      ...(chat.turns.length && { agent: agent(chat) }),
      prompts: [...chat.prompts],
      comparisons: [...chat.comparisons],
    }));
    return {
      sessionId,
      revision,
      chats: current,
      targetImport: { revision: 0, status: "ready", servers },
      diagnostics: {
        servers,
        actions: chatActions(entries, current, (_chatId, seq) => logs.get(seq)),
      },
    };
  },
  onChange(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  async listModels() {
    return models;
  },
  async cancelModels() {},
  async openChat(title, modelId) {
    const model = models.find(({ id }) => id === modelId);
    if (!model) throw new Error("Unknown model");
    const chat = createChat(title, model);
    chats.set(chat.id, chat);
    notify();
    return chat.id;
  },
  async setModel(chatId, modelId) {
    const model = models.find(({ id }) => id === modelId);
    const chat = chats.get(chatId);
    if (!chat || !model) throw new Error("Unknown chat or model");
    chat.model = model;
    notify();
  },
  async closeChat(chatId) {
    for (const prompt of chats.get(chatId)!.prompts) {
      if (prompt.kind === "file-copy") copyReplies.get(prompt.id)?.(false);
    }
    chats.delete(chatId);
    notify();
  },
  async listChats() {
    return [...chats.values()].map(({ id, title }) => ({ id, title }));
  },
  async setServers(chatId, serverIds) {
    const chat = chats.get(chatId)!;
    chat.serverIds = [...serverIds];
    for (const prompt of chat.prompts) {
      if (prompt.kind === "file-copy") copyReplies.get(prompt.id)?.(false);
    }
    chat.prompts = [];
    notify();
  },
  async sendMessage(chatId, text) {
    const chat = chats.get(chatId)!;
    const target = chat.serverIds.find((id) => text.includes(id)) ?? chat.serverIds[0]!;
    const exec = text.match(/^выполни\s+(.+?)(?:\s+на\s+(?:prod|stage)-web)?$/iu);
    let answer = "Подготовил команду. Проверьте её перед выполнением.";
    const copies = chat.prompts.filter((prompt) => prompt.kind === "file-copy");
    if (/сравни/iu.test(text)) {
      answer = "Выберите источник и назначение для сравнения конфигураций.";
      chat.comparisons = [
        {
          id: id(),
          revision: 0,
          result: null,
          from: { serverId: chat.serverIds[0] ?? "", path },
          to: { serverId: chat.serverIds[1] ?? "", path },
        },
      ];
    } else if (/обоих/iu.test(text)) {
      answer = "Проверьте команды для выбранных серверов.";
      chat.prompts = [
        ...copies,
        ...chat.serverIds.map((target) => command(chat, target, "nginx -t")),
      ];
    } else {
      chat.prompts = [...copies, command(chat, target, exec?.[1] ?? "nginx -t")];
    }
    const turn = addTurn(chat, text, answer);
    notify();
    return turn;
  },
  async replyPrompt(promptId, decision) {
    for (const chat of chats.values()) {
      const index = chat.prompts.findIndex(({ id }) => id === promptId);
      const prompt = chat.prompts[index];
      if (!prompt) continue;
      if (prompt.kind === "file-copy") {
        copyReplies.get(prompt.id)?.(decision.kind === "allow");
      } else if (prompt.kind === "command" && decision.kind === "edit") {
        chat.prompts.splice(index, 1, command(chat, decision.target, decision.command, true));
        notify();
      } else if (prompt.kind === "command") {
        if (decision.kind === "allow") ssh(chat, prompt.targetIds[0]!, prompt.text);
        chat.prompts.splice(index, 1);
        notify();
      }
      return;
    }
  },
  async changePair(proposalId, from, to) {
    const { chat, index, proposal } = findComparison(proposalId);
    chat.comparisons[index] = { ...proposal, from, to, result: null };
    notify();
  },
  async compareFiles(proposalId, from, to) {
    const { chat, index, proposal } = findComparison(proposalId);
    const left = configs.get(from.serverId);
    const right = configs.get(to.serverId);
    const result =
      left === right
        ? { kind: "equal" as const, from, to }
        : { kind: "different" as const, id: id(), from, to, lines: [`− ${right}`, `+ ${left}`] };
    for (const file of [from, to]) {
      addEntry(chat, file.serverId, { type: "SFTP", action: "read", paths: [file.path] });
    }
    chat.comparisons[index] = { ...proposal, result };
    notify();
    return result;
  },
  async requestCopy(diffId) {
    for (const chat of chats.values()) {
      const proposal = chat.comparisons.find(
        ({ result }) => result?.kind === "different" && result.id === diffId,
      );
      const diff = proposal?.result;
      if (!proposal || diff?.kind !== "different") continue;
      const { from, to, lines } = diff;
      const promptId = id();
      const confirmed = new Promise<boolean>((resolve) => copyReplies.set(promptId, resolve));
      chat.prompts.push({
        kind: "file-copy",
        id: promptId,
        proposalId: proposal.id,
        from,
        to,
        lines,
      });
      notify();
      const allowed = await confirmed;
      copyReplies.delete(promptId);
      chat.prompts = chat.prompts.filter(({ id }) => id !== promptId);
      if (allowed) {
        configs.set(to.serverId, configs.get(from.serverId)!);
        addEntry(chat, to.serverId, { type: "SFTP", action: "copy", paths: [from.path, to.path] });
      }
      notify();
      return allowed ? "ok" : "denied";
    }
    return "STALE";
  },
  async readContainerLog(chatId, seq) {
    const log = logs.get(seq);
    if (!log || entries[seq - 1]?.chatId !== chatId) throw new Error("Вывод недоступен");
    return log;
  },
  async auditEntries() {
    return [...entries];
  },
  async loadArchive() {
    const file = await pickArchive();
    if (!file) return null;
    if (file.size > archiveLimits.maxBytes) throw new Error("Архив слишком велик");
    const rows: unknown = new TextDecoder("utf-8", { fatal: true })
      .decode(await file.arrayBuffer())
      .trimEnd()
      .split("\n", archiveLimits.maxLines + 1)
      .map((line) => JSON.parse(line));
    if (!isAuditEntries(rows) || !rows[0] || rows.length > archiveLimits.maxLines) {
      throw new Error("Ожидается журнал формата версии 1");
    }
    const view = { id: id(), session: rows[0].session, entries: rows, approximateOrder: false };
    if (!isArchiveView(view) || rows.some((row) => row.type === "SQL")) {
      throw new Error("Недопустимый журнал");
    }
    archive = view;
    return view;
  },
  async exportLog(source, filter) {
    const rows = source.kind === "live" ? entries : (archive?.entries ?? []);
    const data = rows.filter(
      (row) =>
        (!filter.chatId || row.chatId === filter.chatId) &&
        (!filter.serverId || row.target === filter.serverId),
    );
    const url = URL.createObjectURL(
      new Blob([data.map((row) => JSON.stringify(row)).join("\n") + "\n"]),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = `server-debugger-mockup-chat-${filter.chatId ?? "all"}-server-${filter.serverId ?? "all"}.jsonl`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
    return link.download;
  },
  async resume(chatId) {
    return agent(chats.get(chatId)!);
  },
  async interrupt() {},
  async decideContainer() {},
  async decideTemplate() {},
  async replyFields() {},
} satisfies Ide;

createRoot(document.getElementById("root")!).render(createElement(Shell));
