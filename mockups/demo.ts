import { createTerminalJournal } from "../src/application/terminal";
import { createMessageQueue } from "../src/application/agent/message-queue";
import type { QueueView } from "../src/contracts/queue";
import type { CloseRequest } from "../src/contracts/session";
import {
  maxAgentTurns,
  maxMessageLength,
  maxTurnMessages,
  type AgentTurn,
  type DiagnosticCheck,
} from "../src/contracts/agent";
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
  queue: ReturnType<typeof createMessageQueue>;
  named: boolean;
  hold: boolean;
  requestId: string;
};

const sessionId = "mockup";
const models = [
  {
    isDefault: false,
    id: "gpt-6.2-sol",
    displayName: "GPT-6.2 Sol",
    levels: ["low", "medium", "high"],
    recommended: "high",
  },
  {
    isDefault: true,
    id: "gpt-6.3-astra",
    displayName: "GPT-6.3 Astra",
    levels: ["low", "medium", "high", "xhigh", "max"],
    recommended: "medium",
  },
  {
    isDefault: false,
    id: "demo-only-high",
    displayName: "Demo High",
    levels: ["high", "xhigh"],
    recommended: "high",
  },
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
  const effort =
    configured && model.levels.includes(configured)
      ? configured
      : model.levels.includes("medium")
        ? "medium"
        : model.recommended;
  const check = { version: "0.180.0", workspace: "/demo/workspace", status: "ready" } as const;
  const queue = createMessageQueue(
    {
      maxLength: maxMessageLength,
      maxMessages: maxTurnMessages,
      fitsHistory: (messages) => messages.length < maxTurnMessages,
      fitsInput: (texts) => texts.join("\n").length <= maxMessageLength,
    },
    id,
  );
  return {
    queue,
    named: title !== "Новый чат",
    hold: false,
    requestId: id(),
    id: id(),
    title,
    model,
    effort,
    serverIds: [],
    turns: [],
    prompts: [],
    check,
  };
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
  if (status === "inProgress") chat.queue.attachTurn(address(chat), turnId);
}

function address(chat: DemoChat) {
  return { connection: window, threadId: chat.id };
}

function finishTurn(chat: DemoChat, status: "completed" | "interrupted" | "failed", lost = false) {
  const { attempt, turn } = chat.queue.snapshot();
  if (attempt)
    chat.queue.settle(
      attempt,
      lost ? { status: "unknown" } : { status: "unsent", reason: "paused" },
    );
  if (turn) chat.queue.finish(turn, status);
  if (status === "failed") chat.queue.fail();
  chat.prompts = [];
  const last = chat.turns.at(-1);
  if (last?.status === "inProgress") chat.turns[chat.turns.length - 1] = { ...last, status };
}

function view(chat: DemoChat): QueueView {
  return chat.queue.view(chat.requestId, chat.check.status === "ready" && !!chat.serverIds.length);
}

function advance(chat: DemoChat) {
  if (!view(chat).ready) return;
  const result = chat.queue.begin(address(chat));
  if (!result?.attempt) return;
  chat.prompts = [];
  schedule(chat, result.attempt);
}

function schedule(chat: DemoChat, attempt: object) {
  setTimeout(() => {
    if (!chat.hold && chat.queue.snapshot().attempt === attempt) accept(chat);
  }, 1700);
}

function accept(chat: DemoChat) {
  const { attempt, stopping } = chat.queue.snapshot();
  if (!attempt || stopping || chats.get(chat.id) !== chat) return;
  chat.hold = false;
  const turnId = attempt.turn?.turnId ?? id();
  const batch = chat.queue.settle(attempt, { status: "accepted", turnId });
  if (!chat.named) {
    chat.title = Array.from(batch[0]!.text.trim().replace(/\s+/gu, " ")).slice(0, 50).join("");
    chat.named = true;
  }
  const text = batch.map((item) => item.text).join("\n");
  const answer = response(chat, text);
  const messages = [
    ...(attempt.turn ? chat.turns.at(-1)!.messages : []),
    ...batch.map(({ id, text }) => ({ id, text, role: "user" as const, complete: true })),
    { id: id(), role: "assistant" as const, text: answer, complete: true },
  ].slice(-maxTurnMessages);
  const next = { id: turnId, status: "inProgress" as const, messages };
  if (attempt.turn) chat.turns.pop();
  chat.turns = [...chat.turns.slice(1 - maxAgentTurns), next];
  if (/^проверь sudo\s*$/iu.test(text)) finishTurn(chat, "completed");
  else if (!chat.prompts.length)
    setTimeout(() => {
      if (chat.turns.at(-1) === next && !chat.prompts.length && !chat.queue.snapshot().attempt)
        actions.finish(chat);
    }, 16000);
  advance(chat);
  notify();
}

function checkChat(chat: DemoChat) {
  if (chat.check.status === "pending" || chat.turns.at(-1)?.status === "inProgress") return;
  const { version, workspace } = chat.check;
  chat.check = { version, workspace, status: "pending" };
  notify();
  setTimeout(() => {
    if (!chats.has(chat.id)) return;
    chat.check = { ...chat.check, status: "ready" };
    advance(chat);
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
const mysql = createChat("Проверка MySQL");
mysql.serverIds = ["stage-web"];
addTurn(mysql, "Проверь состояние MySQL", "Для проверки нужна команда на stage-web.", "inProgress");
mysql.prompts = [command(mysql, "stage-web", "nginx -t")];
const logs = createChat("Анализ логов nginx");
logs.serverIds = ["prod-web"];
addTurn(logs, "Проверь логи nginx", "За 15 минут новых ошибок нет.");
const redis = createChat("Диагностика Redis");
redis.serverIds = ["prod-web"];
redis.queue.enqueue("Проверь соединение с Redis");
redis.queue.begin(address(redis));
finishTurn(redis, "failed", true);
redis.queue.enqueue("Сравни с утренними метриками");
const history = createChat("История диагностики");
history.serverIds = ["prod-web"];
for (let i = 1; i <= 13; i++)
  addTurn(
    history,
    "Проверь следующий интервал",
    "Сверил журнал за интервал " + i + ". Службы отвечают, ошибок подключения нет.",
  );
const chats = new Map(
  [history, redis, logs, mysql, failedChat, emptyChat, openingChat, queueChat].map((chat) => [
    chat.id,
    chat,
  ]),
);
addTurn(
  queueChat,
  "Выясни, почему /api/orders иногда возвращает 502 на prod-web.",
  "Сверяю журнал nginx и состояние PHP-FPM. Первые ошибки появились в 13:08.",
  "inProgress",
);
queueChat.hold = true;
queueChat.queue.enqueue("Проверь логи nginx");
advance(queueChat);
queueChat.queue.enqueue("Только за последние 15 минут");
queueChat.queue.enqueue("Исключи запросы от мониторинга");

function agent(chat: DemoChat) {
  return {
    chatId: chat.id,
    availability: "connected" as const,
    partial: false,
    turns: [...chat.turns],
    check: chat.check,
  };
}

function ssh(chat: DemoChat, target: string, command: string, stdin?: string) {
  const output = new Map([
    ["hostname", target],
    [
      "tail -n 2 /var/log/nginx/error.log",
      "13:08:14 upstream timed out, request: GET /api/orders\n13:08:19 upstream timed out, request: GET /api/orders",
    ],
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
    purpose:
      text === "docker ps -a"
        ? "Показать все контейнеры, включая остановленные."
        : text === "nginx -t"
          ? "Проверить конфигурацию nginx."
          : "Выполнить команду на выбранном сервере.",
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
  const outcome = {
    status: "ok",
    delivery: "sent",
    reason: null,
    exitCode: 0,
    durationMs: 20000,
  } as const;
  ping?.finish(outcome);
  clearInterval(timer);
}, 1000);
ssh(openingChat, "prod-web", "nginx -t");

function response(chat: DemoChat, text: string) {
  const target = chat.serverIds.find((id) => text.includes(id)) ?? chat.serverIds[0]!;
  const exec = text.match(/^выполни\s+(.+?)(?:\s+на\s+(?:prod|stage)-web)?$/iu);
  let answer = "Подготовил команду. Проверьте её перед выполнением.";
  if (/^проверь sudo\s*$/iu.test(text)) {
    for (const server of chat.serverIds) {
      for (const [group, tool] of [
        ["system", "ps '-e'"],
        ["docker", "docker ps"],
      ] as const) {
        ssh(chat, server, "exec " + tool);
        if (sudoEnabled(server, group)) ssh(chat, server, "exec sudo -n -k -- " + tool);
      }
    }
    answer =
      "Проверил процессы и контейнеры без sudo, затем с sudo для разрешённых групп. Команды видны в терминале каждого выбранного сервера.";
  } else if (/обоих/iu.test(text)) {
    answer = "Проверьте команды для выбранных серверов.";
    chat.prompts = [...chat.serverIds.map((target) => command(chat, target, "nginx -t"))];
  } else if (exec) {
    chat.prompts = [command(chat, target, exec[1]!)];
  } else return "Принял уточнения. Проверяю журнал и состояние служб.";
  return answer;
}

let closeRequest: CloseRequest | undefined;
function close(chatId: string | null) {
  if (closeRequest) return;
  let agents = 0;
  let messages = 0;
  for (const chat of chats.values()) {
    if (chatId !== null && chat.id !== chatId) continue;
    const queue = view(chat);
    if (queue.canStop || queue.stopping) agents++;
    messages += queue.entries.length;
    chat.queue.setClosing(true);
  }
  closeRequest = { id: id(), chatId, agents, messages };
  notify();
}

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
      queue: view(chat),
      prompts: [...chat.prompts],
    }));
    return {
      sessionId,
      ...(closeRequest && { closeRequest }),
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
  async renameChat(chatId, title) {
    const chat = chats.get(chatId);
    if (!chat) throw new Error("Unknown chat");
    chat.named = true;
    chat.title = title;
    notify();
  },
  async decideClose(requestId, confirm) {
    if (requestId !== closeRequest?.id) throw new Error("Unknown request");
    const { chatId } = closeRequest;
    closeRequest = undefined;
    for (const chat of chats.values()) {
      if (chatId !== null && chat.id !== chatId) continue;
      if (confirm) {
        chats.delete(chat.id);
        terminal.closeChat(chat.id);
      } else {
        chat.queue.setClosing(false);
        advance(chat);
      }
    }
    notify();
  },
  async closeChat(chatId) {
    close(chatId);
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
        for (const [group, enabled] of [
          ["system", system],
          ["docker", docker],
        ] as const) {
          const key = id + ":" + group;
          if (enabled) next.add(key);
          else next.delete(key);
        }
      }
      localStorage.setItem(sudoKey, [...next].join(","));
      sudo.clear();
      for (const key of next) sudo.add(key);
    }
    if (
      settings.serverIds.length !== chat.serverIds.length ||
      settings.serverIds.some((id) => !chat.serverIds.includes(id))
    ) {
      await window.ide.setServers(settings.chatId, settings.serverIds);
    } else if (settings.sudo.length) {
      notify();
    }
  },
  async setServers(chatId, serverIds) {
    const chat = chats.get(chatId)!;
    chat.serverIds = [...serverIds];
    terminal.retireInvalid(chatId);
    chat.queue.targetsChanged();
    chat.prompts = [];
    finishTurn(chat, "interrupted");
    notify();
  },
  async queueCommand(chatId, action) {
    const chat = chats.get(chatId)!;
    const { queue } = chat;
    const { token, edit, closing } = queue.snapshot();
    const stale = { error: "Состояние очереди изменилось." };
    if (closing) return stale;
    if (action.kind === "enqueue") {
      if (chat.requestId !== action.requestId || !view(chat).ready) return stale;
      const result = queue.enqueue(action.text);
      if (result.error !== undefined) return { error: result.error };
      chat.requestId = id();
      advance(chat);
      notify();
      return { messageId: result.message.id };
    }
    if (action.token !== token) return stale;
    switch (action.kind) {
      case "edit":
        if (!queue.beginEdit(action.id, document)) return stale;
        break;
      case "save": {
        if (edit?.id !== action.id) return stale;
        const error = queue.save(edit, action.text);
        if (error) return { error };
        break;
      }
      case "cancel":
        if (edit?.id !== action.id) return stale;
        queue.cancel(edit);
        break;
      case "remove":
        if (!queue.remove(action.id)) return stale;
        break;
      case "retry":
        if (!queue.retry(action.id)) return stale;
        break;
      case "resume":
        if (!queue.resume(view(chat).ready)) return stale;
        break;
      case "stop": {
        const stop = queue.stop();
        if (!stop) return stale;
        chat.prompts = [];
        setTimeout(() => {
          finishTurn(chat, "interrupted");
          queue.stopped(stop);
          notify();
        }, 900);
      }
    }
    advance(chat);
    notify();
    return { applied: true };
  },
  async sendMessage() {
    throw new Error("Используйте очередь сообщений");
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
              messages: [
                ...turn.messages.slice(1 - maxTurnMessages),
                { id: id(), role: "assistant", text, complete: true },
              ],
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

const actions = {
  confirm: accept,
  hold(chat: DemoChat) {
    chat.hold = !chat.hold;
    if (!chat.hold) accept(chat);
  },
  bulk(chat: DemoChat) {
    for (const text of [
      "Проверь журнал nginx",
      "Ограничь выборку последними 15 минутами",
      "Исключи мониторинг",
      "Сравни интервалы с пиковыми значениями времени ответа upstream и количеством активных соединений. Для каждого интервала приведи пример из журнала.",
      "Собери краткий отчёт",
    ])
      chat.queue.enqueue(text);
    advance(chat);
    notify();
  },
  ask(chat: DemoChat) {
    if (!chat.queue.snapshot().turn)
      addTurn(chat, "Проверь nginx", "Подготовил команду.", "inProgress");
    chat.prompts = [command(chat, chat.serverIds[0]!, "nginx -t")];
    notify();
  },
  loss(chat: DemoChat) {
    finishTurn(chat, "failed", true);
    checkChat(chat);
  },
  err(chat: DemoChat) {
    finishTurn(chat, "failed");
    notify();
  },
  finish(chat: DemoChat) {
    finishTurn(chat, "completed");
    advance(chat);
    notify();
  },
};

const storageKey = "server-debugger.demo.queue";
type Saved = {
  sequence: number;
  selected?: string;
  drafts: [string, string][];
  chats: (Omit<DemoChat, "queue"> & { queue: QueueView })[];
};

export const demo = {
  chats,
  actions,
  close,
  initiallyCollapsed(chatId: string) {
    return chatId !== queueChat.id || window.innerWidth < 1100;
  },
  save(selected: string | undefined, drafts: Saved["drafts"]) {
    try {
      const data = [...chats.values()].map((chat) => ({ ...chat, queue: view(chat) }));
      sessionStorage.setItem(
        storageKey,
        JSON.stringify({ sequence, selected, drafts, chats: data }),
      );
    } catch {
      // Storage may be disabled for file URLs.
    }
  },
  reset() {
    try {
      sessionStorage.removeItem(storageKey);
    } catch {}
  },
  restore() {
    const [navigation] = performance.getEntriesByType(
      "navigation",
    ) as PerformanceNavigationTiming[];
    if (navigation?.type !== "reload") return;
    let saved: Saved;
    try {
      saved = JSON.parse(sessionStorage.getItem(storageKey) ?? "null");
      if (!saved) return;
    } catch {
      return;
    }
    sequence = saved.sequence;
    chats.clear();
    for (const { queue, ...data } of saved.chats) {
      const chat = { ...createChat(data.title), ...data };
      chats.set(chat.id, chat);
      const last = chat.turns.at(-1);
      if (last?.status === "inProgress") chat.queue.attachTurn(address(chat), last.id);
      const end = queue.entries.findLastIndex((entry) => entry.status !== "waiting") + 1;
      const prefix = queue.entries.slice(0, end);
      for (const entry of prefix) chat.queue.enqueue(entry.text);
      const attempt = chat.queue.begin(address(chat))?.attempt;
      if (attempt && !queue.attempt) {
        chat.queue.settle(attempt, { status: "unknown" });
        prefix.forEach((entry, i) => {
          if (entry.status === "waiting") chat.queue.retry(attempt.messages[i]!.id);
        });
      }
      for (const entry of queue.entries.slice(end)) chat.queue.enqueue(entry.text);
      if (queue.manual || queue.stopping) {
        chat.queue.attachTurn(address(chat), id());
        const stop = chat.queue.stop();
        finishTurn(chat, "interrupted");
        if (stop) chat.queue.stopped(stop);
      }
      if (queue.failed) chat.queue.fail();
      if (queue.changedTargets) chat.queue.targetsChanged();
      if (chat.check.status === "pending") chat.check = { ...chat.check, status: "ready" };
      if (attempt && queue.attempt) schedule(chat, attempt);
      advance(chat);
    }
    return saved;
  },
};
