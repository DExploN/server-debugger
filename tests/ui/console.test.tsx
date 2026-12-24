import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import { Console } from "../../src/renderer/features/console/public";
import { archiveEntries } from "../fixtures/archive";

test("console filters the display and replays text without applying operations", async () => {
  const mount = document.createElement("div");
  document.body.append(mount);
  const root = createRoot(mount);
  const rows = archiveEntries("archive");
  const exportLog = vi.fn(() =>
    Promise.resolve("server-debugger-archive-chat-A-server-prod.jsonl"),
  );
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ide", {
    auditEntries: () => Promise.resolve(archiveEntries("live")),
    onChange: () => () => {},
    loadArchive: () =>
      Promise.resolve({
        id: "selected",
        session: "archive",
        entries: rows,
        approximateOrder: false,
      }),
    exportLog,
  });
  const button = (name: string) =>
    [...document.querySelectorAll("button")].find((node) => node.textContent === name)!;
  const log = () => document.querySelector(".console-log")!;
  try {
    await act(async () => root.render(<Console chatId="A" onClose={() => {}} />));
    expect(log().textContent).toContain("LIVE_ONLY");
    await act(async () => button("Загрузить JSONL").click());
    expect(log().querySelectorAll("article")).toHaveLength(1);
    expect(log().textContent).toContain("<script>alert(1)</script>");
    expect(log().querySelector("script")).toBeNull();
    expect(button("Назад").disabled).toBe(true);
    await act(async () => button("Далее").click());
    expect(log().textContent).toContain("/destination");
    await act(async () => button("Назад").click());
    expect(log().textContent).not.toContain("/destination");
    await act(async () => button("Скачать JSONL").click());
    expect(exportLog).toHaveBeenCalledExactlyOnceWith({ kind: "archive", id: "selected" }, {});
    await act(async () => button("К сессии").click());
    expect(log().textContent).toContain("LIVE_ONLY");
  } finally {
    act(() => root.unmount());
    mount.remove();
    vi.unstubAllGlobals();
  }
});
