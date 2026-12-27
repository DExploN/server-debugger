import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { Shell } from "../src/renderer/workbench/Shell";
import { createTerminalJournal } from "../src/application/terminal";
import { maxAgentTurns, type AgentTurn } from "../src/contracts/agent";
import type { CommandPrompt, FilePrompt } from "../src/contracts/approval";
import type { CompareProposal } from "../src/contracts/files";
import type { Ide, SessionView } from "../src/contracts/session";

type DemoChat = {
  id: string;
  title: string;
  model: DemoModel;
  effort: string;
  serverIds: readonly string[];
  turns: AgentTurn[];
  prompts: (CommandPrompt | FilePrompt)[];
  comparisons: CompareProposal[];
};

const sessionId = "mockup";
const models = [
  { id: "gpt-6.2-sol", displayName: "GPT-6.2 Sol", levels: ["low", "medium", "high"], recommended: "medium" },
  { id: "gpt-6.3-astra", displayName: "GPT-6.3 Astra", levels: ["low", "medium", "high", "xhigh", "max"], recommended: "medium" },
  { id: "demo-only-high", displayName: "Demo High", levels: ["high", "xhigh"], recommended: "high" },
];
type DemoModel = (typeof models)[number];
// В макете параметр ссылки заменяет SD_CODEX_MODEL из .env.
const preferred = new URLSearchParams(location.search).get("SD_CODEX_MODEL") ?? "gpt-6.3-astra";
const initialModel = models.find(({ id }) => id === preferred) ?? models[0]!;
const catalog = models.map(({ id, displayName }) => ({ id, displayName, isDefault: id === initialModel.id }));
const servers = ["prod-web", "stage-web"].map((id) => ({ id, label: id }));
const path = "/etc/nginx/nginx.conf";
const configs = new Map([
  ["prod-web", "proxy_read_timeout 30s;"],
  ["stage-web", "proxy_read_timeout 60s;"],
]);
const terminal = createTerminalJournal<{ chatId: string }>(
  sessionId,
  (chatId) => chats.get(chatId)?.title,
  ({ chatId }, serverId) => chats.get(chatId)?.serverIds.includes(serverId) === true,
);
const listeners = new Set<() => void>();
const copyReplies = new Map<string, (allow: boolean) => void>();
let revision = 0;
let sequence = 0;

function id() {
  return String(++sequence);
}

function notify() {
  revision++;
  for (const listener of listeners) listener();
}

function createChat(title: string, model = initialModel): DemoChat {
  const effort = model.levels.includes("medium") ? "medium" : model.recommended;
  return { id: id(), title, model, effort, serverIds: [], turns: [], prompts: [], comparisons: [] };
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

function ssh(chat: DemoChat, target: string, command: string, stdin?: string) {
  const output = new Map([
    ["hostname", target],
    ["docker ps -a", "NAMES      STATUS\nnginx      Up 2 days\nworker     Exited (0)"],
    ["bash -s", target + "\nup 14 days, 3:12"],
    ["whoami", "operator"],
    ["nginx -t", "nginx: configuration file /etc/nginx/nginx.conf test is successful"],
    [
      "docker compose -p shop logs --since=2m --tail=50 nginx",
      '2026/12/26 10:15:34 [error] upstream timed out while reading response header from upstream, request: "POST /api/orders HTTP/1.1"',
    ],
  ]).get(command.trim());
  const error = output === undefined ? "Для этой команды нет демонстрационного вывода." : "";
  const run = terminal.begin({ chatId: chat.id }, target, "ssh");
  run?.sent({ kind: "ssh", command });
  if (stdin !== undefined) run?.stdin(stdin);
  if (output) run?.output("stdout", output + "\n");
  if (error) run?.output("stderr", error + "\n");
  run?.finish({
    status: error ? "error" : "ok",
    delivery: "sent",
    reason: null,
    exitCode: error ? 127 : 0,
    durationMs: 124,
  });
}

function command(chat: DemoChat, target: string, text: string, edited = false): CommandPrompt {
  return {
    kind: "command",
    id: id(),
    targetIds: [target],
    containerId: "",
    text,
    stdin: null,
    purpose: text === "docker ps -a" ? "Показать все контейнеры, включая остановленные." :
      text === "nginx -t" ? "Проверить конфигурацию nginx." : "Выполнить команду на выбранном сервере.",
    effect: "unknown",
    warning: text.startsWith("docker compose restart") ? "Сервисы Compose будут перезапущены." : "",
    edited,
    editable: true,
    templateId: "",
    arguments: [],
    sshExec: {
      target,
      targets: chat.serverIds,
      details: text === "docker ps -a" ? "Флаг -a включает остановленные контейнеры." : text,
    },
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
ssh(openingChat, "prod-web", "bash -s", "hostname\nuptime");
openingChat.prompts.push(command(openingChat, "prod-web", "nginx -t"));
const ping = terminal.begin({ chatId: openingChat.id }, "prod-web", "ssh");
ping?.sent({ kind: "ssh", command: "ping -c 20 localhost" });
const transfer = terminal.begin({ chatId: openingChat.id }, "stage-web", "sftp");
transfer?.sent({ kind: "sftp", direction: "read", path, peerPath: null });
let tick = 0;
const timer = setInterval(() => {
  tick++;
  ping?.output("stdout", `64 bytes from localhost: icmp_seq=${tick} ttl=64 time=0.03 ms\n`);
  transfer?.progress(tick * 5120, 102400);
  if (tick < 20) return;
  const outcome = { status: "ok", delivery: "sent", reason: null, exitCode: 0, durationMs: 20000 } as const;
  ping?.finish(outcome);
  transfer?.finish(outcome);
  clearInterval(timer);
}, 1000);
ssh(openingChat, "prod-web", "nginx -t");

function findComparison(proposalId: string) {
  for (const chat of chats.values()) {
    const index = chat.comparisons.findIndex(({ id }) => id === proposalId);
    const proposal = chat.comparisons[index];
    if (proposal) return { chat, index, proposal };
  }
  throw new Error("Сравнение недоступно");
}

// В макете расширяем карточку до появления двухшагового отказа в рабочем окне.
let submittedReason: string | undefined;

function previewDecline(event: MouseEvent | KeyboardEvent) {
  if (submittedReason !== undefined || !(event.target instanceof HTMLElement)) return;
  const card = event.target.closest(".approval-card");
  const fields = card?.querySelector("fieldset");
  const cancel = fields?.querySelector<HTMLButtonElement>(".approval-actions button");
  if (!fields?.querySelector('textarea') || !cancel || fields.disabled) return;
  if (event instanceof KeyboardEvent) {
    if (event.key !== "Escape" || event.isComposing) return;
  } else if (event.target !== cancel) return;
  event.preventDefault();
  event.stopPropagation();
  if (event instanceof KeyboardEvent && event.repeat) return;

  const template = document.querySelector<HTMLTemplateElement>("#decline-command")!;
  const form = template.content.querySelector("form")!.cloneNode(true) as HTMLFormElement;
  const reason = form.querySelector("textarea")!;
  const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const actions = cancel.parentElement!;
  fields.disabled = true;
  actions.style.display = "none";
  fields.after(form);
  reason.focus();
  submit.scrollIntoView({ block: "nearest" });

  function back() {
    form.remove();
    fields!.disabled = false;
    actions.style.display = "";
    cancel!.focus();
  }

  reason.oninput = () => {
    submit.disabled = reason.value.length > 2048;
    form.querySelector("p")!.hidden = !submit.disabled;
  };
  form.querySelector("button")!.onclick = back;
  form.onkeydown = (key) => {
    if (key.key !== "Escape" || key.isComposing) return;
    key.stopPropagation();
    if (!key.repeat) back();
  };
  form.onsubmit = (submitEvent) => {
    submitEvent.preventDefault();
    if (submit.disabled) return;
    back();
    submittedReason = reason.value;
    cancel.click();
    submittedReason = undefined;
  };
}

document.addEventListener("click", previewDecline, true);
document.addEventListener("keydown", previewDecline, true);

window.ide = {
  async terminalServers(chat, after = 0) {
    const page = terminal.servers(chat, after);
    if (!page) throw new Error("Журнал недоступен");
    return page;
  },
  async readTerminal(request) {
    const page = terminal.read(request);
    if (!page) throw new Error("Журнал недоступен");
    return page;
  },
  async exportTerminal() {
    throw new Error("Выгрузка доступна в настольном приложении");
  },
  onTerminalChange(chat, callback) {
    const stop = terminal.subscribe(chat, callback);
    queueMicrotask(() => callback(!stop));
    return stop ?? (() => {});
  },
  async snapshot(): Promise<SessionView> {
    const current = [...chats.values()].map((chat) => ({
      id: chat.id,
      title: chat.title,
      model: catalog.find(({ id }) => id === chat.model.id)!,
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
    };
  },
  onChange(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  async listModels() {
    return catalog;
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
    if (!model.levels.includes(chat.effort)) chat.effort = model.recommended;
    notify();
  },
  async closeChat(chatId) {
    for (const prompt of chats.get(chatId)!.prompts) {
      if (prompt.kind === "file-copy") copyReplies.get(prompt.id)?.(false);
    }
    chats.delete(chatId);
    terminal.closeChat(chatId);
    notify();
  },
  async listChats() {
    return [...chats.values()].map(({ id, title }) => ({ id, title }));
  },
  async setServers(chatId, serverIds) {
    const chat = chats.get(chatId)!;
    chat.serverIds = [...serverIds];
    terminal.retireInvalid(chatId);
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
        if (decision.kind === "deny") {
          const turn = chat.turns.at(-1)!;
          const reason = submittedReason?.trim() ? " Причина: " + submittedReason : "";
          const text = "Команда на " + prompt.targetIds[0] + " отклонена." + reason;
          chat.turns[chat.turns.length - 1] = {
            ...turn,
            messages: [...turn.messages, { id: id(), role: "assistant", text, complete: true }],
          };
        }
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
      const transfer = terminal.begin({ chatId: chat.id }, file.serverId, "sftp");
      transfer?.sent({ kind: "sftp", direction: "read", path: file.path, peerPath: null });
      transfer?.finish({ status: "ok", delivery: "sent", reason: null, exitCode: null, durationMs: 142 });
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
        const transfer = terminal.begin({ chatId: chat.id }, to.serverId, "sftp");
        transfer?.sent({ kind: "sftp", direction: "write", path: to.path, peerPath: from.path });
        transfer?.finish({ status: "ok", delivery: "sent", reason: null, exitCode: null, durationMs: 142 });
      }
      notify();
      return allowed ? "ok" : "denied";
    }
    return "STALE";
  },
  async resume(chatId) {
    return agent(chats.get(chatId)!);
  },
  async interrupt() {},
  async decideContainer() {},
  async decideTemplate() {},
  async replyFields() {},
} satisfies Ide;

// До изменения Shell используем штатную форму для открытия и выбора нового чата.
function previewModelPicker() {
  const create = document.querySelector<HTMLButtonElement>(".model-footer button[type=submit]:enabled");
  if (create) {
    create.click();
    return;
  }
  const chat = chats.get(document.querySelector<HTMLElement>("#messages")?.dataset.chatId ?? "");
  const trigger = document.querySelector<HTMLButtonElement>(".model-trigger");
  if (!chat || !trigger) return;

  const caption = () => {
    trigger.dataset.effort = chat.effort;
    trigger.setAttribute("aria-label", `Модель чата: ${chat.model.displayName}, ${chat.effort}`);
  };
  caption();
  const menu = document.querySelector(".model-menu");
  if (!menu || menu.querySelector(".effort-controls")) return;
  const template = document.querySelector<HTMLTemplateElement>("#effort-picker")!;
  menu.append(template.content.cloneNode(true));
  const select = menu.querySelector("select")!;
  const slider = menu.querySelector("input")!;
  for (const model of models) select.add(new Option(model.displayName, model.id));
  select.value = chat.model.id;
  const update = () => {
    const { levels } = chat.model;
    slider.max = String(levels.length - 1);
    slider.value = String(levels.indexOf(chat.effort));
    slider.setAttribute("aria-valuetext", chat.effort);
    menu.querySelector("output")!.value = chat.effort;
    menu.querySelector(".effort-controls div")!.replaceChildren(...levels.map((level) => {
      const tick = document.createElement("span");
      tick.textContent = level;
      return tick;
    }));
    caption();
  };
  select.onchange = async () => {
    await window.ide.setModel(chat.id, select.value);
    update();
  };
  slider.oninput = () => {
    chat.effort = chat.model.levels[slider.valueAsNumber]!;
    update();
  };
  update();
}
new MutationObserver(previewModelPicker).observe(document.body, { childList: true, subtree: true });

createRoot(document.getElementById("root")!).render(createElement(Shell));
