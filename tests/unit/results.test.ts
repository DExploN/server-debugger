import { Buffer } from "node:buffer";
import { expect, test } from "vitest";
import { createResults } from "../../src/application/results";
import { createSession } from "../../src/application/session";
import type { Table } from "../../src/contracts/results";
import { classify } from "../../src/domain/disclosure";
import { leakSites } from "../fixtures/leaks";

type Sources = Table["rows"][number]["cells"][number]["sources"];

test("a byte-limited preview cannot disclose only secret placeholders", ({ onTestFinished }) => {
  const session = createSession([]);
  onTestFinished(() => session.close());
  const scope = session.scope(session.openChat("A"));
  const results = createResults(session);
  const columnIds = [0, 1, 2, 3, 4, 5];
  const id = results.save(
    scope,
    {
      columns: columnIds.map((id) => ({ id, heading: "column" })),
      rows: [
        { id: 0, cells: columnIds.map(() => ({ value: "secret", sources: ["secret"] })) },
        { id: 1, cells: columnIds.map(() => ({ value: "x".repeat(4096), sources: ["private"] })) },
      ],
    },
    "private",
  );
  expect(results.preview(scope, id, { rowIds: [0, 1], columnIds }, {})).toEqual({
    kind: "denied",
    code: "DENIED",
  });
});

test("an operator page is denied if the result expires during the read", ({ onTestFinished }) => {
  const session = createSession([]);
  onTestFinished(() => session.close());
  const scope = session.scope(session.openChat("A"));
  let tick = 0;
  const results = createResults(session, { now: () => tick++, ttlMs: 2 });
  const id = results.save(scope, table([["match"]], [["private"]]), "private");
  expect(results.read(scope, id, { kind: "operator", search: "match", limit: 1 })).toEqual({
    kind: "denied",
    code: "DENIED",
  });
});

test("window previews are bounded and can only be consumed by their document", ({
  onTestFinished,
}) => {
  const session = createSession([]);
  onTestFinished(() => session.close());
  const scope = session.scope(session.openChat("A"));
  const results = createResults(session);
  const value = "x".repeat(4096);
  const id = results.save(
    scope,
    table(
      Array.from({ length: 6 }, () => [value]),
      [["private"]],
    ),
    "private",
  );
  const document = {};
  const preview = results.preview(
    scope,
    id,
    { rowIds: [0, 1, 2, 3, 4, 5], columnIds: [0] },
    document,
  );
  if (preview.kind !== "preview") throw new Error("Expected a bounded preview");
  expect(preview.rows).toEqual(Array.from({ length: 5 }, () => [value]));
  expect(preview.truncated).toBe(true);
  expect(results.release(scope, preview.id, "", {})).toEqual({ kind: "denied", code: "DENIED" });
  expect(results.release(scope, preview.id, " note ", document)).toMatchObject({
    rows: preview.rows,
    truncated: true,
    comment: "note",
  });
  expect(results.release(scope, preview.id, "", document)).toEqual({
    kind: "denied",
    code: "DENIED",
  });
});

function table(values: string[][], sources: Sources[]): Table {
  return {
    columns: sources.map((_, id) => ({ id, heading: "Value" })),
    rows: values.map((row, id) => ({
      id,
      cells: row.map((value, columnId) => {
        const source = sources[columnId];
        if (!source) throw new Error("Missing source classification in fixture");
        return { value, sources: source };
      }),
    })),
  };
}

test("same headings and hidden selection", ({ onTestFinished }) => {
  const session = createSession([]);
  onTestFinished(() => session.close());
  const scope = session.scope(session.openChat("A"));
  const results = createResults(session);
  const id = results.save(
    scope,
    table(
      [
        ["same", "same"],
        ["left", "right"],
      ],
      [["private"], ["private"]],
    ),
    "private",
  );
  const before = results.read(scope, id, { kind: "operator" });
  if (before.kind !== "page") throw new Error("Expected operator page");
  expect(before.columns).toEqual([
    { id: 0, heading: "Value" },
    { id: 1, heading: "Value" },
  ]);
  const pick = { columnIds: [1], rowIds: before.rows.map(({ id }) => id) };
  expect(pick.rowIds).toEqual([0, 1]);
  expect(before.rows.map(({ cells }) => cells)).toEqual([
    ["same", "same"],
    ["left", "right"],
  ]);

  const filtered = results.read(scope, id, { kind: "operator", search: "same" });
  if (filtered.kind !== "page") throw new Error("Expected filtered operator page");
  expect(filtered.rows.map(({ id }) => id)).toEqual([0]);

  const preview = results.preview(scope, id, pick);
  if (preview.kind !== "preview") throw new Error("Expected preview");
  const pluginView = results.read(scope, id, { kind: "plugin" });
  const privateReply = results.read(scope, id, { kind: "agent" });
  const sent = results.release(scope, preview.id, "Selected values");
  expect(leakSites({ preview, pluginView, privateReply, sent }, ["left"])).toEqual([]);
  expect(leakSites({ pluginView, privateReply }, ["same", "right"])).toEqual([]);
  expect([pluginView.kind, privateReply.kind, sent.kind]).toEqual([
    "reference",
    "status",
    "disclosure",
  ]);
  if (sent.kind !== "disclosure") throw new Error("Expected released selection");
  expect(preview.rows).toEqual([["same"], ["right"]]);
  expect(sent.rows).toEqual(preview.rows);
  expect(sent.columnIds).toEqual([1]);
});

test("result replies and references preserve disclosure boundaries", async ({ onTestFinished }) => {
  const session = createSession([]);
  onTestFinished(() => session.close());
  const chatA = session.openChat("A");
  const scope = session.scope(chatA);
  const scopeB = session.scope(session.openChat("B"));
  let now = 0;
  const results = createResults(session, { now: () => now, ttlMs: 100 });
  const values = [
    ["A1", "B1", "SECRET", "DERIVED"],
    ["A2", "B2", "SECRET", "DERIVED"],
    ["A3", "B3", "SECRET", "DERIVED"],
  ];
  const privateData = table(values, [["private"], ["private"], ["secret"], ["public", "secret"]]);
  const privateId = results.save(scope, privateData, "private");
  const savedId = results.save(scope, privateData, "save");
  const agentId = results.save(
    scope,
    table(values, [["public"], ["public"], ["secret"], ["public", "secret"]]),
    "agent",
  );
  const pluginView = results.read(scope, privateId, { kind: "plugin" });
  const privateReply = results.read(scope, privateId, { kind: "agent" });
  const savedReply = results.read(scope, savedId, { kind: "agent" });
  const directAgent = results.read(scope, agentId, { kind: "agent" });
  const allMarkers = [...new Set(values.flat())];
  expect(leakSites({ pluginView, privateReply, savedReply }, allMarkers)).toEqual([]);
  expect(leakSites({ directAgent }, ["SECRET", "DERIVED"])).toEqual([]);
  expect([pluginView.kind, privateReply.kind, savedReply.kind, directAgent.kind]).toEqual([
    "reference",
    "status",
    "reference",
    "data",
  ]);
  expect(pluginView.kind === "reference" && pluginView.resultId === privateId).toBe(true);
  expect(savedReply.kind === "reference" && savedReply.resultId === savedId).toBe(true);
  expect(leakSites({ directAgent }, ["A1"])).toEqual(["directAgent"]);

  const pick = { columnIds: [1], rowIds: [0, 1] };
  const previewA = results.preview(scope, privateId, pick);
  if (previewA.kind !== "preview") throw new Error("Expected preview");
  const foreign = results.read(scopeB, savedId, { kind: "operator" });
  const foreignRelease = results.release(scopeB, previewA.id, "");
  const sent = results.release(scope, previewA.id, "");
  const reused = results.release(scope, previewA.id, "");
  const agentOriginalAfterRelease = results.read(scope, privateId, { kind: "agent-original" });
  const excluded = ["A1", "A2", "A3", "B3", "SECRET", "DERIVED"];
  expect(leakSites({ previewA, sent }, excluded)).toEqual([]);
  if (sent.kind !== "disclosure") throw new Error("Expected released selection");
  expect(previewA.rows).toEqual([["B1"], ["B2"]]);
  expect(sent.rows).toEqual(previewA.rows);
  expect(sent.columnIds).toEqual([1]);

  const expiring = results.preview(scope, privateId, pick);
  if (expiring.kind !== "preview") throw new Error("Expected preview before expiry");
  now = 100;
  const expired = results.release(scope, expiring.id, "");
  const expiringRead = results.read(scope, savedId, { kind: "operator" });
  const liveId = results.save(scope, privateData, "save");
  const otherId = results.save(scopeB, table([["B live"]], [["public"]]), "save");
  const live = results.read(scope, liveId, { kind: "operator" });
  expect(live.kind).toBe("page");
  const pending = results.preview(scope, liveId, pick);
  if (pending.kind !== "preview") throw new Error("Expected preview before chat closure");
  await session.closeChat(chatA);
  const reopened = session.scope(session.openChat("A"));
  const closed = results.read(scope, liveId, { kind: "operator" });
  const denied = {
    agentOriginalAfterRelease,
    foreign,
    foreignRelease,
    expired,
    reused,
    expiringRead,
    closed,
    closedPreview: results.release(scope, pending.id, ""),
    reopenedRead: results.read(reopened, liveId, { kind: "operator" }),
    reopenedPreview: results.release(reopened, pending.id, ""),
  };
  expect(leakSites(denied, allMarkers)).toEqual([]);
  for (const [channel, reply] of Object.entries(denied)) {
    expect(reply, channel).toEqual({ kind: "denied", code: "DENIED" });
  }
  expect(results.read(scopeB, otherId, { kind: "operator" }).kind).toBe("page");
});

test.for([
  {
    name: "two rows at the limit",
    options: { maxRows: 2, maxValueBytes: 64 },
    values: [["one"], ["two"]],
    issued: [["one"], ["two"]],
    excluded: [],
    retained: null,
  },
  {
    name: "three rows over the limit",
    options: { maxRows: 2, maxValueBytes: 64 },
    values: [["one"], ["two"], ["ROW_TAIL"]],
    issued: [["one"], ["two"]],
    excluded: ["ROW_TAIL"],
    retained: { search: "ROW_TAIL", row: { id: 2, cells: ["ROW_TAIL"] } },
  },
  {
    name: "four UTF-8 bytes at the limit",
    options: { maxRows: 10, maxValueBytes: 4 },
    values: [["😀"]],
    issued: [["😀"]],
    excluded: [],
    retained: null,
  },
  {
    name: "five UTF-8 bytes over the limit",
    options: { maxRows: 10, maxValueBytes: 4 },
    values: [["😀x"]],
    issued: [["😀"]],
    excluded: ["😀x"],
    retained: { search: "😀x", row: { id: 0, cells: ["😀"] } },
  },
])(
  "bounds operator and agent output for $name",
  ({ options, values, issued, excluded, retained }, { onTestFinished }) => {
    const session = createSession([]);
    onTestFinished(() => session.close());
    const scope = session.scope(session.openChat("A"));
    const results = createResults(session, options);
    const id = results.save(scope, table(values, [["public"]]), "agent");

    const page = results.read(scope, id, { kind: "operator" });
    const data = results.read(scope, id, { kind: "agent" });
    const preview = results.preview(scope, id, {
      columnIds: [0],
      rowIds: values.map((_, id) => id),
    });
    if (preview.kind !== "preview") throw new Error("Expected bounded preview");
    const sent = results.release(scope, preview.id, "");

    expect(leakSites({ page, data, preview, sent }, excluded)).toEqual([]);
    const truncated = excluded.length > 0;
    expect(page).toMatchObject({
      kind: "page",
      rows: issued.map((cells, id) => ({ id, cells })),
      truncated,
    });
    const projection = { rows: issued, columnIds: [0], truncated };
    expect(data).toMatchObject({ kind: "data", ...projection });
    expect(preview).toMatchObject(projection);
    expect(sent).toMatchObject({ kind: "disclosure", ...projection });

    if (retained) {
      const found = results.read(scope, id, { kind: "operator", search: retained.search });
      expect(found).toMatchObject({ kind: "page", rows: [retained.row] });
    }
  },
);

test("classification preserves the most restrictive source", () => {
  expect(classify([])).toBe("private");
  expect(classify(["public", "public"])).toBe("public");
  expect(classify(["private", "public"])).toBe("private");
  expect(classify(["public", "private"])).toBe("private");
  expect(classify(["public", "secret", "private"])).toBe("secret");
});

test("release uses the ordered preview snapshot despite later changes", ({ onTestFinished }) => {
  const session = createSession([]);
  onTestFinished(() => session.close());
  const scope = session.scope(session.openChat("A"));
  const results = createResults(session);
  const original = table(
    [
      ["A1", "B1"],
      ["A2", "B2"],
    ],
    [["private"], ["private"]],
  );
  const id = results.save(scope, original, "private");
  const pick = { columnIds: [1, 0], rowIds: [1, 0] };
  const preview = results.preview(scope, id, pick);
  if (preview.kind !== "preview") throw new Error("Expected ordered preview");
  const approved = {
    columnIds: [1, 0],
    rows: [
      ["B2", "A2"],
      ["B1", "A1"],
    ],
  };
  expect(preview).toMatchObject(approved);

  const cell = original.rows[1]?.cells[1];
  const shownRow = preview.rows[0];
  if (!cell || !shownRow) throw new Error("Expected first approved cell");
  Reflect.set(cell, "value", "CHANGED_SOURCE");
  Reflect.set(shownRow, 0, "CHANGED_PREVIEW");
  Reflect.set(preview.columnIds, 0, 0);
  pick.columnIds.reverse();
  pick.rowIds.reverse();

  const replacement = results.preview(scope, id, pick);
  if (replacement.kind !== "preview") throw new Error("Expected replacement preview");
  expect(replacement).toMatchObject({
    columnIds: [0, 1],
    rows: [
      ["A1", "B1"],
      ["A2", "B2"],
    ],
  });
  const forged = results.release(scope, `${preview.id}-substituted`, "");
  expect(forged).toEqual({ kind: "denied", code: "DENIED" });
  const sent = results.release(scope, preview.id, "");
  expect(leakSites({ sent }, ["CHANGED_SOURCE", "CHANGED_PREVIEW"])).toEqual([]);
  expect(sent).toMatchObject({ kind: "disclosure", ...approved });
});

test.for([
  { name: "table count", budget: { maxResults: 1 }, data: table([], []) },
  { name: "cell count", budget: { maxCells: 1 }, data: table([[""]], [["public"]]) },
  {
    name: "UTF-8 bytes of headings and cells",
    budget: { maxStoredBytes: 6, maxValueBytes: 1 },
    data: { ...table([["😀"]], [["public"]]), columns: [{ id: 0, heading: "é" }] },
  },
])(
  "reclaims the storage budget for $name after expiry and revocation",
  ({ budget, data }, { onTestFinished }) => {
    const session = createSession([{ id: "target", alias: "test" }]);
    onTestFinished(() => session.close());
    const chat = session.openChat("A");
    const scope = session.scope(chat);
    let now = 0;
    const results = createResults(session, { ...budget, now: () => now, ttlMs: 10 });
    const first = results.save(scope, data, "save");
    expect(results.read(scope, first, { kind: "operator" }).kind).toBe("page");
    expect(() => results.save(scope, data, "save")).toThrow(new Error("RESULT_LIMIT"));

    now = 10;
    const second = results.save(scope, data, "save");
    expect(results.read(scope, first, { kind: "operator" })).toEqual({
      kind: "denied",
      code: "DENIED",
    });
    expect(results.read(scope, second, { kind: "operator" }).kind).toBe("page");
    expect(() => results.save(scope, data, "save")).toThrow(new Error("RESULT_LIMIT"));

    session.setServers(chat, ["target"]);
    const nextScope = session.scope(chat);
    expect(results.read(scope, second, { kind: "operator" })).toEqual({
      kind: "denied",
      code: "DENIED",
    });
    const third = results.save(nextScope, data, "save");
    expect(results.read(nextScope, third, { kind: "operator" }).kind).toBe("page");
  },
);

test("storage rejects a table one UTF-8 byte over budget", ({ onTestFinished }) => {
  const session = createSession([]);
  onTestFinished(() => session.close());
  const scope = session.scope(session.openChat("A"));
  const results = createResults(session, { maxStoredBytes: 6, maxValueBytes: 1 });
  const columns = [{ id: 0, heading: "é" }];
  const oversized = { ...table([["😀x"]], [["public"]]), columns };
  expect(() => results.save(scope, oversized, "agent")).toThrow(new Error("RESULT_LIMIT"));
  const exact = { ...table([["😀"]], [["public"]]), columns };
  const id = results.save(scope, exact, "agent");
  expect(results.read(scope, id, { kind: "agent" })).toMatchObject({
    kind: "data",
    rows: [[""]],
    truncated: true,
  });
});

test.for([
  { name: "rows", exact: table([[], []], []), oversized: table([[], [], []], []) },
  {
    name: "columns",
    exact: table([], [["public"], ["public"]]),
    oversized: table([], [["public"], ["public"], ["public"]]),
  },
])("the cell budget also bounds empty $name", ({ exact, oversized }, { onTestFinished }) => {
  const session = createSession([]);
  onTestFinished(() => session.close());
  const scope = session.scope(session.openChat("A"));
  const results = createResults(session, { maxCells: 2 });
  expect(() => results.save(scope, oversized, "save")).toThrow(new Error("RESULT_LIMIT"));
  const id = results.save(scope, exact, "save");
  expect(results.read(scope, id, { kind: "operator" }).kind).toBe("page");
});

test("the preview budget is returned on release, expiry and revocation", ({ onTestFinished }) => {
  const session = createSession([{ id: "target", alias: "test" }]);
  onTestFinished(() => session.close());
  const chat = session.openChat("A");
  const scope = session.scope(chat);
  let now = 0;
  const results = createResults(session, { maxPreviews: 1, now: () => now, ttlMs: 10 });
  const data = table([["value"]], [["private"]]);
  const idA = results.save(scope, data, "private");
  const pick = { rowIds: [0], columnIds: [0] };
  const first = results.preview(scope, idA, pick);
  if (first.kind !== "preview") throw new Error("Expected first preview");

  now = 1;
  const idB = results.save(scope, data, "private");
  expect(() => results.preview(scope, idB, pick)).toThrow(new Error("RESULT_LIMIT"));
  expect(results.release(scope, first.id, "").kind).toBe("disclosure");
  const expiring = results.preview(scope, idA, pick);
  if (expiring.kind !== "preview") throw new Error("Expected replacement preview after release");
  expect(() => results.preview(scope, idB, pick)).toThrow(new Error("RESULT_LIMIT"));

  now = 10;
  const pending = results.preview(scope, idB, pick);
  if (pending.kind !== "preview") throw new Error("Expected preview after expiry");
  expect(results.release(scope, expiring.id, "")).toEqual({ kind: "denied", code: "DENIED" });
  expect(() => results.preview(scope, idB, pick)).toThrow(new Error("RESULT_LIMIT"));
  session.setServers(chat, ["target"]);
  const nextScope = session.scope(chat);
  expect(results.release(scope, pending.id, "")).toEqual({ kind: "denied", code: "DENIED" });
  const liveId = results.save(nextScope, data, "private");
  expect(results.preview(nextScope, liveId, pick).kind).toBe("preview");
});

test("leakSites reports only the matching channel", () => {
  const control = { nested: [{ message: "control marker in a value" }] };
  expect(leakSites({ control, clean: { message: "safe" } }, ["control marker"])).toEqual([
    "control",
  ]);
});

test("leakSites finds UTF-8 markers inside a byte view only", () => {
  const marker = "😀 byte control marker";
  const bytes = Buffer.from(`prefix ${marker} suffix`);
  const control = { nested: [{ bytes }] };
  const clean = bytes.subarray(0, 6);
  expect(leakSites({ control, clean }, [marker])).toEqual(["control"]);
});
