import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { SessionView } from "../../src/contracts/session";
import { Shell } from "../../src/renderer/workbench/Shell";

const servers = [
  { id: "test-prod", label: "Prod" },
  { id: "test-stage", label: "Stage" },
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
    chats: ["A", "B"].map((id) => ({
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
    (item) => (item.getAttribute("aria-label") ?? item.textContent?.trim()) === text,
  );
  if (!found) throw new Error(`Button not found: ${text}`);
  return found;
}

function draft() {
  const field = mount.querySelector("textarea");
  if (!field) throw new Error("Missing draft");
  return field;
}

function type(text: string) {
  const field = draft();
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
  expect(session.chats[0]?.model).toMatchObject({ id: "astra", effort: "max" });
  expect(button("Отправить").disabled).toBe(false);

  await act(async () => effort(0));
  await act(async () => selectModel("sol"));
  expect(session.chats[0]?.model).toMatchObject({ id: "sol", effort: "high" });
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
  expect(session.chats[0]?.model?.effort).toBe("high");
  await act(async () => button("Выбрать low").click());
  expect(session.chats[0]?.model?.effort).toBe("low");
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
  expect(mount.querySelector(".chat-waiting")).not.toBeNull();
  await act(async () => show(3, "unavailable"));
  expect(mount.querySelector(".chat-waiting")).toBeNull();
  expect(mount.textContent).toContain("Диагностика недоступна.");
});
