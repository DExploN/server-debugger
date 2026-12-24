import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { Shell } from "../../src/renderer/workbench/Shell";
import { emptySession } from "../fixtures/ui";

test("draft survives navigation without executing", async () => {
  const root = createRoot(document.body.appendChild(document.createElement("div")));
  const draft = {
    id: "draft-1",
    revision: "00000000-0000-0000-0000-000000000000",
    base: null,
    name: "Лог",
    purpose: "Проверка 502",
    parameters: {},
    output: "text",
    source: null,
    sourceWithheld: false,
    turns: [],
  };
  const editPlugin = vi.fn(async () => draft);
  const readDraft = vi.fn(async () => draft);
  const sendMessage = vi.fn();
  const startDevelopment = vi.fn();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("ide", {
    snapshot: async () => emptySession,
    onChange: () => () => {},
    editPlugin,
    readDraft,
    listPlugins: async () => [
      {
        id: draft.id,
        name: draft.name,
        purpose: draft.purpose,
        version: null,
        revision: null,
        status: "missing",
        draft: true,
      },
    ],
    sendMessage,
    startDevelopment,
  });
  async function click(name: string) {
    const button = [...document.querySelectorAll("button")].find(
      (item) => item.textContent === name,
    );
    expect(button).toBeDefined();
    await act(async () => button?.click());
  }
  try {
    await act(async () => root.render(<Shell />));
    await click("Плагины");
    await click("Новый плагин");
    expect(document.body.textContent).toContain("Черновик утилиты");
    await click("Каталог");
    await click("Продолжить");
    expect(document.querySelector<HTMLInputElement>('[name="purpose"]')?.value).toBe(
      "Проверка 502",
    );
    expect(sendMessage).not.toHaveBeenCalled();
    expect(startDevelopment).not.toHaveBeenCalled();
    expect(editPlugin).toHaveBeenCalledTimes(1);
    expect(readDraft).toHaveBeenCalledWith(draft.id);
  } finally {
    act(() => root.unmount());
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  }
});
