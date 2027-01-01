import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Dialog } from "../../src/renderer/ui/Dialog";
import { Shell } from "../../src/renderer/workbench/Shell";
import type { SessionView } from "../../src/contracts/session";
import { emptySession } from "../fixtures/ui";

let session: SessionView;
let mount: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  session = emptySession;
  vi.stubGlobal("ide", {
    snapshot: async () => session,
    onChange: () => () => {},
    terminalServers: async () => ({ serverIds: [], nextAfter: 0, latest: 0 }),
    onTerminalChange(_chat: unknown, callback: (closed: boolean) => void) {
      queueMicrotask(() => callback(false));
      return () => {};
    },
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  mount = document.createElement("div");
  document.body.append(mount);
  root = createRoot(mount);
});

afterEach(() => {
  act(() => root.unmount());
  mount.remove();
  vi.unstubAllGlobals();
});

function button(name: string) {
  const found = Array.from(document.querySelectorAll("button")).find(
    (candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent) === name,
  );
  if (!found) throw new Error(`Button not found: ${name}`);
  return found;
}

test("keyboard shell and modal focus", async () => {
  await act(async () => root.render(<Shell />));
  expect(button("Новый чат").disabled).toBe(false);
  expect(button("Отправить").disabled).toBe(true);
  expect(document.querySelector('button[aria-label="@result"]')).toBeNull();
  expect(button("Список чатов").getAttribute("aria-controls")).toBe("sidebar");
  const search = button("Поиск");
  search.focus();
  act(() => search.click());
  const dialog = document.querySelector("dialog");
  expect(dialog?.open).toBe(true);
  expect(dialog?.querySelector("h2")?.textContent).toBe("Поиск по чатам");
  expect(dialog?.textContent).toContain("Нет совпадений");

  act(() => button("Закрыть").click());
  await Promise.resolve();
  expect(document.querySelector("dialog")).toBeNull();
  expect(document.activeElement).toBe(search);

  act(() => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true }));
  });
  expect(document.querySelector("dialog")?.open).toBe(true);
});

test("closing a dialog can restore focus when its opener was removed", async () => {
  const view = (opener: boolean, modal: boolean) => (
    <>
      {opener && <button>Открыть</button>}
      <button id="fallback">Вернуться</button>
      {modal && (
        <Dialog title="Тест" onClose={() => {}} fallbackFocus={() => button("Вернуться")}>
          <input aria-label="Текст" />
        </Dialog>
      )}
    </>
  );
  act(() => root.render(view(true, false)));
  button("Открыть").focus();
  act(() => root.render(view(true, true)));
  act(() => root.render(view(false, true)));
  act(() => root.render(view(false, false)));
  await Promise.resolve();
  expect(document.activeElement).toBe(button("Вернуться"));
});

test("chat selection uses identity when titles are identical", async () => {
  const title = "<strong>Расследование</strong>";
  const chats = ["a", "b"].map((id) => ({ id, title, serverIds: [], containerRequests: [] }));
  session = { ...emptySession, chats };
  await act(async () => root.render(<Shell />));
  const rows = document.querySelectorAll<HTMLButtonElement>("#chats .sidebar-item");
  expect(rows).toHaveLength(2);
  expect(rows[0]?.getAttribute("aria-current")).toBe("true");
  await act(async () => rows[1]?.click());
  expect(rows[0]?.hasAttribute("aria-current")).toBe(false);
  expect(rows[1]?.getAttribute("aria-current")).toBe("true");
  expect(document.querySelector("h1")?.textContent).toBe(title);
  expect(document.querySelector("h1 strong")).toBeNull();
});
