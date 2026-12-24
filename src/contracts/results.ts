import { hasFields, isArrayOf } from "./shape";

export type ResultId = string;
export type PreviewId = string;
export type Mode = "agent" | "private" | "save";

interface Column {
  readonly id: number;
  readonly heading: string;
}

export interface Table {
  readonly truncated?: true;
  readonly columns: readonly Column[];
  readonly rows: readonly {
    readonly id: number;
    readonly cells: readonly {
      readonly value: string;
      readonly sources: readonly ("public" | "private" | "secret")[];
    }[];
  }[];
}

export interface ResultSelection {
  readonly rowIds: readonly number[];
  readonly columnIds: readonly number[];
}

export type ReadOp =
  | {
      kind: "operator";
      search?: string;
      columnIds?: readonly number[];
      offset?: number;
      limit?: number;
    }
  | { kind: "plugin" }
  | { kind: "agent" }
  | { kind: "agent-original" };

export interface ResultDenied {
  kind: "denied";
  code: "DENIED";
}

interface Projection {
  columnIds: number[];
  rows: string[][];
  truncated: boolean;
}

export interface ResultPreview extends Projection {
  kind: "preview";
  id: PreviewId;
}

export interface ResultDisclosure extends Projection {
  kind: "disclosure";
  comment: string;
}

export interface PageQuery {
  search: string;
  offset: number;
  limit: number;
  audience?: "agent";
}

export interface ResultPage {
  kind: "page";
  columns: Column[];
  rows: { id: number; cells: string[] }[];
  matches: number;
  truncated: boolean;
}

export interface ResultSummary {
  id: ResultId;
  serverId: string;
  mode: Mode;
  sql: string;
}

export interface ResultActions {
  listResults(chatId: string): Promise<ResultSummary[]>;
  readResultPage(chatId: string, id: ResultId, query: PageQuery): Promise<ResultPage>;
  previewCells(id: ResultId, pick: ResultSelection): Promise<ResultPreview>;
  discardPreview(previewId: PreviewId): Promise<void>;
  shareCells(previewId: PreviewId, note: string): Promise<void>;
}

export const maxResultSearch = 1024;
export const maxResultNote = 1024;

function isPosition(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isText(value: unknown): value is string {
  return typeof value === "string";
}

export function isResultId(value: unknown): value is string {
  return isText(value) && value.length > 0 && value.length <= 256;
}

export function isPageQuery(value: unknown): value is PageQuery {
  return (
    (hasFields(value, "search", "offset", "limit") ||
      (hasFields(value, "search", "offset", "limit", "audience") && value.audience === "agent")) &&
    isText(value.search) &&
    value.search.length <= maxResultSearch &&
    isPosition(value.offset) &&
    isPosition(value.limit) &&
    value.limit >= 1 &&
    value.limit <= 100
  );
}

export function isResultSelection(value: unknown): value is ResultSelection {
  return (
    hasFields(value, "rowIds", "columnIds") &&
    isArrayOf(value.rowIds, isPosition, 100_000) &&
    isArrayOf(value.columnIds, isPosition, 100_000)
  );
}

export function isResultNote(value: unknown): value is string {
  return isText(value) && value.length <= maxResultNote;
}

export function isResultSummaries(value: unknown): value is ResultSummary[] {
  return isArrayOf(
    value,
    (item): item is ResultSummary =>
      hasFields(item, "id", "serverId", "mode", "sql") &&
      isResultId(item.id) &&
      isResultId(item.serverId) &&
      isText(item.sql) &&
      (item.mode === "agent" || item.mode === "private" || item.mode === "save"),
    64,
  );
}

function isColumn(value: unknown): value is Column {
  return hasFields(value, "id", "heading") && isPosition(value.id) && isText(value.heading);
}

export function isResultPage(value: unknown): value is ResultPage {
  if (
    !hasFields(value, "kind", "columns", "rows", "matches", "truncated") ||
    value.kind !== "page" ||
    !isArrayOf(value.columns, isColumn, 100_000) ||
    !isPosition(value.matches) ||
    typeof value.truncated !== "boolean"
  )
    return false;
  const width = value.columns.length;
  return isArrayOf(
    value.rows,
    (row): row is ResultPage["rows"][number] =>
      hasFields(row, "id", "cells") &&
      isPosition(row.id) &&
      isArrayOf(row.cells, isText, width) &&
      row.cells.length === width,
    100,
  );
}

export function isResultPreview(value: unknown): value is ResultPreview {
  if (
    !hasFields(value, "kind", "id", "columnIds", "rows", "truncated") ||
    value.kind !== "preview" ||
    !isResultId(value.id) ||
    !isArrayOf(value.columnIds, isPosition, 100_000) ||
    typeof value.truncated !== "boolean"
  )
    return false;
  const width = value.columnIds.length;
  return isArrayOf(
    value.rows,
    (row): row is string[] => isArrayOf(row, isText, width) && row.length === width,
    100,
  );
}

export type ResultView =
  | ResultDenied
  | ResultPage
  | ({ kind: "data" } & Projection)
  | { kind: "status"; mode: "private"; truncated?: true }
  | { kind: "reference"; resultId: ResultId; mode: Mode; rowCount: number; truncated?: true };
