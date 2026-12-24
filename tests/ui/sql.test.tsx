import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import type { SessionView } from "../../src/contracts/session";
import { Prompt } from "../../src/renderer/features/approval/Prompt";
import { Chat } from "../../src/renderer/features/chat/Chat";
import { ChatStoreContext, createChatStore } from "../../src/renderer/features/chat/store";

test("edited query and receiver are inseparable", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const replyPrompt = vi.fn(async () => {});
  vi.stubGlobal("ide", { replyPrompt });
  const mount = document.body.appendChild(document.createElement("div"));
  const root = createRoot(mount);
  const render = (id: string, sql: string, delivery: "private" | "save") =>
    act(() =>
      root.render(
        <Prompt
          key={id}
          prompt={{
            kind: "sql",
            id,
            key: "query-a",
            serverId: "stage",
            connectionId: "db:1",
            destination: {
              engine: "postgres",
              database: "shop-db",
              service: "postgres",
              port: 5432,
            },
            sql,
            delivery,
            note: "",
            locks: false,
            develop: true,
            retarget: false,
            editing: false,
          }}
        />,
      ),
    );
  const button = (label: string) => {
    const element = [...document.querySelectorAll("button")].find(
      (item) => item.textContent === label,
    );
    if (!element) throw new Error(`Missing button ${label}`);
    return element;
  };
  const click = (label: string) => act(() => button(label).click());
  try {
    render("revision-1", "SELECT 42", "private");
    click("Проверить запрос");
    expect(document.querySelector<HTMLInputElement>('[value="private"]')?.checked).toBe(true);
    const editor = document.querySelector<HTMLTextAreaElement>("textarea")!;
    const setSql = (value: string) =>
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
          editor,
          value,
        );
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      });
    setSql(" ");
    expect(button("Обновить предложение").disabled).toBe(true);
    setSql("SELECT 43");
    act(() => document.querySelector<HTMLInputElement>('[value="save"]')?.click());
    click("Обновить предложение");
    expect(replyPrompt).toHaveBeenNthCalledWith(2, "revision-1", {
      kind: "editSql",
      connectionId: "db:1",
      sql: "SELECT 43",
      delivery: "save",
      note: "",
    });
    render("revision-2", "SELECT 43", "save");
    click("Проверить запрос");
    act(() => {
      button("Выполнить").click();
      button("Выполнить").click();
    });
    expect(replyPrompt.mock.calls).toEqual([
      ["revision-1", { kind: "beginSqlEdit" }],
      [
        "revision-1",
        { kind: "editSql", connectionId: "db:1", sql: "SELECT 43", delivery: "save", note: "" },
      ],
      ["revision-2", { kind: "allow" }],
    ]);
  } finally {
    act(() => root.unmount());
    mount.remove();
    vi.unstubAllGlobals();
  }
});

test("a manual SQL proposal requires a connection and nonempty text", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const submitSql = vi.fn(() => Promise.resolve());
  const snapshot: SessionView = {
    sessionId: "local",
    revision: 1,
    chats: [
      {
        id: "A",
        title: "A",
        containerRequests: [],
        serverIds: ["stage"],
        databases: [{ id: "db:1", serverId: "stage", engine: "postgres", database: "shop-db" }],
      },
    ],
  };
  vi.stubGlobal("ide", {
    snapshot: () => Promise.resolve(snapshot),
    onChange: () => () => {},
    submitSql,
  });
  const mount = document.body.appendChild(document.createElement("div"));
  const root = createRoot(mount);
  try {
    await act(async () =>
      root.render(
        <ChatStoreContext.Provider value={createChatStore()}>
          <Chat chatId="A" />
        </ChatStoreContext.Provider>,
      ),
    );
    act(() =>
      [...mount.querySelectorAll("button")]
        .find((button) => button.textContent === "SQL-запрос")
        ?.click(),
    );
    const submit = mount.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submit.disabled).toBe(true);
    const connection = mount.querySelector("select")!;
    act(() => {
      connection.value = "db:1";
      connection.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(submit.disabled).toBe(true);
    const editor = mount.querySelector("textarea")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(
        editor,
        "SELECT 42",
      );
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    expect(submitSql).toHaveBeenCalledExactlyOnceWith("A", {
      connectionId: "db:1",
      sql: "SELECT 42",
    });
  } finally {
    act(() => root.unmount());
    mount.remove();
    vi.unstubAllGlobals();
  }
});
