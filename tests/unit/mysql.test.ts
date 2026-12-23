import { EventEmitter, once } from "node:events";
import { createServer, type Socket } from "node:net";
import { expect, test, vi } from "vitest";
import type { DbConnection } from "../../src/application/db/connections";
import { mysql } from "../../src/host/db/mysql";
import { createDbLogin } from "../../src/host/db/credentials";
import { createConnections } from "../../src/application/db/connections";
import { createSession } from "../../src/application/session";
import { sqlFixture } from "../fixtures/sql";

type SyntheticField = {
  type: string;
  string: (encoding?: string) => string | null;
  buffer: () => Buffer | null;
};
type Cast = (field: SyntheticField) => string | null;

const state = vi.hoisted(() => ({
  commands: [] as string[],
  emit: (_query: EventEmitter, _stream: Socket, _cast: Cast): void => {},
  loginError: null as Error | null,
}));

vi.mock("mysql2", () => ({
  default: {
    createConnection({ stream }: { stream: Socket }) {
      const client = new EventEmitter();
      return Object.assign(client, {
        connect(done: (error: Error | null) => void) {
          stream.once("connect", () => done(state.loginError));
        },
        query(input: string | { sql: string; typeCast: Cast }, done?: (error: null) => void) {
          state.commands.push(typeof input === "string" ? input : input.sql);
          const query = new EventEmitter();
          queueMicrotask(() => {
            if (done) done(null);
            else if (typeof input !== "string") state.emit(query, stream, input.typeCast);
          });
          return query;
        },
      });
    },
  },
}));

test("same port different databases", async () => {
  const server = { id: "server-1", alias: "test-prod" };
  const session = createSession([server], "fixture");
  const targets = (["mysql", "mariadb"] as const).map((engine) => ({
    serverId: server.id,
    engine,
    service: engine,
    port: 3306,
    database: "shop",
  }));
  const connections = createConnections(session, async (_scope, target) => ({
    endpoint: { host: "127.0.0.1", port: target.engine === "mysql" ? 33061 : 33062 },
    closed: false,
    async close() {},
  }));
  const connect = createDbLogin({
    session,
    connections,
    targets,
    drivers: { mysql, mariadb: mysql },
  });
  try {
    const [first, second] = await Promise.all(
      targets.map(async (target) => {
        const chatId = session.openChat(target.engine);
        session.setServers(chatId, [server.id]);
        const id = await connect({
          chatId,
          serverId: server.id,
          engine: target.engine,
          database: target.database,
          username: "reader",
          password: "synthetic",
        });
        return connections.connection(session.scope(chatId), id);
      }),
    );
    expect([first?.target.service, second?.target.service]).toEqual(["mysql", "mariadb"]);
    expect([first?.endpoint.port, second?.endpoint.port]).toEqual([33061, 33062]);
  } finally {
    await session.close();
  }
});

test.each(["mysql", "mariadb"] as const)(
  "reads positional values and drains after the first extra row for %s",
  async (engine) => {
    await withServer(async (connection) => {
      const observe = vi.fn();
      const driver = mysql(
        { ...connection, target: { ...connection.target, engine } },
        {
          username: "reader",
          password: "synthetic",
        },
        observe,
      );
      const discarded = {
        type: "STRING",
        string: vi.fn(() => "ignored"),
        buffer: vi.fn(() => null),
      };
      state.emit = (query, stream, cast) => {
        query.emit("fields", [{ name: "v" }, { name: "v" }]);
        query.emit("result", ["18446744073709551615", null]);
        query.emit("result", ["excess", null]);
        expect(stream.destroyed).toBe(false);
        query.emit("result", [cast(discarded), cast(discarded)]);
        query.emit("end");
      };
      const result = await driver.execute("SELECT values", {
        maxRows: 1,
        maxBytes: 100,
        timeoutMs: 500,
      });
      expect(state.commands).toEqual([
        engine === "mysql"
          ? "SET SESSION max_execution_time = 600"
          : "SET SESSION max_statement_time = 0.6",
        "SELECT values",
      ]);
      expect(result.columns).toEqual([
        { id: 0, heading: "v" },
        { id: 1, heading: "v" },
      ]);
      expect(result.rows.map(({ cells }) => cells.map(({ value }) => value))).toEqual([
        ["18446744073709551615", "NULL"],
      ]);
      expect(result.truncated).toBe(true);
      expect(discarded.string).not.toHaveBeenCalled();
      expect(discarded.buffer).toHaveBeenCalledTimes(2);
      expect(observe).toHaveBeenCalledExactlyOnceWith({ driverRows: 1, lookaheadRows: 1 });
      await driver.close?.();
    });
  },
);

test("rejects a server error after a row and sends no subsequent query", async () => {
  await withServer(async (connection) => {
    const driver = mysql(connection, { username: "reader", password: "synthetic" });
    state.emit = (query) => {
      query.emit("fields", [{ name: "v" }]);
      query.emit("result", ["partial"]);
      query.emit("result", ["lookahead"]);
      query.emit(
        "error",
        Object.assign(new Error("server text"), { errno: 1054, sqlState: "42S22" }),
      );
      query.emit("end");
    };
    await expect(
      driver.execute("SELECT values", { maxRows: 1, maxBytes: 100, timeoutMs: 500 }),
    ).rejects.toMatchObject({ status: "error", code: "QUERY", message: "QUERY" });
    await driver.close?.();
    await expect(
      driver.execute("SELECT another", { maxRows: 2, maxBytes: 100, timeoutMs: 500 }),
    ).rejects.toMatchObject({ status: "notSent", code: "TUNNEL" });
    expect(state.commands).toEqual(["SET SESSION max_execution_time = 600", "SELECT values"]);
  });
});

test("disconnect after lookahead leaves an unresolved write and blocks another connection", async () => {
  await withServer(async (transport) => {
    const f = await sqlFixture((connection, credentials) => {
      const driver = mysql(
        { ...connection, endpoint: transport.endpoint, target: transport.target },
        credentials,
      );
      return {
        ...driver,
        execute: (sql, limits) => driver.execute(sql, { ...limits, maxRows: 1 }),
      };
    });
    const opened = Promise.withResolvers<Socket>();
    state.emit = (query, socket) => {
      query.emit("fields", [{ name: "v" }]);
      query.emit("result", ["first"]);
      query.emit("result", ["lookahead"]);
      opened.resolve(socket);
    };
    const sql = "SELECT values";
    const connectionId = await f.connectDb(f.login);
    const pending = f.plugin(f.owner, "truncated", { connectionId, sql });
    f.approval.decide((await f.prompt(0)).id, { kind: "allow" });
    const socket = await opened.promise;
    const alternate = await f.connectDb(f.login);
    const next = f.plugin(f.owner, "next", { connectionId: alternate, sql });
    f.approval.decide((await f.prompt(1)).id, { kind: "allow" });

    socket.destroy();
    expect(await pending).toEqual({ status: "unknown", reason: "TUNNEL" });
    expect(await next).toEqual({ status: "denied" });
    expect(await f.audit.unresolved()).toHaveLength(1);
    expect(await f.audit.entries({})).toMatchObject([{ status: "unknown" }]);
    expect(state.commands).toEqual(["SET SESSION max_execution_time = 10100", sql]);
  });
});

test.each([1044, 1142, 1143, 1227, 1370])(
  "classifies server permission refusal %s",
  async (errno) => {
    await withServer(async (connection) => {
      const driver = mysql(connection, { username: "reader", password: "synthetic" });
      state.emit = (query) =>
        query.emit("error", Object.assign(new Error("denied"), { errno, sqlState: "42000" }));
      await expect(
        driver.execute("DO 1", { maxRows: 1, maxBytes: 100, timeoutMs: 500 }),
      ).rejects.toMatchObject({ status: "error", code: "PERMISSION" });
    });
  },
);

test.each([
  [1698, "AUTH"],
  [1064, "QUERY"],
] as const)("classifies before submission %s", async (errno, code) => {
  await withServer(async (connection) => {
    const driver = mysql(connection, { username: "reader", password: "synthetic" });
    state.loginError = Object.assign(new Error("refused"), { errno, sqlState: "42000" });
    try {
      await expect(
        driver.execute("DO 1", { maxRows: 1, maxBytes: 100, timeoutMs: 500 }),
      ).rejects.toMatchObject({ status: "notSent", code });
      expect(state.commands).toEqual([]);
    } finally {
      state.loginError = null;
    }
  });
});

async function withServer(test: (connection: DbConnection) => Promise<void>) {
  state.commands.length = 0;
  const server = createServer((socket) => socket.resume());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test listener");
    await test({
      id: "db:1",
      target: {
        engine: "mysql",
        serverId: "server-1",
        service: "mysql",
        port: 3306,
        database: "shop",
      },
      endpoint: { host: "127.0.0.1", port: address.port },
    });
  } finally {
    const closed = once(server, "close");
    server.close();
    await closed;
  }
}
