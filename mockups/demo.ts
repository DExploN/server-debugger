import { createTerminalJournal } from "../src/application/terminal";
import { maxAgentTurns, type AgentTurn, type DiagnosticCheck } from "../src/contracts/agent";
import type { CommandPrompt } from "../src/contracts/approval";
import type { Ide, ModelView, SessionView, SudoGroup } from "../src/contracts/session";

type DemoChat = {
  id: string;
  title: string;
  model: ModelView;
  effort: string;
  serverIds: readonly string[];
  turns: AgentTurn[];
  prompts: CommandPrompt[];
  check: DiagnosticCheck;
};

const sessionId = "mockup";
const models = [
  { isDefault: false, id: "gpt-6.2-sol", displayName: "GPT-6.2 Sol", levels: ["low", "medium", "high"], recommended: "high" },
  { isDefault: true, id: "gpt-6.3-astra", displayName: "GPT-6.3 Astra", levels: ["low", "medium", "high", "xhigh", "max"], recommended: "medium" },
  { isDefault: false, id: "demo-only-high", displayName: "Demo High", levels: ["high", "xhigh"], recommended: "high" },
] satisfies ModelView[];
// В макете параметры ссылки имитируют поля TOML.
const settings = new URLSearchParams(location.search);
const preferred = settings.get("model");
const initialModel = models.find(({ id }) => id === preferred) ?? models[0]!;
const servers = ["prod-web", "stage-web"].map((id) => ({ id, label: id }));
const sudoKey = "server-debugger.mockup.sudo";
const sudo = new Set<string>();
try {
  for (const setting of (localStorage.getItem(sudoKey) ?? "").split(",")) {
    if (setting) sudo.add(setting);
  }
} catch {
  // The demo can open when browser storage is unavailable.
}

function sudoEnabled(server: string, group: SudoGroup) {
  return sudo.has(server + ":" + group);
}
const terminal = createTerminalJournal<{ chatId: string }>(
  sessionId,
  (chatId) => chats.get(chatId)?.title,
  ({ chatId }, serverId) => chats.get(chatId)?.serverIds.includes(serverId) === true,
);
const listeners = new Set<() => void>();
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
  const configured = settings.get("model_reasoning_effort");
  const effort = configured && model.levels.includes(configured) ? configured : model.levels.includes("medium") ? "medium" : model.recommended;
  const check = { version: "0.180.0", workspace: "/demo/workspace", status: "ready" } as const;
  return { id: id(), title, model, effort, serverIds: [], turns: [], prompts: [], check };
}

function addTurn(
  chat: DemoChat,
  question: string,
  answer: string,
  status: AgentTurn["status"] = "completed",
) {
  const turnId = id();
  chat.turns = [
    ...chat.turns.slice(1 - maxAgentTurns),
    {
      id: turnId,
      status,
      messages: [
        { id: id(), role: "user", text: question, complete: true },
        { id: id(), role: "assistant", text: answer, complete: true },
      ],
    },
  ];
  return turnId;
}

function finishTurn(chat: DemoChat, status: "completed" | "interrupted") {
  const turn = chat.turns.at(-1);
  if (turn?.status !== "inProgress") return;
  chat.turns[chat.turns.length - 1] = { ...turn, status };
}

function checkChat(chat: DemoChat) {
  if (chat.check.status === "pending" || chat.turns.at(-1)?.status === "inProgress") return;
  const { version, workspace } = chat.check;
  chat.check = { version, workspace, status: "pending" };
  notify();
  setTimeout(() => {
    if (!chats.has(chat.id)) return;
    chat.check = { ...chat.check, status: "ready" };
    notify();
  }, 1800);
}

const queueChat = createChat("Ошибка 502 на /api/orders");
queueChat.serverIds = ["prod-web"];
const openingChat = createChat("502 на /api/orders");
openingChat.serverIds = servers.map(({ id }) => id);
const emptyChat = createChat("Новый чат");
const failedChat = createChat("Проверка SSH");
failedChat.check = { ...failedChat.check, status: "failed", refusal: { code: "CHECK_INCOMPLETE" } };
const chats = new Map([queueChat, emptyChat, failedChat, openingChat].map((chat) => [chat.id, chat]));

function agent(chat: DemoChat) {
  return {
    chatId: chat.id,
    availability: "connected" as const,
    partial: false,
    turns: chat.turns,
    check: chat.check,
  };
}

function ssh(chat: DemoChat, target: string, command: string, stdin?: string) {
  const output = new Map([
    ["hostname", target],
    ["tail -n 2 /var/log/nginx/error.log",
      "13:08:14 upstream timed out, request: GET /api/orders\n13:08:19 upstream timed out, request: GET /api/orders"],
    ["exec ps '-e'", "  PID TTY          TIME CMD\n    1 ?        00:00:02 systemd"],
    ["exec docker ps", "NAMES      STATUS\nnginx      Up 2 days"],
    ["docker ps -a", "NAMES      STATUS\nnginx      Up 2 days\nworker     Exited (0)"],
    ["bash -s", target + "\nup 14 days, 3:12"],
    ["whoami", "operator"],
    ["nginx -t", "nginx: configuration file /etc/nginx/nginx.conf test is successful"],
    [
      "docker compose -p shop logs --since=2m --tail=50 nginx",
      '2026/12/26 10:15:34 [error] upstream timed out while reading response header from upstream, request: "POST /api/orders HTTP/1.1"',
    ],
  ]).get(command.trim().replace(/^exec sudo -n -k -- /, "exec "));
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
    agentSshExec: true,
    sshExec: {
      target,
      targets: chat.serverIds,
      details: text === "docker ps -a" ? "Флаг -a включает остановленные контейнеры." : text,
    },
  };
}

ssh(queueChat, "prod-web", "hostname");
ssh(queueChat, "prod-web", "tail -n 2 /var/log/nginx/error.log");
addTurn(
  openingChat,
  "На prod-web снова 502 при оформлении заказа. Проверь nginx на обоих серверах.",
  "В журнале nginx виден тайм-аут при обращении к upstream. Подготовил команду для повторной проверки конфигурации на prod-web.",
  "inProgress",
);
ssh(openingChat, "prod-web", "docker compose -p shop logs --since=2m --tail=50 nginx");
ssh(openingChat, "prod-web", "nginx -t");
ssh(openingChat, "stage-web", "nginx -t");
ssh(openingChat, "prod-web", "bash -s", "hostname\nuptime");
openingChat.prompts.push(command(openingChat, "prod-web", "nginx -t"));
const ping = terminal.begin({ chatId: openingChat.id }, "prod-web", "ssh");
ping?.sent({ kind: "ssh", command: "ping -c 20 localhost" });
let tick = 0;
const timer = setInterval(() => {
  tick++;
  ping?.output("stdout", `64 bytes from localhost: icmp_seq=${tick} ttl=64 time=0.03 ms\n`);
  if (tick < 20) return;
  const outcome = { status: "ok", delivery: "sent", reason: null, exitCode: 0, durationMs: 20000 } as const;
  ping?.finish(outcome);
  clearInterval(timer);
}, 1000);
ssh(openingChat, "prod-web", "nginx -t");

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
      model: { ...chat.model, effort: chat.effort },
      serverIds: chat.serverIds,
      containerRequests: [],
      agent: agent(chat),
      prompts: [...chat.prompts],
    }));
    return {
      sessionId,
      revision,
      chats: current,
      targetImport: {
        revision: 0,
        status: "ready",
        servers: servers.map((server) => ({
          ...server,
          system: sudoEnabled(server.id, "system"),
          docker: sudoEnabled(server.id, "docker"),
        })),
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
  async openChat(title) {
    const chat = createChat(title);
    chats.set(chat.id, chat);
    checkChat(chat);
    return chat.id;
  },
  async setModel(chatId, modelId, effort) {
    const model = models.find(({ id }) => id === modelId);
    const chat = chats.get(chatId);
    if (!chat || !model?.levels.includes(effort)) throw new Error("Invalid model selection");
    chat.model = model;
    chat.effort = effort;
    notify();
  },
  async closeChat(chatId) {
    chats.delete(chatId);
    terminal.closeChat(chatId);
    notify();
  },
  async listChats() {
    return [...chats.values()].map(({ id, title }) => ({ id, title }));
  },
  async applyServers(settings) {
    const chat = chats.get(settings.chatId);
    if (!chat || settings.importRevision !== 0 || settings.revision !== revision)
      throw new Error("Server settings are stale");
    if (settings.sudo.length) {
      const next = new Set(sudo);
      for (const { id, system, docker } of settings.sudo) {
        for (const [group, enabled] of [["system", system], ["docker", docker]] as const) {
          const key = id + ":" + group;
          if (enabled) next.add(key);
          else next.delete(key);
        }
      }
      localStorage.setItem(sudoKey, [...next].join(","));
      sudo.clear();
      for (const key of next) sudo.add(key);
    }
    if (settings.serverIds.length !== chat.serverIds.length ||
        settings.serverIds.some((id) => !chat.serverIds.includes(id))) {
      await window.ide.setServers(settings.chatId, settings.serverIds);
    } else if (settings.sudo.length) {
      notify();
    }
  },
  async setServers(chatId, serverIds) {
    const chat = chats.get(chatId)!;
    chat.serverIds = [...serverIds];
    terminal.retireInvalid(chatId);
    chat.prompts = [];
    finishTurn(chat, "interrupted");
    notify();
  },
  async sendMessage(chatId, text) {
    const chat = chats.get(chatId)!;
    const target = chat.serverIds.find((id) => text.includes(id)) ?? chat.serverIds[0]!;
    const exec = text.match(/^выполни\s+(.+?)(?:\s+на\s+(?:prod|stage)-web)?$/iu);
    let answer = "Подготовил команду. Проверьте её перед выполнением.";
    if (/^проверь sudo\s*$/iu.test(text)) {
      for (const server of chat.serverIds) {
        for (const [group, tool] of [["system", "ps '-e'"], ["docker", "docker ps"]] as const) {
          const prefix = sudoEnabled(server, group) ? "sudo -n -k -- " : "";
          ssh(chat, server, "exec " + prefix + tool);
        }
      }
      answer = "Проверил процессы и контейнеры. Команды видны в терминале каждого выбранного сервера.";
    } else if (/обоих/iu.test(text)) {
      answer = "Проверьте команды для выбранных серверов.";
      chat.prompts = [
        ...chat.serverIds.map((target) => command(chat, target, "nginx -t")),
      ];
    } else {
      chat.prompts = [command(chat, target, exec?.[1] ?? "nginx -t")];
    }
    const turn = addTurn(chat, text, answer, chat.prompts.length ? "inProgress" : "completed");
    notify();
    return turn;
  },
  async replyPrompt(promptId, decision) {
    for (const chat of chats.values()) {
      const index = chat.prompts.findIndex(({ id }) => id === promptId);
      const prompt = chat.prompts[index];
      if (!prompt) continue;
      if (decision.kind === "edit") {
        chat.prompts.splice(index, 1, command(chat, decision.target, decision.command, true));
        notify();
      } else {
        if (decision.kind === "allow") ssh(chat, prompt.targetIds[0]!, prompt.text);
        const turn = chat.turns.at(-1);
        if (decision.kind === "decline") {
          const reason = decision.reason?.trim() ? " Причина: " + decision.reason : "";
          const text = "Команда на " + prompt.targetIds[0] + " отклонена." + reason;
          if (turn) {
            chat.turns[chat.turns.length - 1] = {
              ...turn,
              messages: [...turn.messages, { id: id(), role: "assistant", text, complete: true }],
            };
          }
        }
        chat.prompts.splice(index, 1);
        if (!chat.prompts.length) finishTurn(chat, "completed");
        notify();
      }
      return;
    }
  },
  async resume(chatId) {
    return agent(chats.get(chatId)!);
  },
  async checkChat(chatId) {
    const chat = chats.get(chatId);
    if (chat) checkChat(chat);
  },
  async interrupt(chatId, turnId) {
    const chat = chats.get(chatId);
    if (chat?.turns.at(-1)?.id !== turnId) return;
    chat.prompts = [];
    finishTurn(chat, "interrupted");
    notify();
  },
  async decideContainer() {},
  async decideTemplate() {},
  async replyFields() {},
} satisfies Ide;

// Прототип встраивается в заголовок активного чата только на странице макета.
const indicator = document.querySelector<HTMLButtonElement>("#check-button")!;
const dialog = document.querySelector<HTMLDialogElement>("#check-dialog")!;
const retry = document.querySelector<HTMLButtonElement>("#check-retry")!;
const labels = {
  ready: "Проверка пройдена",
  pending: "Идёт проверка…",
  failed: "Проверка не пройдена",
};
const descriptions = {
  ready: "Codex готов к работе. Проверка выполнена локально, без подключения к серверам.",
  pending: "Проверяем вход в ChatGPT и ограничения Codex на этом компьютере.",
  failed: "Не удалось подтвердить ограничения Codex. Отправка сообщений приостановлена.",
};

function activeChat() {
  const id = document.querySelector<HTMLElement>("#messages")?.dataset.chatId;
  return id ? chats.get(id) : undefined;
}

function showCheck(busy: boolean) {
  const chat = activeChat();
  const title = document.getElementById("title");
  if (!chat || !title) {
    dialog.close();
    indicator.hidden = true;
    return;
  }
  if (title.nextElementSibling !== indicator) title.after(indicator);
  indicator.hidden = false;
  const { status, version, workspace } = chat.check;
  indicator.dataset.check = status;
  indicator.title = "Самодиагностика чата · " + labels[status];
  indicator.setAttribute("aria-label", indicator.title);
  dialog.dataset.check = status;
  document.getElementById("check-status")!.textContent = labels[status];
  document.getElementById("check-description")!.textContent = descriptions[status];
  document.getElementById("check-login")!.textContent = status === "pending" ? "Проверяется" : "Подтверждён";
  document.getElementById("check-policy")!.textContent = {
    pending: "Проверяются", ready: "Подтверждены", failed: "Не подтверждены",
  }[status];
  document.getElementById("check-version")!.textContent = "Codex " + version;
  document.getElementById("check-workspace")!.textContent = workspace;

  document.getElementById("check-busy")!.hidden = !busy;
  retry.disabled = busy || status === "pending";
  retry.textContent = status === "failed" ? "Повторить попытку" : "Повторить проверку";
}

indicator.onclick = () => dialog.showModal();
retry.onclick = () => {
  const chat = activeChat();
  if (chat) checkChat(chat);
};
export const demo = {
  chats, models, queueChat, openingChat, emptyChat, failedChat, showCheck, checkChat, command,
  cancel(chat: DemoChat) {
    chat.prompts = [];
    finishTurn(chat, "interrupted");
  },
  create(title: string, servers: string[]) {
    const chat = createChat(title);
    chat.serverIds = servers;
    chats.set(chat.id, chat);
    notify();
    return chat;
  },
};
