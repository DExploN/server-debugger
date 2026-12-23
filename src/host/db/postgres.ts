import { Socket } from "node:net";
import pg from "pg";
import Cursor from "pg-cursor";
import type { DbConnection } from "../../application/db/connections";
import { DbExecutionFailure, type DbDriver, type QueryResult } from "../../application/db/driver";
import { utf8Size } from "../../domain/disclosure";
import { trackPostgresChannel } from "../ssh/tunnel";

type Row = (string | null)[];
type ReadStats = { readonly driverRows: number; readonly lookaheadRows: number };

// Capture errors during Sync too. pg-cursor has already closed its portal at
// that point, but PostgreSQL can still reject the implicit commit.
const cursorPrototype = Cursor.prototype as Cursor<Row> & {
  handleError: (this: Cursor<Row>, error: Error) => void;
};

class CheckedCursor extends Cursor<Row> {
  constructor(
    sql: string,
    private readonly fail: (error: Error) => void,
  ) {
    super(sql, [], { rowMode: "array", types: { getTypeParser: () => (value: string) => value } });
  }

  handleCopyInResponse() {
    this.fail(new Error("Unsupported PostgreSQL COPY stream"));
  }

  handleCopyData() {
    this.fail(new Error("Unsupported PostgreSQL COPY stream"));
  }

  handleError(error: Error) {
    this.fail(error);
    cursorPrototype.handleError.call(this, error);
  }
}

function failure(error: unknown, submitted: boolean): DbExecutionFailure {
  if (error instanceof pg.DatabaseError) {
    const code = error.code ?? "";
    if (!submitted) {
      return new DbExecutionFailure("notSent", code.startsWith("28") ? "AUTH" : "QUERY");
    }
    if (code.startsWith("08") || error.severity === "FATAL" || error.severity === "PANIC") {
      return new DbExecutionFailure("unknown", "TUNNEL");
    }
    return new DbExecutionFailure("error", code === "42501" ? "PERMISSION" : "QUERY");
  }
  return new DbExecutionFailure(submitted ? "unknown" : "notSent", "TUNNEL");
}

export function postgres(
  connection: DbConnection,
  credentials: { readonly username: string; readonly password: string },
  onRead?: (stats: ReadStats) => void,
): DbDriver {
  const active = new Map<() => void, Promise<void>>();
  let closed = false;

  return {
    async execute(sql, { maxRows, maxBytes, timeoutMs }) {
      if (closed) throw new DbExecutionFailure("notSent", "TUNNEL");

      const socket = new Socket();
      const disconnected = new Promise<void>((resolve) => socket.once("close", () => resolve()));
      const abort = Promise.withResolvers<never>();
      // Construction may throw before the first race is installed.
      void abort.promise.catch(() => {});
      const fail = (error?: unknown) => abort.reject(error);
      const interrupt = () => {
        interrupted = true;
        fail();
        socket.destroy();
      };
      const finished = Promise.withResolvers<void>();
      active.set(interrupt, finished.promise);
      socket.once("close", () => fail());
      const timer = setTimeout(interrupt, timeoutMs);

      let submitted = false;
      let interrupted = false;
      let channel: ReturnType<typeof trackPostgresChannel>;
      let driverRows = 0;
      let receivedRows = 0;
      try {
        channel = trackPostgresChannel(connection.endpoint, socket);
        const config: pg.ClientConfig & { sslnegotiation: "postgres"; replication: "false" } = {
          host: connection.endpoint.host,
          port: connection.endpoint.port,
          database: connection.target.database,
          user: credentials.username,
          password: credentials.password,
          ssl: false,
          sslnegotiation: "postgres",
          replication: "false",
          application_name: "server-debugger",
          client_encoding: "UTF8",
          options: `-c statement_timeout=${timeoutMs}`,
          stream: () => socket,
        };
        const client = new pg.Client(config);
        client.on("error", fail);
        await Promise.race([abort.promise, client.connect()]);
        if (closed) throw new DbExecutionFailure("notSent", "TUNNEL");

        if (channel) {
          const { processID, secretKey } = client as pg.Client & {
            processID: number;
            secretKey: number;
          };
          channel.arm(processID, secretKey);
        }
        const cursor = client.query(new CheckedCursor(sql, fail));
        submitted = true;
        const rows: QueryResult["rows"][number][] = [];
        let columns: QueryResult["columns"] | undefined;
        let remaining = maxBytes;
        while (true) {
          // One outstanding DataRow bounds overshoot even when the next value
          // consumes the byte budget. A row is the smallest unit pg decodes.
          const batch = new Promise<{ values: Row[]; fields: readonly { name: string }[] }>(
            (resolve, reject) => {
              cursor.read(1, (error, values, result) => {
                if (error) reject(error);
                else {
                  receivedRows += values.length;
                  if (values.length > 1) reject(new Error("Unexpected PostgreSQL batch size"));
                  else resolve({ values, fields: result?.fields ?? [] });
                }
              });
            },
          );
          const {
            values: [row],
            fields,
          } = await Promise.race([abort.promise, batch]);
          if (!columns) {
            columns = fields.map(({ name }, id) => ({ id, heading: name }));
            remaining -= columns.reduce((bytes, { heading }) => bytes + utf8Size(heading), 0);
            if (remaining < 0) {
              columns = [];
              break;
            }
          }
          if (!row) break;
          const cells = row.map((value) => ({
            value: value ?? "NULL",
            sources: ["private"] as const,
          }));
          remaining -= cells.reduce((bytes, { value }) => bytes + utf8Size(value), 0);
          if (driverRows === maxRows || remaining < 0) break;
          rows.push({ id: driverRows++, cells });
        }

        await Promise.race([abort.promise, cursor.close()]);
        const lookaheadRows = receivedRows - driverRows;
        return {
          columns,
          rows,
          ...((lookaheadRows || remaining < 0) && { truncated: true as const }),
        };
      } catch (error) {
        if (!submitted && channel?.reason === "DB_UNREACHABLE") {
          throw new DbExecutionFailure("notSent", "DB_UNREACHABLE");
        }
        throw failure(error, submitted);
      } finally {
        clearTimeout(timer);
        socket.destroy();
        try {
          if (interrupted) await channel?.cancel();
          await disconnected;
          if (receivedRows > 0) onRead?.({ driverRows, lookaheadRows: receivedRows - driverRows });
        } finally {
          channel?.release();
          active.delete(interrupt);
          finished.resolve();
        }
      }
    },
    async close() {
      closed = true;
      for (const interrupt of active.keys()) interrupt();
      await Promise.all(active.values());
    },
  };
}
