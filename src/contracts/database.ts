import { hasFields } from "./shape";
import type { Mode } from "./results";

export type DbEngine = "postgres" | "mysql" | "mariadb" | "clickhouse";
export type ConnectionId = string;
export const dbEngines = ["postgres", "mysql", "mariadb", "clickhouse"] as const;
export const dbErrors = [
  "AUTH",
  "TUNNEL",
  "DB_UNREACHABLE",
  "PERMISSION",
  "QUERY",
  "DENIED",
] as const;

export function isDbError(value: unknown): value is (typeof dbErrors)[number] {
  return dbErrors.some((code) => code === value);
}

export const sqlMaxLength = 65_536;
export const sqlNoteMaxLength = 2048;

export function isSql(value: unknown): value is string {
  return field(value, sqlMaxLength) && value.trim().length > 0;
}

export function isSqlNote(value: unknown): value is string {
  return typeof value === "string" && value.length <= sqlNoteMaxLength && !value.includes("\0");
}

export function isDbMode(value: unknown): value is Mode {
  return value === "agent" || value === "private" || value === "save";
}

export function isConnectionId(value: unknown): value is ConnectionId {
  return typeof value === "string" && /^db:[1-9][0-9]{0,15}$/.test(value);
}

export interface SqlSubmission {
  readonly connectionId: ConnectionId;
  readonly sql: string;
}

export function isSqlSubmission(value: unknown): value is SqlSubmission {
  return (
    hasFields(value, "connectionId", "sql") &&
    isConnectionId(value.connectionId) &&
    isSql(value.sql)
  );
}

export interface DbDestination {
  readonly engine: string;
  readonly database: string;
  readonly service: string;
  readonly port: number;
}

export function isDbService(value: string): boolean {
  return /^[a-z0-9][a-z0-9.-]{0,252}$/i.test(value);
}

export function isDbDestination(
  value: unknown,
): value is DbDestination & { readonly engine: DbEngine } {
  return (
    hasFields(value, "engine", "database", "service", "port") &&
    dbEngines.some((engine) => engine === value.engine) &&
    field(value.database, 256) &&
    field(value.service, 256) &&
    typeof value.port === "number" &&
    Number.isInteger(value.port) &&
    value.port > 0 &&
    value.port <= 65535
  );
}

export interface DbLogin {
  readonly chatId: string;
  readonly serverId: string;
  readonly engine: DbEngine;
  readonly database: string;
  readonly username: string;
  readonly password: string;
}

export type DbConnectionView = Pick<DbLogin, "serverId" | "engine" | "database"> & {
  readonly id: ConnectionId;
};

export function isDbConnectionView(value: unknown): value is DbConnectionView {
  return (
    hasFields(value, "id", "serverId", "engine", "database") &&
    isConnectionId(value.id) &&
    field(value.serverId, 256) &&
    dbEngines.some((engine) => engine === value.engine) &&
    field(value.database, 256)
  );
}

function field(value: unknown, limit: number): value is string {
  return (
    typeof value === "string" && value.length <= limit && value.length > 0 && !value.includes("\0")
  );
}

export function isDbLogin(value: unknown): value is DbLogin {
  return (
    hasFields(value, "chatId", "serverId", "engine", "database", "username", "password") &&
    field(value.chatId, 256) &&
    field(value.serverId, 256) &&
    field(value.database, 256) &&
    field(value.username, 256) &&
    field(value.password, 4096) &&
    (value.engine === "postgres" ||
      value.engine === "mysql" ||
      value.engine === "mariadb" ||
      value.engine === "clickhouse")
  );
}
