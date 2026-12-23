import type { Table } from "../../contracts/results";

export type DbError = "AUTH" | "TUNNEL" | "DB_UNREACHABLE" | "PERMISSION" | "QUERY";

export interface ReadLimits {
  readonly maxRows: number;
  readonly maxBytes: number;
  readonly timeoutMs: number;
}

export type QueryResult = Table;

/** Execution evidence supplied by the adapter. Unclassified failures leave the outcome unknown. */
export class DbExecutionFailure extends Error {
  constructor(
    readonly status: "notSent" | "error" | "unknown" | "partial",
    readonly code: DbError,
  ) {
    super(code);
  }
}

export interface DbDriver {
  /** Report a proven refusal or pre-send failure with DbExecutionFailure. */

  execute(sql: string, limits: ReadLimits): Promise<QueryResult>;
  close?(): Promise<void>;
}

export function dbError(error: unknown, fallback: DbError): DbError | "DENIED" {
  const code = error instanceof Error && Object.getOwnPropertyDescriptor(error, "code")?.value;
  switch (code) {
    case "AUTH":
    case "DENIED":
    case "TUNNEL":
    case "DB_UNREACHABLE":
    case "PERMISSION":
    case "QUERY":
      return code;
    default:
      return fallback;
  }
}
