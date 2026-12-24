import type { ConnectionId } from "../../contracts/database";
import type { ToolCall, ToolSpec } from "../../contracts/plugin";
import type { Mode } from "../../contracts/results";
import { utf8Size } from "../../domain/disclosure";
import type { Facts } from "../../domain/policy";
import { createExecution } from "../execute";
import { hasFields } from "../fields";
import type {
  ActionGuard,
  ActionKey,
  ActionReply,
  ActionRequest,
  ExecutionPorts,
  ToolInvocationOptions,
} from "../ports";
import { capResultData } from "../results";
import type { Scope } from "../session";
import type { createConnections } from "./connections";
import { dbError, DbExecutionFailure, type ReadLimits } from "./driver";

export const sqlExecId = "sql-exec";
export const postgresLocksId = "postgres-locks";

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
  readonly note?: string;
}

function isConnectionId(value: unknown): value is ConnectionId {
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
function isSqlNote(value: unknown): value is string {
  return typeof value === "string" && value.length <= 2048 && !value.includes("\0");
}

function isOperatorSql(input: unknown): input is OperatorSql {
  return (
    (hasFields(input, "connectionId", "sql", "delivery") ||
      (hasFields(input, "connectionId", "sql", "delivery", "note") && isSqlNote(input.note))) &&
    isConnectionId(input.connectionId) &&
    isSql(input.sql) &&
    (input.delivery === "agent" || input.delivery === "private" || input.delivery === "save")
  );
}

function capReply(reply: ActionReply, maxBytes: number): ActionReply {
  if (reply.status === "denied" || reply.result?.kind !== "data") return reply;
  const { operatorResultId: _id, result, ...delivery } = reply;
  // Reserve the tool response envelope before fitting complete table rows.
  const envelope = utf8Size(JSON.stringify(delivery)) + ',"result":'.length;
  return { ...reply, result: capResultData(result, Math.min(maxBytes, sqlResultLimit - envelope)) };
}

export function createSqlQueries({
  catalog,
  connections,
  settled,
  ...ports
}: Omit<ExecutionPorts, "executor" | "prepareAction"> & {
  catalog: {
    describe(
      scope: Scope,
      id: string,
    ):
      | (Pick<ToolSpec, "id" | "input" | "result"> & {
          revision: string;
          proposalSql?: string;
        })
      | undefined;
    actionGuard(id: string, revision: string, parent?: ActionGuard): ActionGuard;
  };
  connections: Pick<ReturnType<typeof createConnections>, "owns" | "target" | "driver">;
  settled?(this: void, scope: Scope, key: string, reply: ActionReply): void;
}) {
  const reviewKey = (key: ActionKey) => ports.audit.fingerprint("sql-review", key);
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
      const { connectionId, sql, delivery, note } = request.input;
      const manual = settled !== undefined && request.key.actionId === "manual-sql";
      if (manual && (delivery === "agent" || note)) throw new Error("INVALID");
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
            ...(settled && { reviewKey: reviewKey(request.key) }),
            ...(request.key.actionId === postgresLocksId && { locks: true }),
            ...(manual && { retarget: true }),
            ...(note && { note }),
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
        if (error.status === "partial")
          return { status: "unknown", reason, truncated: true } as const;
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
    postgresOnly = false,
    options?: ToolInvocationOptions & Pick<ActionRequest, "onPublished">,
  ): Promise<ActionReply> {
    if (
      key.sessionId !== scope.sessionId ||
      key.chatId !== scope.chatId ||
      !connections.owns(scope, input.connectionId)
    )
      return denied;
    if (postgresOnly && connections.target(scope, input.connectionId).engine !== "postgres")
      return invalid;
    const identity = { ...key, actionId };
    const reply = capReply(
      await execute(scope, {
        key: identity,
        utilityVersion: version,
        input,
        ...options,
        ...(settled && {
          onSettled: (answer: ActionReply) =>
            settled(scope, reviewKey(identity), capReply(answer, budget)),
        }),
      }),
      budget,
    );
    if (reply.status === "denied") return reply;
    const { operatorResultId: _id, ...delivery } = reply;
    return delivery;
  }

  return {
    async query(
      this: void,
      scope: Scope,
      call: ToolCall,
      options?: ToolInvocationOptions,
    ): Promise<ActionReply> {
      if (call.toolId !== sqlExecId && call.toolId !== postgresLocksId) return invalid;
      const tool = catalog.describe(scope, call.toolId);
      if (!tool) return { status: "denied", code: "UNAVAILABLE" };
      if (tool.revision !== call.revision) return { status: "denied", code: "STALE" };
      const { args } = call;
      const input =
        tool.id === postgresLocksId
          ? hasFields(args, "connectionId") && { ...args, sql: tool.proposalSql }
          : hasFields(args, "connectionId", "sql") && args;
      if (!input || !isConnectionId(input.connectionId) || !isSql(input.sql)) return invalid;
      const { connectionId, sql } = input;
      const field = tool.input.connectionId;
      if (
        field?.type !== "string" ||
        connectionId.length < field.minLength ||
        connectionId.length > field.maxLength
      )
        return invalid;
      if (tool.id === sqlExecId) {
        const field = tool.input.sql;
        if (
          field?.type !== "string" ||
          sql.length < field.minLength ||
          sql.length > field.maxLength
        )
          return invalid;
      }
      return submit(
        scope,
        call.key,
        settled && tool.id === postgresLocksId ? postgresLocksId : sqlExecId,
        { connectionId, sql, delivery: "private" },
        tool.revision,
        tool.result.maxBytes,
        tool.id === postgresLocksId,
        { ...options, guard: catalog.actionGuard(tool.id, tool.revision, options?.guard) },
      );
    },
    async submitSql(
      scope: Scope,
      key: ToolCall["key"],
      input: unknown,
      options?: ToolInvocationOptions & Pick<ActionRequest, "onPublished">,
    ): Promise<ActionReply> {
      if (!isOperatorSql(input)) return invalid;
      return submit(scope, key, "manual-sql", input, "1", sqlResultLimit, false, options);
    },
  };
}
