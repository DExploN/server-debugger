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
  { id: "sol", displayName: "Sol", isDefault: false },
  { id: "astra", displayName: "Astra", isDefault: false },
];
const listModels = vi.fn(async () => models);
const setModel = vi.fn(async () => {});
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
  session = { ...session, chats: session.chats.map((chat) => ({ ...chat, model: models[0]! })) };
  await act(async () => root.render(<Shell />));
  async function rejectModel() {
    setModel.mockRejectedValueOnce(new Error("refused"));
    await act(async () => button("Модель чата: Sol").click());
    await act(async () => button("Astra").click());
    expect(mount.querySelector('[role="alert"]')?.textContent).toBe("Не удалось изменить модель.");
  }
  await rejectModel();
  await act(async () => button("Модель чата: Sol").click());
  await act(async () => button("Sol").click());
  expect(mount.querySelector('[role="alert"]')).toBeNull();
  await rejectModel();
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

test("retries an empty model catalog and requires an explicit choice without a default", async () => {
  const reply = Promise.withResolvers<string>();
  openChat.mockReturnValueOnce(reply.promise);
  listModels.mockResolvedValueOnce([]);
  await act(async () => root.render(<Shell />));
  act(() => type("Черновик A"));
  await act(async () => button("Новый чат").click());
  expect(document.querySelector("dialog")?.textContent).toContain("Список моделей пуст.");
  expect(button("Создать чат").disabled).toBe(true);
  await act(async () => button("Повторить загрузку").click());
  expect(button("Создать чат").disabled).toBe(true);
  act(() => document.querySelector<HTMLInputElement>('dialog input[type="radio"]')?.click());
  act(() => button("Создать чат").click());
  expect(openChat).toHaveBeenCalledExactlyOnceWith("Новый чат", "sol");
  act(() => button("B").click());
  act(() => type("Черновик B"));
  await act(async () => {
    change({
      ...session,
      revision: 2,
      chats: [
        ...session.chats,
        { id: "C", title: "Новый чат", serverIds: [], containerRequests: [] },
      ],
    });
    reply.resolve("C");
  });
  expect(mount.querySelector("h1")?.textContent).toBe("B");
  expect(draft().value).toBe("Черновик B");
  act(() => button("A").click());
  expect(draft().value).toBe("Черновик A");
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
