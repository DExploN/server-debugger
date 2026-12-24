import type {
  Mode,
  PreviewId,
  ReadOp,
  ResultDenied,
  ResultDisclosure,
  ResultId,
  ResultPreview,
  ResultSelection,
  ResultView,
  Table,
} from "../contracts/results";
import { classify, truncateValue, utf8Size } from "../domain/disclosure";
import type { Scope, Session } from "./session";

export const resultCellLimit = 100_000;

export class ResultLimitError extends Error {
  constructor() {
    super("RESULT_LIMIT");
  }
}

export function capResultData<T extends ResultView>(
  view: T,
  maxBytes: number,
): T | Extract<ResultView, { kind: "data" }> {
  if (view.kind !== "data") return view;
  const clipped = {
    kind: view.kind,
    columnIds: view.columnIds,
    rows: [] as string[][],
    truncated: view.truncated,
  };
  let remaining = maxBytes - utf8Size(JSON.stringify(clipped));
  if (remaining < 0) return { kind: "data", rows: [], columnIds: [], truncated: true };
  for (const row of view.rows) {
    remaining -= utf8Size(JSON.stringify(row)) + Number(clipped.rows.length > 0);
    if (remaining < 0) {
      clipped.truncated = true;
      break;
    }
    clipped.rows.push(row);
  }
  return clipped;
}

type StoredCell = { kind: "public" | "private"; value: string } | { kind: "secret" };

interface StoredRow {
  readonly id: number;
  readonly cells: readonly StoredCell[];
}

interface StoredResult {
  readonly mode: Mode;
  readonly hideDerivedMetadata?: true;
  readonly truncated: boolean;
  readonly expiresAt: number;
  readonly columns: ReadonlyMap<number, { readonly heading: string; readonly index: number }>;
  readonly rows: readonly StoredRow[];
  readonly bytes: number;
  readonly cells: number;
  readonly previews: Map<
    PreviewId,
    {
      projection: Omit<ResultPreview, "kind" | "id">;
      owner: object | undefined;
    }
  >;
}

interface ResultOptions {
  now?: () => number;
  ttlMs?: number;
  maxRows?: number;
  maxValueBytes?: number;
  maxStoredBytes?: number;
  maxResults?: number;
  maxCells?: number;
  maxPreviews?: number;
}

let nextResultId = 0;
let nextPreviewId = 0;
const previewSeparator = ":preview:";

function denied(): ResultDenied {
  return { kind: "denied", code: "DENIED" };
}

function snapshot(
  table: Table,
  mode: Mode,
  expiresAt: number,
  maxStoredBytes: number,
  maxCells: number,
): StoredResult {
  const rowCount = table.rows.length;
  const columnCount = table.columns.length;
  const cells = Math.max(rowCount, columnCount, rowCount * columnCount);
  if (cells > maxCells) throw new ResultLimitError();

  let bytes = 0;
  function account(value: string): void {
    if (value.length > maxStoredBytes - bytes) throw new ResultLimitError();
    bytes += utf8Size(value);
    if (bytes > maxStoredBytes) throw new ResultLimitError();
  }

  const columns = new Map<number, { heading: string; index: number }>();
  const rowIds = new Set<number>();
  for (let index = 0; index < columnCount; index++) {
    const column = table.columns[index];
    if (
      !column ||
      !Number.isSafeInteger(column.id) ||
      column.id < 0 ||
      typeof column.heading !== "string" ||
      columns.has(column.id)
    ) {
      throw new Error("Invalid result column");
    }
    const { id, heading } = column;
    account(heading);
    columns.set(id, { heading, index });
  }

  const rows = Array.from({ length: rowCount }, (_, index) => {
    const row = table.rows[index];
    if (
      !row ||
      !Number.isSafeInteger(row.id) ||
      row.id < 0 ||
      rowIds.has(row.id) ||
      row.cells.length !== columns.size
    ) {
      throw new Error("Invalid result row");
    }
    rowIds.add(row.id);
    const cells = Array.from({ length: columnCount }, (_, cellIndex): StoredCell => {
      const cell = row.cells[cellIndex];
      const value = cell?.value;
      if (typeof value !== "string" || !Array.isArray(cell?.sources)) {
        throw new Error("Invalid result cell");
      }
      const kind = classify(cell.sources);
      if (kind === "secret") return { kind };
      account(value);
      return { kind, value };
    });
    return { id: row.id, cells };
  });
  return {
    mode,
    expiresAt,
    columns,
    rows,
    bytes,
    cells,
    truncated: table.truncated === true,
    previews: new Map(),
  };
}

export function createResults(
  session: Session,
  {
    now = Date.now,
    ttlMs = 15 * 60_000,
    maxRows = 100,
    maxValueBytes = 4096,
    maxStoredBytes = 4 * 1024 * 1024,
    maxResults = 64,
    maxCells = resultCellLimit,
    maxPreviews = 16,
  }: ResultOptions = {},
) {
  if (
    maxRows < 1 ||
    [ttlMs, maxRows, maxValueBytes, maxStoredBytes, maxResults, maxCells, maxPreviews].some(
      (limit) => !Number.isSafeInteger(limit) || limit < 0,
    )
  ) {
    throw new Error("Invalid result limits");
  }

  type OwnedResult = StoredResult & { readonly scope: Scope };
  const results = new Map<ResultId, OwnedResult>();
  const registeredScopes = new WeakSet<Scope>();

  function usage(at: number) {
    let bytes = 0;
    let cells = 0;
    let previews = 0;
    // shortcut: evict before admitting new entries, add timed eviction if idle memory needs reclaiming.
    for (const [id, entry] of results) {
      if (entry.expiresAt <= at || !session.current(entry.scope)) {
        results.delete(id);
      } else {
        bytes += entry.bytes;
        cells += entry.cells;
        previews += entry.previews.size;
      }
    }
    return { bytes, cells, previews };
  }

  function save(scope: Scope, table: Table, mode: Mode): ResultId {
    return store(scope, table, mode);
  }

  function store(scope: Scope, table: Table, mode: Mode, source?: StoredResult): ResultId {
    const savedAt = now();
    if (!session.current(scope)) throw new Error("DENIED");
    if (mode !== "agent" && mode !== "private" && mode !== "save") {
      throw new Error("Invalid result mode");
    }
    const result = snapshot(
      table,
      mode,
      source?.expiresAt ?? savedAt + ttlMs,
      maxStoredBytes,
      maxCells,
    );
    // Quota failures must not reveal how many private rows matched a filter.
    const entry =
      source && mode === "private"
        ? {
            ...result,
            hideDerivedMetadata: true as const,
            bytes: source.bytes,
            cells: source.cells,
          }
        : result;
    return register(scope, entry, savedAt);
  }

  function register(scope: Scope, result: StoredResult, at: number): ResultId {
    if (!session.current(scope)) throw new Error("DENIED");
    const stored = usage(at);
    if (
      results.size >= maxResults ||
      result.bytes > maxStoredBytes - stored.bytes ||
      result.cells > maxCells - stored.cells
    ) {
      throw new ResultLimitError();
    }
    if (!registeredScopes.has(scope)) {
      registeredScopes.add(scope);
      session.own(scope, () => {
        for (const [id, entry] of results) {
          if (entry.scope === scope) results.delete(id);
        }
        return Promise.resolve();
      });
    }
    const id = `${scope.sessionId}:result:${++nextResultId}`;
    results.set(id, { ...result, scope });
    return id;
  }

  function load(scope: Scope, id: ResultId, readAt = now()): OwnedResult | undefined {
    if (!session.current(scope)) return;
    const result = results.get(id);
    if (result?.scope !== scope) return;
    if (readAt < result.expiresAt) return result;
    results.delete(id);
  }

  function operatorScope(id: ResultId): Scope | undefined {
    const entry = results.get(id);
    return entry && load(entry.scope, id)?.scope;
  }

  function reference(scope: Scope, id: ResultId) {
    const result = load(scope, id);
    if (!result) return;
    if (result.hideDerivedMetadata) return { kind: "status", mode: "private" } as const;
    return {
      kind: "reference",
      resultId: id,
      mode: result.mode,
      rowCount: result.rows.length,
      ...(result.truncated && { truncated: true }),
    } as const;
  }

  function saveReference(scope: Scope, id: ResultId) {
    const at = now();
    const source = load(scope, id, at);
    if (!source) return;
    return register(scope, { ...source, previews: new Map() }, at);
  }

  function project(rows: readonly StoredRow[], columnIndexes: readonly number[]) {
    let truncated = rows.length > maxRows;
    const projectedRows = rows.slice(0, maxRows).map(({ id, cells }) => ({
      id,
      cells: columnIndexes.map((index) => {
        const cell = cells[index];
        if (!cell || cell.kind === "secret") return "";
        const clipped = truncateValue(cell.value, maxValueBytes);
        truncated ||= clipped.truncated;
        return clipped.value;
      }),
    }));
    return { rows: projectedRows, truncated };
  }

  function page(result: StoredResult, op: Extract<ReadOp, { kind: "operator" }>): ResultView {
    const { offset = 0, limit = maxRows, search = "", columnIds = [...result.columns.keys()] } = op;
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      typeof search !== "string" ||
      search.length > 1024 ||
      !Array.isArray(columnIds) ||
      new Set(columnIds).size !== columnIds.length
    ) {
      return denied();
    }
    const columns = [];
    const indexes = [];
    for (const id of columnIds) {
      const column = result.columns.get(id);
      if (!column) return denied();
      columns.push({ id, heading: column.heading });
      indexes.push(column.index);
    }
    const rows = search
      ? result.rows.filter(({ cells }) =>
          cells.some((cell) => cell.kind !== "secret" && cell.value.includes(search)),
        )
      : result.rows;
    const end = offset + Math.min(limit, maxRows);
    const projection = project(rows.slice(offset, end), indexes);
    return {
      kind: "page",
      columns,
      ...projection,
      matches: rows.length,
      truncated:
        result.truncated || projection.truncated || (op.limit === undefined && rows.length > end),
    };
  }

  function read(scope: Scope, id: ResultId, op: ReadOp): ResultView {
    const result = load(scope, id);
    if (!result) return denied();
    if (result.hideDerivedMetadata && (op?.kind === "plugin" || op?.kind === "agent")) {
      return { kind: "status", mode: "private" };
    }
    const incomplete = result.truncated ? { truncated: true as const } : {};
    switch (op?.kind) {
      case "operator": {
        const view = page(result, op);
        return load(scope, id) === result ? view : denied();
      }
      case "agent":
      case "plugin": {
        if (op.kind === "agent") {
          if (result.mode === "private") return { kind: "status", mode: "private", ...incomplete };
          if (result.mode === "save") break;
        }
        const columnIds = [];
        const indexes = [];
        for (const [columnId, { index }] of result.columns) {
          if (result.rows.every(({ cells }) => cells[index]?.kind === "public")) {
            columnIds.push(columnId);
            indexes.push(index);
          }
        }
        if (!columnIds.length) {
          if (op.kind === "plugin") break;
          return { kind: "data", columnIds, rows: [], truncated: result.truncated };
        }
        const { rows, truncated } = project(result.rows, indexes);
        return {
          kind: "data",
          columnIds,
          rows: rows.map(({ cells }) => cells),
          truncated: result.truncated || truncated,
        };
      }
      default:
        return denied();
    }
    return {
      kind: "reference",
      resultId: id,
      mode: result.mode,
      rowCount: result.rows.length,
      ...incomplete,
    };
  }

  // The application processes private values in the store and returns a scoped reference.
  function filterRows(scope: Scope, id: ResultId, pattern: string): ResultId | undefined {
    const source = load(scope, id);
    if (!source || typeof pattern !== "string" || pattern.length === 0 || pattern.length > 1024)
      return;

    const privateSelection = source.rows.some(({ cells }) =>
      cells.some((cell) => cell.kind === "private"),
    );
    const rows = source.rows
      .filter(({ cells }) =>
        cells.some((cell) => cell.kind !== "secret" && cell.value.includes(pattern)),
      )
      .map(({ id: rowId, cells }) => ({
        id: rowId,
        cells: cells.map((cell) => ({
          value: cell.kind === "secret" ? "" : cell.value,
          sources: [cell.kind === "public" && privateSelection ? ("private" as const) : cell.kind],
        })),
      }));
    const columns = [...source.columns].map(([columnId, { heading }]) => ({
      id: columnId,
      heading,
    }));
    return store(scope, { columns, rows }, privateSelection ? "private" : source.mode, source);
  }

  function preview(
    scope: Scope,
    id: ResultId,
    selection: ResultSelection,
    owner?: object,
  ): ResultPreview | ResultDenied {
    const rowSelection = selection?.rowIds;
    const columnSelection = selection?.columnIds;
    if (!Array.isArray(rowSelection) || !Array.isArray(columnSelection)) return denied();
    const previewedAt = now();
    const result = load(scope, id, previewedAt);
    if (!result) return denied();
    if (rowSelection.length > result.rows.length || columnSelection.length > result.columns.size) {
      return denied();
    }
    const rowIds = [...rowSelection];
    const columnIds = [...columnSelection];
    if (
      !rowIds.length ||
      !columnIds.length ||
      new Set(rowIds).size !== rowIds.length ||
      new Set(columnIds).size !== columnIds.length
    ) {
      return denied();
    }
    const indexes: number[] = [];
    for (const columnId of columnIds) {
      const column = result.columns.get(columnId);
      if (!column) return denied();
      indexes.push(column.index);
    }
    const byId = new Map(result.rows.map((row) => [row.id, row]));
    const selected = [];
    for (const rowId of rowIds) {
      const row = byId.get(rowId);
      if (!row) return denied();
      selected.push(row);
    }
    const stored = usage(previewedAt);
    if (results.get(id) !== result) return denied();
    if (stored.previews >= maxPreviews) throw new ResultLimitError();
    const { rows, truncated } = project(selected, indexes);
    const projected = {
      columnIds,
      rows: rows.map(({ cells }) => cells),
      truncated: result.truncated || truncated,
    };
    const projection = owner ? capResultData({ kind: "data", ...projected }, 24 * 1024) : projected;
    const hasValues = selected
      .slice(0, projection.rows.length)
      .some(({ cells }) => indexes.some((index) => cells[index]?.kind !== "secret"));
    if (!hasValues || load(scope, id) !== result) return denied();
    const previewId = `${id}${previewSeparator}${++nextPreviewId}`;
    result.previews.set(previewId, {
      owner,
      projection: {
        columnIds: projection.columnIds,
        rows: projection.rows,
        truncated: projection.truncated,
      },
    });
    return {
      kind: "preview",
      id: previewId,
      columnIds: [...projection.columnIds],
      rows: projection.rows.map((cells) => [...cells]),
      truncated: projection.truncated,
    };
  }

  function previewResultId(id: PreviewId): ResultId {
    return id.slice(0, Math.max(0, id.lastIndexOf(previewSeparator)));
  }

  function previewScope(id: PreviewId, owner: object): Scope | undefined {
    const resultId = previewResultId(id);
    const scope = operatorScope(resultId);
    if (scope && results.get(resultId)?.previews.get(id)?.owner === owner) return scope;
  }

  function discardPreview(id: PreviewId, owner: object) {
    if (previewScope(id, owner)) results.get(previewResultId(id))?.previews.delete(id);
  }

  function discardPreviews(owner: object) {
    for (const { previews } of results.values()) {
      for (const [id, preview] of previews) {
        if (preview.owner === owner) previews.delete(id);
      }
    }
  }

  function selectionCurrent(scope: Scope, id: PreviewId): boolean {
    return load(scope, previewResultId(id)) !== undefined;
  }

  function release(
    scope: Scope,
    id: PreviewId,
    comment: string,
    owner?: object,
  ): ResultDisclosure | ResultDenied {
    if (typeof id !== "string" || typeof comment !== "string") return denied();
    const result = load(scope, previewResultId(id));
    const pending = result?.previews;
    if (!pending) return denied();
    const preview = pending.get(id);
    if (!preview || preview.owner !== owner) return denied();
    const cleaned = comment
      .replace(/\r\n?/g, "\n")
      .replace(/\p{Cc}/gu, (character) =>
        character === "\n" || character === "\t" ? character : "",
      )
      .trim();
    pending.delete(id);
    return { kind: "disclosure", ...preview.projection, comment: cleaned };
  }

  return {
    save,
    read,
    reference,
    saveReference,
    filterRows,
    preview,
    release,
    operatorScope,
    previewScope,
    discardPreview,
    discardPreviews,
    selectionCurrent,
  };
}
