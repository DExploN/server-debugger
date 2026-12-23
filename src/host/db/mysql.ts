import { Socket } from "node:net";
import mysql2, { type Connection, type FieldPacket } from "mysql2";
import type { DbConnection } from "../../application/db/connections";
import { DbExecutionFailure, type DbDriver, type QueryResult } from "../../application/db/driver";
import { utf8Size } from "../../domain/disclosure";
import { observeTunnelChannel } from "../ssh/tunnel";

const loginDenials = new Set([1044, 1045, 1698]);
const permissionDenials = new Set([1044, 1142, 1143, 1227, 1370]);

type ReadStats = { readonly driverRows: number; readonly lookaheadRows: number };

function failure(error: unknown, submitted: boolean): DbExecutionFailure {
  if (
    !submitted &&
    error instanceof Error &&
    "code" in error &&
    error.code === "PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED"
  ) {
    return new DbExecutionFailure("notSent", "AUTH");
  }
  if (error instanceof Error && "sqlState" in error && typeof error.sqlState === "string") {
    const number = "errno" in error ? error.errno : undefined;
    if (!submitted) {
      return new DbExecutionFailure(
        "notSent",
        typeof number === "number" && loginDenials.has(number) ? "AUTH" : "QUERY",
      );
    }
    if (error.sqlState.startsWith("08") || number === 1053) {
      return new DbExecutionFailure("unknown", "TUNNEL");
    }
    return new DbExecutionFailure(
      "error",
      typeof number === "number" && permissionDenials.has(number) ? "PERMISSION" : "QUERY",
    );
  }
  return new DbExecutionFailure(submitted ? "unknown" : "notSent", "TUNNEL");
}

function collect(
  client: Connection,
  sql: string,
  { maxRows, maxBytes }: { maxRows: number; maxBytes: number },
  onRead?: (stats: ReadStats) => void,
): Promise<QueryResult> {
  let columns: QueryResult["columns"] = [];
  const rows: QueryResult["rows"][number][] = [];
  let remaining = maxBytes;
  let lookaheadRows = 0;
  let truncated = false;

  return new Promise<QueryResult>((resolve, reject) => {
    // COM_QUERY pushes rows before sending its terminal packet. Advance over
    // discarded fields as raw slices, without decoding any more values.
    const query = client.query({
      sql,
      typeCast(field) {
        if (truncated) {
          field.buffer();
          return null;
        }
        return field.type === "JSON" || field.extendedFormat === "json"
          ? field.string("utf8")
          : field.string();
      },
    });
    query.on("fields", (fields: FieldPacket[] | undefined, index: number) => {
      if (index > 0) {
        reject(new Error("Unexpected database result set"));
        return;
      }
      if (!fields) return;
      columns = fields.map(({ name }, id) => ({ id, heading: name }));
      remaining -= columns.reduce((sum, { heading }) => sum + utf8Size(heading), 0);
      if (remaining < 0) {
        columns = [];
        truncated = true;
      }
    });
    query.on("result", (row: unknown) => {
      if (truncated || !Array.isArray(row)) return;
      const cells = row.map((value: string | null) => ({
        value: value ?? "NULL",
        sources: ["private"] as const,
      }));
      remaining -= cells.reduce((sum, { value }) => sum + utf8Size(value), 0);
      if (rows.length === maxRows || remaining < 0) {
        lookaheadRows++;
        truncated = true;
        return;
      }
      rows.push({ id: rows.length, cells });
    });
    query.on("error", reject);
    query.once("end", () => {
      resolve({ columns, rows, ...(truncated && { truncated: true as const }) });
    });
  }).finally(() => {
    if (rows.length || lookaheadRows) onRead?.({ driverRows: rows.length, lookaheadRows });
  });
}

export function mysql(
  connection: DbConnection,
  credentials: { readonly username: string; readonly password: string },
  onRead?: (stats: ReadStats) => void,
): DbDriver {
  if (connection.target.engine !== "mysql" && connection.target.engine !== "mariadb") {
    throw new Error("Unsupported MySQL protocol engine");
  }
  const maria = connection.target.engine === "mariadb";
  const active = new Map<Socket, Promise<void>>();
  let closed = false;

  return {
    async execute(sql, { maxRows, maxBytes, timeoutMs }) {
      if (closed) throw new DbExecutionFailure("notSent", "TUNNEL");
      const socket = new Socket();
      const disconnected = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      const abort = Promise.withResolvers<never>();
      // The socket can be closed before a pending operation installs its race.
      void abort.promise.catch(() => {});
      const fail = (error?: unknown) => abort.reject(error);
      socket.once("close", () => fail());
      const finished = Promise.withResolvers<void>();
      active.set(socket, finished.promise);
      const timer = setTimeout(() => socket.destroy(), timeoutMs);
      let submitted = false;
      let channel: ReturnType<typeof observeTunnelChannel>;
      try {
        channel = observeTunnelChannel(connection.endpoint, socket);
        const client = mysql2.createConnection({
          stream: socket,
          user: credentials.username,
          password: credentials.password,
          database: connection.target.database,
          ...(connection.target.mysqlServerPublicKey && {
            serverPublicKey: connection.target.mysqlServerPublicKey,
          }),
          charset: "UTF8MB4_BIN",
          connectTimeout: timeoutMs,
          rowsAsArray: true,
          multipleStatements: false,
          flags: ["-LOCAL_FILES", "-MULTI_STATEMENTS", "-MULTI_RESULTS", "-PS_MULTI_RESULTS"],
        });
        client.on("error", fail);
        const authenticated = new Promise<void>((resolve, reject) => {
          client.connect((error) => (error ? reject(error) : resolve()));
        });
        socket.connect(connection.endpoint.port, connection.endpoint.host);
        await Promise.race([authenticated, abort.promise]);
        const serverLimit = maria
          ? `SET SESSION max_statement_time = ${(timeoutMs + 100) / 1000}`
          : `SET SESSION max_execution_time = ${timeoutMs + 100}`;
        await Promise.race([
          new Promise<void>((resolve, reject) =>
            client.query(serverLimit, (error) => (error ? reject(error) : resolve())),
          ),
          abort.promise,
        ]);
        if (closed || socket.destroyed) throw new DbExecutionFailure("notSent", "TUNNEL");
        submitted = true;
        return await Promise.race([
          collect(client, sql, { maxRows, maxBytes }, onRead),
          abort.promise,
        ]);
      } catch (error) {
        if (!submitted && channel?.reason === "DB_UNREACHABLE") {
          throw new DbExecutionFailure("notSent", "DB_UNREACHABLE");
        }
        throw failure(error, submitted);
      } finally {
        clearTimeout(timer);
        socket.destroy();
        await disconnected;
        channel?.release();
        active.delete(socket);
        finished.resolve();
      }
    },
    async close() {
      closed = true;
      for (const socket of active.keys()) socket.destroy();
      await Promise.all(active.values());
    },
  };
}
