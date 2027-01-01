import { createChatStore } from "../../src/renderer/features/chat/store";
import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { QueueReply, QueueView } from "../../src/contracts/queue";
import type { SessionView } from "../../src/contracts/session";
import { Shell } from "../../src/renderer/workbench/Shell";

const servers = [
  { id: "test-prod", label: "Prod", system: false, docker: false },
  { id: "test-stage", label: "Stage", system: false, docker: false },
];

let mount: HTMLElement;
let root: ReturnType<typeof createRoot>;
let session: SessionView;
const listeners = new Set<() => void>();
const snapshot = vi.fn(() => Promise.resolve(session));
const openChat = vi.fn(() => Promise.resolve("C"));
const models = [
  {
    id: "sol",
    displayName: "Sol",
    isDefault: false,
    levels: ["low", "medium", "high"],
    recommended: "high",
  },
  {
    id: "astra",
    displayName: "Astra",
    isDefault: true,
    levels: ["high", "xhigh", "max"],
    recommended: "xhigh",
  },
];
const listModels = vi.fn(async () => models);
const setModel = vi.fn(async (chatId: string, modelId: string, effort: string) => {
  const model = models.find(({ id }) => id === modelId)!;
  change({
    ...session,
    revision: session.revision + 1,
    chats: session.chats.map((chat) =>
      chat.id === chatId ? { ...chat, model: { ...model, effort } } : chat,
    ),
  });
});
const queueCommand = vi.fn(async (): Promise<QueueReply> => ({ messageId: "message" }));
const emptyQueue: QueueView = {
  requestId: "slot",
  token: "current",
  entries: [],
  attempt: null,
  editing: null,
  error: null,
  ready: true,
  awaitingEnd: false,
  stopping: false,
  manual: false,
  changedTargets: false,
  failed: false,
  closing: false,
  canStop: false,
  canResume: false,
};
const sendMessage = vi.fn(async () => "turn");

function change(value: SessionView) {
  session = value;
  for (const listener of listeners) listener();
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("ide", {
    snapshot,
    terminalServers: async () => ({ serverIds: [], nextAfter: 0, latest: 0 }),
    onTerminalChange(_chat: unknown, callback: (closed: boolean) => void) {
      queueMicrotask(() => callback(false));
      return () => {};
    },
    onChange(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    queueCommand,
    sendMessage,
    openChat,
    listModels,
    setModel,
    cancelModels: async () => {},
  });
  session = {
    sessionId: "local",
    revision: 1,
    targetImport: { servers, status: "ready", revision: 0 },
    chats: ["B", "A"].map((id) => ({
      id,
      title: id,
      serverIds: id === "A" ? servers.map((server) => server.id) : ["test-stage"],
      containerRequests: [],
    })),
  };
  mount = document.body.appendChild(document.createElement("div"));
  root = createRoot(mount);
});

afterEach(() => {
  act(() => root.unmount());
  mount.remove();
  listeners.clear();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function button(text: string) {
  const found = [...document.querySelectorAll("button")].find(
    (item) =>
      (item.getAttribute("aria-label") ??
        item.querySelector(".clip")?.textContent ??
        item.textContent?.trim()) === text,
  );
  if (!found) throw new Error(`Button not found: ${text}`);
  return found;
}

function draft() {
  const field = mount.querySelector<HTMLTextAreaElement>("#draft");
  if (!field) throw new Error("Missing draft");
  return field;
}

function type(text: string, field = draft()) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, text);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

test("draft and late replies stay with A", async () => {
  await act(async () =>
    root.render(
      <StrictMode>
        <Shell />
      </StrictMode>,
    ),
  );
  expect(listeners.size).toBe(1);
  act(() => type("черновик A"));
  act(() => button("B").click());
  act(() => type("черновик B"));
  const late = {
    chatId: "A",
    availability: "connected" as const,
    partial: false,
    turns: [
      {
        id: "turn",
        status: "completed" as const,
        messages: [
          { id: "reply", role: "assistant" as const, text: "Поздний ответ A", complete: true },
        ],
      },
    ],
  };
  const chats = session.chats.map((chat) => (chat.id === "A" ? { ...chat, agent: late } : chat));
  await act(async () => change({ ...session, revision: 2, chats }));
  expect(mount.textContent).not.toContain("Поздний ответ A");
  expect(draft().value).toBe("черновик B");
  act(() => button("A").click());
  expect(draft().value).toBe("черновик A");
  expect(mount.textContent?.match(/Поздний ответ A/g)).toHaveLength(1);
  act(() => root.render(null));
  expect(listeners.size).toBe(0);
});

test("renders each assistant snapshot as inert Markdown and copies one code block", async ({
  onTestFinished,
}) => {
  const setData = vi.fn();
  const execCommand = vi.fn(() => {
    const event = new Event("copy", { cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { setData } });
    return !document.dispatchEvent(event);
  });
  Object.defineProperty(document, "execCommand", { configurable: true, value: execCommand });
  onTestFinished(() => {
    Reflect.deleteProperty(document, "execCommand");
  });
  await act(async () => root.render(<Shell />));
  const original = "**Сообщение оператора**";
  const snippet = "  echo hello  \n\n  done";
  const update = (text: string, status: "inProgress" | "completed" | "interrupted" | "failed") =>
    act(async () =>
      change({
        ...session,
        revision: session.revision + 1,
        chats: session.chats.map((chat) =>
          chat.id === "A"
            ? {
                ...chat,
                agent: {
                  chatId: chat.id,
                  availability: "connected",
                  partial: false,
                  turns: [
                    {
                      id: "formatting",
                      status,
                      messages: [
                        { id: "user", role: "user", text: original, complete: true },
                        { id: "reply", role: "assistant", text, complete: status !== "inProgress" },
                        {
                          id: "next",
                          role: "assistant",
                          text: "**Отдельный ответ**",
                          complete: true,
                        },
                      ],
                    },
                  ],
                },
              }
            : chat,
        ),
      }),
    );
  const messages = mount.querySelector("#messages")!;
  const incomplete = "### Снимок\n\n```sh\n" + snippet;
  await update(incomplete, "inProgress");
  expect(messages.querySelector(".user")?.textContent).toBe(original);
  expect(messages.querySelector("pre")?.textContent).toBe(snippet);
  expect(messages.querySelector("strong")?.textContent).toBe("Отдельный ответ");

  const complete = [
    incomplete + "\n```",
    "> **жирный** и *курсив*, ~~зачёркнутый~~, `inline`",
    "---",
    "1. первый\n   - вложенный",
    "| Имя | PID |\n| --- | ---: |\n| `sleep` | 7 |",
    "```fixture-lang\n  без подсветки  \n```",
    "```\n  без языка\n```",
    "<script>fixture</script>\n\n<b>обычный текст</b>",
    "[Файл](file:///fixture.txt) ![Схема](https://example.invalid/image.png)",
  ].join("\n\n");
  await update(complete, "completed");
  expect(messages.querySelectorAll("h3")).toHaveLength(1);
  expect(messages.querySelector("h3")?.textContent).toBe("Снимок");
  expect(messages.querySelectorAll("pre")).toHaveLength(3);
  expect(messages.querySelector("pre .hljs-built_in")?.textContent).toBe("echo");
  expect([...messages.querySelectorAll("pre")].slice(1).map((pre) => pre.textContent)).toEqual([
    "  без подсветки  ",
    "  без языка",
  ]);
  expect(messages.querySelector("blockquote strong")?.textContent).toBe("жирный");
  expect(messages.querySelector("blockquote em")?.textContent).toBe("курсив");
  expect(messages.querySelector("blockquote del")?.textContent).toBe("зачёркнутый");
  expect(messages.querySelector("ol ul li")?.textContent).toBe("вложенный");
  expect(messages.querySelector("hr")).toBeTruthy();
  expect(messages.querySelector("th[data-align=right]")?.textContent).toBe("PID");
  expect(messages.querySelector("td code")?.textContent).toBe("sleep");
  expect(messages.querySelector("a, script, b, img, iframe, [src], [href]")).toBeNull();
  expect(messages.textContent).toContain("Файл");
  expect(messages.textContent).toContain("Схема");

  const code = messages.querySelector("figure")!;
  const copy = () => code.querySelector("button")!.click();
  await act(async () => copy());
  expect(execCommand).toHaveBeenCalledExactlyOnceWith("copy");
  expect(setData).toHaveBeenCalledExactlyOnceWith("text/plain", snippet);
  expect(code.querySelector("[role=status]")?.textContent).toBe("Скопировано");
  execCommand.mockReturnValueOnce(false);
  await act(async () => copy());
  expect(window.getSelection()?.toString()).toBe(snippet);
  expect(code.querySelector("[role=status]")?.textContent).toContain("Ctrl+C");

  await update(incomplete, "interrupted");
  expect(messages.textContent).toContain("Ход остановлен.");
  expect(messages.querySelector("pre")?.textContent).toBe(snippet);
  act(() => button("B").click());
  expect(mount.querySelector("#messages pre")).toBeNull();
  await update(incomplete + "!", "failed");
  act(() => button("A").click());
  const restored = mount.querySelector("#messages")!;
  expect(restored.textContent).toContain("Ход завершился с ошибкой.");
  expect(restored.querySelector("pre")?.textContent).toBe(snippet + "!");
  expect(restored.querySelector("strong")?.textContent).toBe("Отдельный ответ");
});

function enter(options: KeyboardEventInit = {}) {
  return draft().dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      ...options,
    }),
  );
}

test("Enter sends once and a rejected send preserves the text", async () => {
  await act(async () => root.render(<Shell />));
  act(() => type("   "));
  act(() => {
    enter();
  });
  expect(sendMessage).not.toHaveBeenCalled();

  act(() => type("Проверить"));
  act(() => {
    expect(enter({ isComposing: true })).toBe(true);
    expect(enter({ shiftKey: true })).toBe(true);
  });
  expect(sendMessage).not.toHaveBeenCalled();

  const rejected = Promise.withResolvers<string>();
  sendMessage.mockReturnValueOnce(rejected.promise);
  act(() => {
    enter();
    enter({ repeat: true });
    enter();
  });
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith("A", "Проверить");
  await act(async () => rejected.reject(new Error("refused")));
  expect(draft().value).toBe("Проверить");
  expect(mount.querySelector('[role="alert"]')?.textContent).toContain("Не удалось отправить");

  await act(async () => {
    enter();
  });
  expect(draft().value).toBe("");
});

test("rereads after invalidation, ignores stale snapshots and drops closed drafts", async () => {
  const held = Promise.withResolvers<SessionView>();
  const initial = session;
  snapshot.mockReturnValueOnce(held.promise);
  await act(async () => root.render(<Shell />));
  expect(listeners.size).toBe(1);
  await act(async () => {
    change({
      ...initial,
      revision: 3,
      chats: initial.chats.map((chat) => (chat.id === "A" ? { ...chat, serverIds: [] } : chat)),
    });
    held.resolve(initial);
  });
  act(() => type("Отозванный сервер"));
  const opener = button("Серверы");
  expect(opener.disabled).toBe(false);
  act(() => button("Выбрать серверы").click());
  expect(document.querySelector("dialog")?.open).toBe(true);
  expect(sendMessage).not.toHaveBeenCalled();
  act(() => {
    (document.querySelector('dialog button[aria-label="Закрыть"]') as HTMLButtonElement).click();
  });

  const current = session;
  snapshot.mockReturnValueOnce(Promise.resolve(initial));
  await act(async () => change(current));
  expect(snapshot).toHaveBeenCalledTimes(4);
  expect(draft().value).toBe("Отозванный сервер");
  expect(button("Отправить").disabled).toBe(false);
  expect(sendMessage).not.toHaveBeenCalled();
  await act(async () =>
    change({ ...initial, revision: 4, chats: initial.chats.filter(({ id }) => id === "B") }),
  );
  await act(async () => change({ ...initial, revision: 5 }));
  act(() => button("A").click());
  expect(draft().value).toBe("");
});

test("retries reading without a session mutation and preserves the draft", async () => {
  await act(async () => root.render(<Shell />));
  act(() => type("Сохранённый ввод"));
  const refuse = () => Promise.reject(new Error("unavailable"));
  snapshot.mockImplementationOnce(refuse).mockImplementationOnce(refuse);
  await act(async () => change(session));
  expect(mount.textContent).toContain("Не удалось прочитать сессию.");
  expect(draft().disabled).toBe(true);
  await act(async () => button("Повторить чтение").click());
  expect(draft().value).toBe("Сохранённый ввод");
  expect(button("Отправить").disabled).toBe(false);
});

test("one click creates a chat, pending creation is deduplicated, and errors preserve the chat", async () => {
  const reply = Promise.withResolvers<string>();
  openChat.mockRejectedValueOnce(new Error("empty catalog")).mockReturnValueOnce(reply.promise);
  await act(async () => root.render(<Shell />));
  act(() => type("Черновик A"));
  await act(async () => button("Новый чат").click());
  expect(mount.querySelector('[role="alert"]')?.textContent).toContain(
    "Каталог моделей недоступен или пуст",
  );
  expect(mount.querySelector("h1")?.textContent).toBe("A");
  expect(draft().value).toBe("Черновик A");
  act(() => {
    const create = button("Новый чат");
    create.click();
    create.click();
  });
  expect(openChat.mock.calls).toEqual([["Новый чат"], ["Новый чат"]]);
  expect(document.querySelector("dialog")).toBeNull();
  await act(async () => {
    change({
      ...session,
      revision: 2,
      chats: [
        ...session.chats,
        {
          id: "C",
          title: "Новый чат",
          serverIds: [],
          containerRequests: [],
          model: { ...models[0]!, effort: "medium" },
        },
      ],
    });
    reply.resolve("C");
  });
  expect(mount.querySelector("h1")?.textContent).toBe("Новый чат");
  expect(button("Модель чата: Sol, medium")).toBeDefined();
  expect(draft().value).toBe("");
  act(() => button("A").click());
  expect(draft().value).toBe("Черновик A");
});

test("queues rapid effort updates, blocks sending, and restores the confirmed pair on refusal", async () => {
  session = {
    ...session,
    chats: session.chats.map((chat) => ({
      ...chat,
      model: { ...models[0]!, effort: "medium" },
    })),
  };
  const held = Promise.withResolvers<void>();
  const commit = setModel.getMockImplementation()!;
  setModel.mockImplementationOnce(async (id, model, effort) => {
    await held.promise;
    await commit(id, model, effort);
  });
  await act(async () => root.render(<Shell />));
  act(() => type("Сохранённый ввод"));
  await act(async () => button("Модель чата: Sol, medium").click());
  function selectModel(id: string) {
    const select = mount.querySelector("select")!;
    select.value = id;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }
  function effort(index: number) {
    const input = mount.querySelector<HTMLInputElement>('input[type="range"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
      input,
      String(index),
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  act(() => selectModel("astra"));
  expect(button("Модель чата: Astra, xhigh")).toBeDefined();
  act(() => effort(0));
  act(() => effort(2));
  expect(button("Модель чата: Astra, max")).toBeDefined();
  expect(button("Отправить").disabled).toBe(true);
  act(() => {
    enter();
  });
  expect(sendMessage).not.toHaveBeenCalled();
  expect(setModel).toHaveBeenCalledExactlyOnceWith("A", "astra", "xhigh");
  await act(async () => held.resolve());
  expect(setModel.mock.calls.at(-1)).toEqual(["A", "astra", "max"]);
  expect(session.chats.find((chat) => chat.id === "A")?.model).toMatchObject({
    id: "astra",
    effort: "max",
  });
  expect(button("Отправить").disabled).toBe(false);

  await act(async () => effort(0));
  await act(async () => selectModel("sol"));
  expect(session.chats.find((chat) => chat.id === "A")?.model).toMatchObject({
    id: "sol",
    effort: "high",
  });
  setModel.mockRejectedValueOnce(new Error("refused"));
  await act(async () => effort(0));
  expect(mount.querySelector('[role="alert"]')?.textContent).toBe(
    "Не удалось изменить модель и effort.",
  );
  expect(button("Модель чата: Sol, high")).toBeDefined();
  expect(draft().value).toBe("Сохранённый ввод");

  act(() => button("Модель чата: Sol, high").click());
  listModels.mockResolvedValueOnce([
    { ...models[0]!, levels: ["medium", "low"], recommended: "low" },
  ]);
  await act(async () => button("Модель чата: Sol, high").click());
  expect(mount.textContent).toContain("Текущий effort больше недоступен");
  expect(mount.querySelector('input[type="range"]')).toBeNull();
  expect(session.chats.find((chat) => chat.id === "A")?.model?.effort).toBe("high");
  await act(async () => button("Выбрать low").click());
  expect(session.chats.find((chat) => chat.id === "A")?.model?.effort).toBe("low");
  expect(mount.querySelector('input[type="range"]')?.getAttribute("aria-valuetext")).toBe("low");
});

test("a disconnected historical turn does not indicate waiting", async () => {
  const agent = {
    chatId: "A",
    availability: "connected",
    partial: false,
    turns: [{ id: "turn", status: "inProgress", messages: [] }],
  } as const;
  const base = session;
  const show = (revision: number, availability: "connected" | "unavailable") =>
    change({
      ...base,
      revision,
      chats: base.chats.map((chat) =>
        chat.id === "A" ? { ...chat, agent: { ...agent, availability } } : chat,
      ),
    });
  show(2, "connected");
  await act(async () => root.render(<Shell />));
  expect(mount.querySelector('.chat-dot[data-state="running"]')).not.toBeNull();
  await act(async () => show(3, "unavailable"));
  expect(mount.querySelector('.chat-dot[data-state="running"]')).toBeNull();
  expect(mount.textContent).toContain("Диагностика недоступна.");
});

test("self-check follows the active chat through retries and late replies", async () => {
  const checkChat = vi.fn(async (_chatId: string) => {});
  vi.stubGlobal("ide", { ...window.ide, checkChat });
  const base = session.chats;
  function show(status: "failed" | "pending" | "ready", busy = false) {
    change({
      ...session,
      revision: session.revision + 1,
      chats: base.map((chat) => ({
        ...chat,
        agent: {
          chatId: chat.id,
          availability: "connected",
          partial: false,
          turns:
            busy && chat.id === "A" ? [{ id: "turn", status: "inProgress", messages: [] }] : [],
          check: {
            version: "0.180.0",
            workspace: "/demo/workspace",
            status: chat.id === "A" ? status : "failed",
          },
        },
      })),
    });
  }
  const indicator = (label: string) => button("Самодиагностика чата · " + label);
  const details = () => document.querySelector("dialog");
  const retry = () => button("Повторить проверку");
  const send = () => button("Отправить");
  await act(async () => root.render(<Shell />));
  expect(mount.querySelector("[data-check]")).toBeNull();
  await act(async () => show("failed"));
  act(() => type("черновик A"));
  expect(send().disabled).toBe(true);
  act(() => indicator("Проверка не пройдена").click());
  expect(details()?.textContent).toContain("Отправка заблокирована");
  checkChat.mockRejectedValueOnce(new Error("private"));
  await act(async () => button("Повторить попытку").click());
  expect(details()?.textContent).toContain("Не удалось запустить проверку.");
  expect(document.body.textContent).not.toContain("private");

  const started = Promise.withResolvers<void>();
  checkChat.mockReturnValueOnce(started.promise);
  act(() => button("Повторить попытку").click());
  act(() => button("Повторить попытку").click());
  expect(checkChat.mock.calls).toEqual([["A"], ["A"]]);
  await act(async () => show("pending"));
  expect(indicator("Идёт проверка…").dataset.check).toBe("pending");
  expect(details()?.textContent).toContain("Идёт проверка…");
  expect(retry().disabled).toBe(true);
  expect(send().disabled).toBe(true);
  await act(async () => {
    started.resolve();
    show("ready");
  });
  expect(indicator("Проверка пройдена").dataset.check).toBe("ready");
  expect(details()?.textContent).toContain("Проверка пройдена");
  expect(draft().value).toBe("черновик A");
  expect(send().disabled).toBe(false);
  expect(sendMessage).not.toHaveBeenCalled();
  const held = Promise.withResolvers<SessionView>();
  snapshot.mockReturnValueOnce(held.promise);
  await act(async () => change(session));
  expect(retry().disabled).toBe(true);
  await act(async () => held.resolve(session));
  expect(retry().disabled).toBe(false);
  await act(async () => show("ready", true));
  expect(retry().disabled).toBe(true);
  expect(details()?.textContent).toContain("Дождитесь завершения хода");
  await act(async () => show("ready"));
  act(() => button("Закрыть").click());
  const sending = Promise.withResolvers<string>();
  sendMessage.mockReturnValueOnce(sending.promise);
  act(() => send().click());
  act(() => indicator("Проверка пройдена").click());
  expect(retry().disabled).toBe(true);
  await act(async () => sending.resolve("turn"));
  expect(retry().disabled).toBe(false);
  const late = Promise.withResolvers<void>();
  checkChat.mockReturnValueOnce(late.promise);
  act(() => retry().click());
  await act(async () => show("pending"));
  act(() => button("Закрыть").click());
  expect(indicator("Идёт проверка…").isConnected).toBe(true);
  act(() => button("B").click());
  act(() => type("черновик B"));
  await act(async () =>
    change({
      ...session,
      revision: session.revision + 1,
      chats: session.chats.filter((chat) => chat.id === "B"),
    }),
  );
  await act(async () => late.resolve());
  expect(details()).toBeNull();
  expect(indicator("Проверка не пройдена").dataset.check).toBe("failed");
  expect(send().disabled).toBe(true);
  expect(draft().value).toBe("черновик B");
  act(() => indicator("Проверка не пройдена").click());
  await act(async () => change({ ...session, revision: session.revision + 1, chats: [] }));
  expect(details()).toBeNull();
  expect(mount.querySelector("[data-check]")).toBeNull();
});

test("reads legacy and queue snapshots and keeps a retried enqueue addressed to its original chat", async () => {
  const store = createChatStore();
  const unsubscribe = store.subscribe(() => {});
  await vi.waitFor(() => expect(store.getSnapshot().ready).toBe(true));
  const queue = emptyQueue;
  change({
    ...session,
    revision: 2,
    chats: session.chats.map((chat) => (chat.id === "A" ? { ...chat, queue } : chat)),
  });
  await vi.waitFor(() =>
    expect(store.getSnapshot().session?.chats.find((chat) => chat.id === "A")?.queue).toEqual(
      queue,
    ),
  );
  const command = { kind: "enqueue", requestId: queue.requestId, text: "one" } as const;
  queueCommand.mockRejectedValueOnce(new Error("lost"));
  await expect(store.queueCommand("A", command)).rejects.toThrow("lost");
  change({
    ...session,
    revision: 3,
    chats: session.chats.map((chat) =>
      chat.id === "A" ? { ...chat, queue: { ...queue, requestId: "next" } } : chat,
    ),
  });
  await vi.waitFor(() => expect(store.getSnapshot().session?.revision).toBe(3));
  await expect(store.queueCommand("A", command)).resolves.toEqual({ messageId: "message" });
  expect(queueCommand.mock.calls).toEqual([
    ["A", command],
    ["A", command],
  ]);
  expect(sendMessage).not.toHaveBeenCalled();
  unsubscribe();
});

const waiting = { id: "w", position: 2, text: "Следующее", status: "waiting" } as const;
function showQueue(state: Partial<QueueView>, history = false) {
  const messages = history
    ? ["Начало", "Первое", "Второе", "Конец"].map((text, index) => ({
        id: String(index),
        text,
        complete: true,
        role: index === 0 || index === 3 ? ("assistant" as const) : ("user" as const),
      }))
    : [];
  change({
    ...session,
    revision: session.revision + 1,
    chats: session.chats.map((chat) =>
      chat.id !== "A"
        ? chat
        : {
            ...chat,
            model: { ...models[0]!, effort: "high" },
            agent: {
              chatId: "A",
              availability: "connected",
              partial: false,
              turns: history ? [{ id: "turn", status: "inProgress", messages }] : [],
            },
            queue: { ...emptyQueue, ...state },
          },
    ),
  });
}

test("queue preserves newer drafts on receipt, refusal and lost IPC across chats", async () => {
  showQueue({ canStop: true }, true);
  await act(async () => root.render(<Shell />));
  expect([...mount.querySelectorAll(".chat-message")].map((item) => item.textContent)).toEqual([
    "Начало",
    "Первое",
    "Второе",
    "Конец",
  ]);
  expect(draft().placeholder).toBe("Дополните задачу…");
  const receipt = Promise.withResolvers<QueueReply>();
  queueCommand.mockReturnValueOnce(receipt.promise);
  act(() => type("уточнение"));
  act(() => {
    expect(enter({ isComposing: true })).toBe(true);
    expect(enter({ shiftKey: true })).toBe(true);
    enter();
    enter();
  });
  expect(queueCommand).toHaveBeenCalledExactlyOnceWith("A", {
    kind: "enqueue",
    requestId: "slot",
    text: "уточнение",
  });
  expect(draft().readOnly).toBe(false);
  act(() => type("новое"));
  act(() => button("B").click());
  act(() => type("текст B"));
  await act(async () => receipt.resolve({ messageId: "accepted" }));
  expect(draft().value).toBe("текст B");
  act(() => button("A").click());
  expect(draft().value).toBe("новое");
  await act(async () => showQueue({ requestId: "second" }));
  const refusal = Promise.withResolvers<QueueReply>();
  queueCommand.mockReturnValueOnce(refusal.promise);
  act(() => button("Отправить").click());
  act(() => type("другой ввод"));
  await act(async () => refusal.resolve({ error: "Пакет слишком большой" }));
  expect(draft().value).toBe("другой ввод");
  expect(mount.textContent).toContain("Пакет слишком большой");
  expect(mount.querySelector(".recovered-text")?.textContent).toBe("новое");
  act(() => type(""));
  act(() => button("Вернуть в пустое поле").click());
  expect(draft().value).toBe("новое");
  await act(async () => showQueue({ requestId: "third" }));
  queueCommand.mockRejectedValueOnce(new Error("lost"));
  await act(async () => button("Отправить").click());
  await act(async () => showQueue({ requestId: "fourth" }));
  act(() => type("следующий текст"));
  await act(async () => button("Повторить запрос постановки").click());
  expect(queueCommand.mock.calls.slice(-2)).toEqual(
    Array(2).fill(["A", { kind: "enqueue", requestId: "third", text: "новое" }]),
  );
  expect(draft().value).toBe("следующий текст");
  expect(sendMessage).not.toHaveBeenCalled();
});

test("Escape respects layers and stops only the current attempt while Enter can enqueue during stop", async () => {
  const start = {
    canStop: true,
    attempt: { kind: "start", id: "attempt" },
    entries: [{ ...waiting, status: "sending" }],
  } as const;
  showQueue(start);
  await act(async () => root.render(<Shell />));
  act(() => type("черновик"));
  expect(button("A").querySelector(".chat-count")?.textContent).toBe("1");
  expect(button("A").querySelector(".chat-dot")?.getAttribute("title")).toBe("Агент работает");
  expect(mount.textContent).toContain("Отправляется");
  expect(mount.querySelector('[aria-label="Изменить сообщение"]')).toBeNull();
  const escape = () => {
    enter({ key: "Escape" });
  };
  await act(async () => button("Модель чата: Sol, high").click());
  act(escape);
  expect(mount.querySelector(".model-menu")).toBeNull();
  act(() => button("Поиск").click());
  act(escape);
  act(() => button("Закрыть").click());
  act(() => button("B").click());
  act(escape);
  act(() => button("A").click());
  act(() => {
    enter({ key: "Escape", isComposing: true });
  });
  expect(queueCommand).not.toHaveBeenCalled();
  queueCommand.mockResolvedValueOnce({ applied: true });
  await act(async () => escape());
  expect(queueCommand).toHaveBeenCalledExactlyOnceWith("A", { kind: "stop", token: "current" });
  expect(draft().value).toBe("черновик");
  await act(async () =>
    showQueue({ ...start, canStop: false, stopping: true, manual: true, token: "stopping" }),
  );
  expect(button("Остановить агента").disabled).toBe(true);
  expect(button("Продолжить").disabled).toBe(true);
  act(escape);
  await act(async () => {
    enter();
  });
  expect(queueCommand.mock.calls).toHaveLength(2);
  expect(queueCommand).toHaveBeenLastCalledWith("A", {
    kind: "enqueue",
    requestId: "slot",
    text: "черновик",
  });
  expect(draft().value).toBe("");
  await act(async () =>
    showQueue({ entries: [waiting], manual: true, canResume: true, token: "paused" }),
  );
  queueCommand.mockResolvedValueOnce({ applied: true });
  await act(async () => button("Продолжить").click());
  expect(queueCommand).toHaveBeenLastCalledWith("A", { kind: "resume", token: "paused" });
  await act(async () => showQueue({}));
  expect(mount.querySelector(".message-queue")).toBeNull();
  await act(async () =>
    showQueue({ manual: true, entries: [waiting], canResume: true, requestId: "again" }),
  );
  act(() => type("новый ход"));
  await act(async () => {
    enter();
  });
  expect(queueCommand).toHaveBeenLastCalledWith("A", {
    kind: "enqueue",
    requestId: "again",
    text: "новый ход",
  });
});

test("queue edit survives refusal and tab changes alongside unknown delivery and changed targets", async () => {
  const paused = {
    entries: [{ ...waiting, id: "u", position: 1, status: "unknown" }, waiting],
    failed: true,
    canStop: true,
  } as const;
  showQueue({ entries: [waiting] });
  await act(async () => root.render(<Shell />));
  act(() => mount.querySelector<HTMLButtonElement>(".message-queue header button")!.click());
  expect(mount.querySelector(".queue-list")).toBeNull();
  await act(async () => showQueue({ ...paused, changedTargets: true }));
  expect(button("A").querySelector(".chat-count")?.textContent).toBe("Ⅱ 2");
  expect(mount.textContent).toContain("Выбор серверов изменился");
  expect(mount.textContent).toContain("Доставка не подтверждена");
  expect(button("Продолжить").disabled).toBe(true);
  queueCommand.mockResolvedValue({ applied: true });
  await act(async () => button("Изменить сообщение").click());
  expect(queueCommand).toHaveBeenLastCalledWith("A", { kind: "edit", id: "w", token: "current" });
  await act(async () => showQueue({ ...paused, editing: "w", token: "edit" }));
  const editor = () => mount.querySelector<HTMLTextAreaElement>(".queue-item textarea")!;
  act(() => type("правка", editor()));
  act(() => button("B").click());
  act(() => button("A").click());
  expect(editor().value).toBe("правка");
  const key = (options: KeyboardEventInit = {}) =>
    editor().dispatchEvent(
      new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Enter", ...options }),
    );
  queueCommand.mockResolvedValueOnce({ error: "Превышен лимит" });
  await act(async () => {
    expect(key({ shiftKey: true })).toBe(true);
    expect(key({ isComposing: true })).toBe(true);
    expect(key()).toBe(false);
  });
  expect(queueCommand).toHaveBeenLastCalledWith("A", {
    kind: "save",
    id: "w",
    text: "правка",
    token: "edit",
  });
  expect(editor().value).toBe("правка");
  expect(mount.textContent).toContain("Превышен лимит");
  await act(async () => {
    key({ key: "Escape" });
  });
  expect(queueCommand).toHaveBeenLastCalledWith("A", { kind: "cancel", id: "w", token: "edit" });
  await act(async () => showQueue({ ...paused, token: "after" }));
  await act(async () => button("Отправить повторно").click());
  expect(queueCommand).toHaveBeenLastCalledWith("A", { kind: "retry", id: "u", token: "after" });
  await act(async () => button("Удалить").click());
  expect(queueCommand).toHaveBeenLastCalledWith("A", { kind: "remove", id: "u", token: "after" });
  queueCommand.mockResolvedValue({ messageId: "message" });
});

test("streaming in another chat keeps Escape and consecutive enqueues addressed to A", async () => {
  showQueue({ canStop: true }, true);
  await act(async () => root.render(<Shell />));
  act(() => type("сохранить"));
  const held = Array.from({ length: 5 }, () => Promise.withResolvers<SessionView>());
  for (const read of held) snapshot.mockReturnValueOnce(read.promise);
  const delta = async (index: number, queue?: Partial<QueueView>) => {
    const previous = session;
    await act(async () => {
      change({
        ...session,
        revision: session.revision + 1,
        chats: session.chats.map((chat) =>
          chat.id === "B"
            ? {
                ...chat,
                agent: {
                  chatId: "B",
                  availability: "connected",
                  partial: false,
                  turns: [
                    {
                      id: "other",
                      status: "inProgress",
                      messages: [
                        {
                          id: "answer",
                          role: "assistant",
                          text: "x".repeat(index + 1),
                          complete: false,
                        },
                      ],
                    },
                  ],
                },
              }
            : queue
              ? { ...chat, queue: { ...emptyQueue, ...queue } }
              : chat,
        ),
      });
      held[index - 1]?.resolve(previous);
    });
  };
  await delta(0);
  await delta(1);
  await delta(2);
  queueCommand.mockResolvedValueOnce({ applied: true });
  await act(async () => {
    enter({ key: "Escape" });
    enter({ key: "Escape", repeat: true });
  });
  expect(queueCommand).toHaveBeenCalledExactlyOnceWith("A", { kind: "stop", token: "current" });
  expect(draft().value).toBe("сохранить");
  await act(async () => {
    enter();
    enter();
  });
  expect(queueCommand).toHaveBeenLastCalledWith("A", {
    kind: "enqueue",
    requestId: "slot",
    text: "сохранить",
  });
  act(() => type("следующее"));
  await delta(3, { token: "stopping", stopping: true, manual: true, requestId: "next" });
  await delta(4);
  expect(draft().value).toBe("следующее");
  expect(button("Отправить").disabled).toBe(false);
  await act(async () => button("Отправить").click());
  expect(queueCommand).toHaveBeenCalledTimes(3);
  expect(queueCommand).toHaveBeenLastCalledWith("A", {
    kind: "enqueue",
    requestId: "next",
    text: "следующее",
  });
  await act(async () => held[4]!.resolve(session));
  expect(draft().value).toBe("");
});
