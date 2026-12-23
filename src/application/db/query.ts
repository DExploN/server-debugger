import type { ConnectionId } from "../../contracts/database";
import type { ToolCall } from "../../contracts/plugin";
import type { Mode } from "../../contracts/results";
import { utf8Size } from "../../domain/disclosure";
import type { Facts } from "../../domain/policy";
import { createExecution } from "../execute";
import { hasFields } from "../fields";
import { sqlExecId, type createCatalog } from "../plugins/catalog";
import type { ActionKey, ActionReply, ExecutionPorts } from "../ports";
import type { Scope } from "../session";
import type { createConnections } from "./connections";
import { dbError, DbExecutionFailure, type ReadLimits } from "./driver";

const sqlResultLimit = 32_768;
const limits: ReadLimits = Object.freeze({
  maxRows: 1000,
  maxBytes: 1024 * 1024,
  timeoutMs: 10_000,
});
const denied = { status: "denied", code: "DENIED" } as const;
const invalid = { status: "denied", code: "INVALID" } as const;

interface OperatorSql {
  readonly connectionId: ConnectionId;
  readonly sql: string;
  readonly delivery: Mode;
}

function validConnectionId(value: unknown): value is ConnectionId {
  return typeof value === "string" && /^db:[1-9][0-9]{0,15}$/.test(value);
}

function isSql(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 65_536 &&
    value.trim().length > 0 &&
    !value.includes("\0")
  );
}

function isOperatorSql(input: unknown): input is OperatorSql {
  return (
    hasFields(input, "connectionId", "sql", "delivery") &&
    validConnectionId(input.connectionId) &&
    isSql(input.sql) &&
    (input.delivery === "agent" || input.delivery === "private" || input.delivery === "save")
  );
}

function capReply(reply: ActionReply, maxBytes: number): ActionReply {
  if (reply.status === "denied" || reply.result?.kind !== "data") return reply;
  const result = { ...reply.result, rows: [] as string[][] };
  let remaining = maxBytes - utf8Size(JSON.stringify(result));
  if (remaining < 0) {
    return { ...reply, result: { kind: "data", rows: [], columnIds: [], truncated: true } };
  }
  for (const row of reply.result.rows) {
    remaining -= utf8Size(JSON.stringify(row)) + Number(result.rows.length > 0);
    if (remaining < 0) {
      result.truncated = true;
      break;
    }
    result.rows.push(row);
  }
  return { ...reply, result };
}

export function createSqlQueries({
  catalog,
  connections,
  ...ports
}: Omit<ExecutionPorts, "executor" | "prepareAction"> & {
  catalog: Pick<ReturnType<typeof createCatalog>, "describe">;
  connections: Pick<ReturnType<typeof createConnections>, "owns" | "target" | "driver">;
}) {
  const execute = createExecution({
    ...ports,
    executor: {
      start() {
        throw new Error("Expected a prepared database connection");
      },
    },
    checkNewAction(scope, { input }) {
      if (!isOperatorSql(input)) return invalid;
      try {
        connections.driver(scope, input.connectionId);
      } catch (error) {
        return dbError(error, "QUERY") === "TUNNEL"
          ? { status: "notSent", reason: "TUNNEL" }
          : denied;
      }
    },
    async prepareAction(scope, request, final) {
      if (!isOperatorSql(request.input)) throw new Error("INVALID");
      const { connectionId, sql, delivery } = request.input;
      const target = connections.target(scope, connectionId);
      const chat = ports.session.snapshot().chats.find(({ id }) => id === scope.chatId);
      const facts: Facts = {
        targetIds: new Set([target.serverId]),
        grants: { serverIds: new Set(chat?.serverIds), containerDecisions: new Map() },
        resourceAccess: (resource) =>
          resource.kind === "database" &&
          resource.targetId === target.serverId &&
          resource.connectionId === connectionId
            ? "allow"
            : "deny",
        isTemplateAllowed: () => false,
      };
      return {
        facts,
        plan: {
          scope,
          callId: request.key.callId,
          utilityVersion: request.utilityVersion,
          delivery,
          // The driver and the database role govern the SQL, including writes and CTEs.
          effect: "write",
          action: {
            kind: "sql",
            targetIds: [target.serverId],
            resources: [{ kind: "database", targetId: target.serverId, connectionId }],
            connectionId,
            destination: {
              engine: target.engine,
              database: target.database,
              service: target.service,
              port: target.port,
            },
            text: sql,
          },
        },
        ...(final && {
          local: {
            async release() {},
            start() {
              // Synchronous ownership/transport lookup at the actual handoff.
              try {
                return runDriver(connections.driver(scope, connectionId), sql);
              } catch (error) {
                const reason = dbError(error, "TUNNEL");
                return Promise.resolve({
                  status: "notSent",
                  reason: reason === "DENIED" ? "PERMISSION" : reason,
                });
              }
            },
          },
        }),
      };
    },
  });

  async function runDriver(driver: ReturnType<typeof connections.driver>, sql: string) {
    try {
      const table = await driver.execute(sql, limits);
      return { status: "ok", table, ...(table.truncated && { truncated: true as const }) } as const;
    } catch (error) {
      const reason = dbError(error, "QUERY");
      if (error instanceof DbExecutionFailure && reason !== "DENIED") {
        return { status: error.status, reason } as const;
      }
      return {
        status: "unknown",
        reason: reason === "TUNNEL" || reason === "DB_UNREACHABLE" ? reason : "STATUS_LOST",
      } as const;
    }
  }

  async function submit(
    scope: Scope,
    key: ToolCall["key"],
    actionId: ActionKey["actionId"],
    input: OperatorSql,
    version: string,
    budget: number,
  ): Promise<ActionReply> {
    if (
      key.sessionId !== scope.sessionId ||
      key.chatId !== scope.chatId ||
      !connections.owns(scope, input.connectionId)
    )
      return denied;
    return capReply(
      await execute(scope, { key: { ...key, actionId }, utilityVersion: version, input }),
      budget,
    );
  }

  return {
    async query(scope: Scope, call: ToolCall): Promise<ActionReply> {
      if (call.toolId !== sqlExecId) return invalid;
      const tool = catalog.describe(scope, sqlExecId);
      if (!tool) return { status: "denied", code: "UNAVAILABLE" };
      if (tool.revision !== call.revision) return { status: "denied", code: "STALE" };
      const { args } = call;
      if (
        !hasFields(args, "connectionId", "sql") ||
        !validConnectionId(args.connectionId) ||
        !isSql(args.sql)
      )
        return invalid;
      const { connectionId, sql } = tool.input;
      if (
        connectionId?.type !== "string" ||
        sql?.type !== "string" ||
        args.connectionId.length < connectionId.minLength ||
        args.connectionId.length > connectionId.maxLength ||
        args.sql.length < sql.minLength ||
        args.sql.length > sql.maxLength
      )
        return invalid;
      return submit(
        scope,
        call.key,
        sqlExecId,
        { connectionId: args.connectionId, sql: args.sql, delivery: "private" },
        tool.revision,
        tool.result.maxBytes,
      );
    },
    async submitSql(scope: Scope, key: ToolCall["key"], input: unknown): Promise<ActionReply> {
      if (!isOperatorSql(input)) return invalid;
      return submit(scope, key, "manual-sql", input, "1", sqlResultLimit);
    },
  };
}
