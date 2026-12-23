import { createClient, ClickHouseLogLevel } from "@clickhouse/client";
import { Agent } from "node:http";
import { Socket } from "node:net";
import type { Readable } from "node:stream";
import type { DbConnection } from "../../application/db/connections";
import { DbExecutionFailure, type DbDriver, type QueryResult } from "../../application/db/driver";
import { resultCellLimit } from "../../application/results";
import { utf8Size } from "../../domain/disclosure";
import { trackHttpChannel } from "../ssh/tunnel";

const format = "JSONCompactEachRowWithNames";
const maxRecordBytes = 1024 * 1024;
type ReadStats = { readonly driverRows: number; readonly lookaheadRows: number };

class InvalidResponse extends Error {}

async function* records(stream: Readable) {
  let pending = Buffer.alloc(0);
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      const segment = chunk.subarray(start, end);
      if (pending.length + segment.length > maxRecordBytes) throw new InvalidResponse();
      if (newline < 0) {
        pending = Buffer.concat([pending, segment]);
        break;
      }
      yield new TextDecoder("utf-8", { fatal: true }).decode(
        pending.length ? Buffer.concat([pending, segment]) : segment,
      );
      pending = Buffer.alloc(0);
      start = newline + 1;
    }
  }
  if (pending.length) throw new InvalidResponse();
}

// Node preserves the original source of JSON number tokens via the reviver.
const json = JSON as typeof JSON & { rawJSON(source: string): object };

function parseRecord(line: string): unknown[] {
  try {
    const values: unknown = JSON.parse(
      line,
      (_key: string, value: unknown, context?: { source: string }) => {
        if (typeof value !== "number") return value;
        if (!context) throw new InvalidResponse();
        return json.rawJSON(context.source);
      },
    );
    if (Array.isArray(values)) return values;
  } catch {
    // An HTTP 200 can include a ClickHouse exception inside the body.
  }
  throw new InvalidResponse();
}

function cellText(value: unknown): string {
  if (value === null) return "NULL";
  return typeof value === "string" ? value : JSON.stringify(value);
}

export function clickhouse(
  connection: DbConnection,
  credentials: { readonly username: string; readonly password: string },
  onRead?: (stats: ReadStats) => void,
): DbDriver {
  const active = new Map<AbortController, Promise<void>>();
  let closed = false;

  return {
    async execute(sql, { maxRows, maxBytes, timeoutMs }) {
      if (closed) throw new DbExecutionFailure("notSent", "TUNNEL");

      const abort = new AbortController();
      const finished = Promise.withResolvers<void>();
      active.set(abort, finished.promise);
      const timer = setTimeout(() => abort.abort(), timeoutMs);
      const agent = new Agent({ keepAlive: false, maxSockets: 1 });
      abort.signal.addEventListener("abort", () => agent.destroy(), { once: true });
      let connected = false;
      let disconnected: Promise<void> | undefined;
      let channel: ReturnType<typeof trackHttpChannel>;
      agent.createConnection = (_options, callback) => {
        const socket = new Socket();
        try {
          channel = trackHttpChannel(connection.endpoint, socket);
        } catch {
          callback?.(new DbExecutionFailure("notSent", "TUNNEL"), socket);
          return undefined;
        }
        socket.once("connect", () => {
          connected = true;
        });
        disconnected = new Promise((resolve) => socket.once("close", () => resolve()));
        return socket.connect(connection.endpoint.port, "127.0.0.1");
      };
      let client: ReturnType<typeof createClient> | undefined;
      let stream: Readable | undefined;
      let observedRows = 0;
      const rows: QueryResult["rows"][number][] = [];
      let columns: QueryResult["columns"] | undefined;
      let remaining = maxBytes;
      let truncated = false;

      try {
        client = createClient({
          url: `http://127.0.0.1:${connection.endpoint.port}`,
          ...credentials,
          database: connection.target.database,
          application: "server-debugger",
          request_timeout: timeoutMs,
          http_agent: agent,
          keep_alive: { enabled: false },
          log: { level: ClickHouseLogLevel.OFF },
          http_headers: { "X-ClickHouse-Format": format },
        });
        const response = await client.exec({
          query: sql,
          ignore_error_response: true,
          abort_signal: abort.signal,
        });
        stream = response.stream;
        const status = response.http_status_code;
        const headers = response.response_headers;
        const code = headers["x-clickhouse-exception-code"];
        if ((code === "516" || code === "192") && !headers["x-clickhouse-query-id"]) {
          throw new DbExecutionFailure("notSent", "AUTH");
        }
        if (code === "497" || code === "164") throw new DbExecutionFailure("error", "PERMISSION");
        if (code) {
          throw new DbExecutionFailure("error", "QUERY");
        }
        if (status !== 200) throw new DbExecutionFailure("unknown", "TUNNEL");

        const responseFormat = headers["x-clickhouse-format"];
        if (responseFormat !== undefined && responseFormat !== format) throw new InvalidResponse();
        for await (const line of records(stream)) {
          if (abort.signal.aborted) throw new DbExecutionFailure("unknown", "TUNNEL");
          if (responseFormat !== format) throw new InvalidResponse();
          const values = parseRecord(line);
          if (!columns) {
            if (!values.every((value) => typeof value === "string") || values.length === 0) {
              throw new InvalidResponse();
            }
            remaining -= values.reduce((bytes, heading) => bytes + utf8Size(heading), 0);
            if (remaining < 0 || values.length > resultCellLimit) {
              columns = [];
              truncated = true;
              break;
            }
            columns = values.map((heading, id) => ({ id, heading }));
            continue;
          }
          if (values.length !== columns.length) throw new InvalidResponse();
          observedRows++;
          if (rows.length >= maxRows || (rows.length + 1) * values.length > resultCellLimit) {
            truncated = true;
            break;
          }
          const texts = values.map(cellText);
          remaining -= texts.reduce((bytes, value) => bytes + utf8Size(value), 0);
          if (remaining < 0) {
            truncated = true;
            break;
          }
          const cells = texts.map((value) => ({ value, sources: ["private"] as const }));
          rows.push({ id: rows.length, cells });
        }
        if (abort.signal.aborted) throw new DbExecutionFailure("unknown", "TUNNEL");
        if (responseFormat && !columns) throw new InvalidResponse();
        return { columns: columns ?? [], rows, ...(truncated && { truncated: true as const }) };
      } catch (error) {
        if (channel?.reason === "DB_UNREACHABLE") {
          throw new DbExecutionFailure("notSent", "DB_UNREACHABLE");
        }
        if (observedRows) {
          throw new DbExecutionFailure(
            "partial",
            error instanceof InvalidResponse ? "QUERY" : "TUNNEL",
          );
        }
        if (error instanceof DbExecutionFailure) throw error;
        if (error instanceof InvalidResponse) throw new DbExecutionFailure("unknown", "QUERY");
        throw new DbExecutionFailure(connected ? "unknown" : "notSent", "TUNNEL");
      } finally {
        clearTimeout(timer);
        stream?.destroy();
        agent.destroy();
        try {
          await client?.close();
          await disconnected;
          if (observedRows)
            onRead?.({ driverRows: rows.length, lookaheadRows: observedRows - rows.length });
        } finally {
          active.delete(abort);
          finished.resolve();
        }
      }
    },
    async close() {
      closed = true;
      for (const abort of active.keys()) abort.abort();
      await Promise.all(active.values());
    },
  };
}
