import { hasFields } from "./shape";

export type DbEngine = "postgres" | "mysql" | "mariadb" | "clickhouse";
export type ConnectionId = string;

export interface DbDestination {
  readonly engine: string;
  readonly database: string;
  readonly service: string;
  readonly port: number;
}

export interface DbLogin {
  readonly chatId: string;
  readonly serverId: string;
  readonly engine: DbEngine;
  readonly database: string;
  readonly username: string;
  readonly password: string;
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
