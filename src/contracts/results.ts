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

export type ResultView =
  | ResultDenied
  | { kind: "page"; columns: Column[]; rows: { id: number; cells: string[] }[]; truncated: boolean }
  | ({ kind: "data" } & Projection)
  | { kind: "status"; mode: "private"; truncated?: true }
  | { kind: "reference"; resultId: ResultId; mode: Mode; rowCount: number; truncated?: true };
