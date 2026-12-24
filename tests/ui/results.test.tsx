import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";
import type { PageQuery } from "../../src/contracts/results";
import { QueryCard } from "../../src/renderer/features/sql/QueryCard";
import { gate } from "../fixtures/gate";
import { columns, rows } from "../fixtures/orders-locks";

test("hidden selections survive filtering", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const slowSearch = gate();
  const readResultPage = vi.fn(async (_chat: string, _id: string, query: PageQuery) => {
    if (query.search === "stock-sync") await slowSearch.wait();
    const found = rows
      .map((cells, id) => ({ id, cells }))
      .filter(({ cells }) => cells.some((cell) => cell.includes(query.search)));
    return {
      kind: "page",
      columns: columns.map((heading, id) => ({ id, heading })),
      rows: found.slice(query.offset, query.offset + 2),
      matches: found.length,
      truncated: false,
    };
  });
  const previewCells = vi.fn((_id: string, pick: { rowIds: number[]; columnIds: number[] }) =>
    Promise.resolve({
      kind: "preview",
      id: `preview-${previewCells.mock.calls.length}`,
      columnIds: pick.columnIds,
      rows: pick.rowIds.map((row) => pick.columnIds.map((column) => rows[row]![column]!)),
      truncated: false,
    }),
  );
  const discardPreview = vi.fn(() => Promise.resolve());
  const shareCells = vi.fn(() => Promise.resolve());
  vi.stubGlobal("ide", { readResultPage, previewCells, discardPreview, shareCells });
  const mount = document.body.appendChild(document.createElement("div"));
  const root = createRoot(mount);
  const button = (label: string) =>
    [...document.querySelectorAll("button")].find((element) => element.textContent === label)!;
  const click = (label: string) => act(async () => button(label).click());
  const input = (label: string) =>
    document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
  const write = (element: HTMLInputElement | HTMLTextAreaElement, value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), "value")?.set?.call(
        element,
        value,
      );
      element.dispatchEvent(new Event("input", { bubbles: true }));
    });
  try {
    await act(async () =>
      root.render(
        <QueryCard
          chatId="A"
          item={{
            kind: "sql-result",
            id: "card",
            key: "key",
            serverId: "stage",
            connectionId: "db",
            destination: { engine: "postgres", database: "shop", service: "postgres", port: 5432 },
            sql: "SELECT 42",
            delivery: "private",
            locks: true,
            resultId: "result",
            status: "ok",
            reason: "",
            issue: null,
          }}
        />,
      ),
    );
    const pidCells = () =>
      [...document.querySelectorAll("tbody tr td:nth-child(2)")].map(
        ({ textContent }) => textContent,
      );
    expect(pidCells()).toEqual(["4271", "4276"]);
    await act(async () => input("Строка 1").click());
    expect(input("Все видимые строки").indeterminate).toBe(true);
    await write(input("Поиск по таблице"), "billing-worker");
    expect(pidCells()).toEqual(["4302"]);
    await act(async () => {
      input("Строка 3").click();
      input("Столбец 2 application_name").click();
      input("Столбец 3 wait_time").click();
    });
    await write(input("Поиск по таблице"), "stock-sync");
    await slowSearch.entered;
    await write(input("Поиск по таблице"), "orders-api");
    await act(async () => slowSearch.release());
    expect(pidCells()).toEqual(["4271", "4276"]);
    expect(document.querySelector("[aria-live]")?.textContent).toContain("2, скрыто 1");
    await click("Предпросмотр");
    expect(previewCells).toHaveBeenLastCalledWith("result", { rowIds: [0, 2], columnIds: [0, 3] });
    expect(
      [...document.querySelectorAll("dialog tbody td")].map(({ textContent }) => textContent),
    ).toEqual(["4271", "3910", "4302", "4271"]);
    await write(document.querySelector("dialog textarea")!, "выборка");
    await click("Изменить выбор");
    expect(discardPreview).toHaveBeenCalledWith("preview-1");
    expect(input("Поиск по таблице").value).toBe("orders-api");
    await click("Предпросмотр");
    expect(document.querySelector<HTMLTextAreaElement>("dialog textarea")?.value).toBe("выборка");
    await act(async () => {
      const send = button("Отправить в чат");
      send.click();
      send.click();
    });
    expect(shareCells.mock.calls).toEqual([["preview-2", "выборка"]]);
  } finally {
    await act(async () => root.unmount());
    mount.remove();
    vi.unstubAllGlobals();
  }
});
