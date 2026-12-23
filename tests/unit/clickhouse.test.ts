import { createServer, type RequestListener } from "node:http";
import { once } from "node:events";
import { expect, test, vi } from "vitest";
import { clickhouse } from "../../src/host/db/clickhouse";
import { leakSites } from "../fixtures/leaks";

const limits = { maxRows: 3, maxBytes: 1000, timeoutMs: 2000 };
const format = "JSONCompactEachRowWithNames";
const sql = "SELECT 9007199254740993, 1 /* approved */";
const username = "fixture-sd-reader";
const password = "synthetic-marker";
const basic = Buffer.from(username + ":" + password).toString("base64");
const markers = [username, password, basic];

async function fixture(handler: RequestListener, observe?: Parameters<typeof clickhouse>[2]) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  const instance = clickhouse(
    {
      id: "db:1",
      target: {
        engine: "clickhouse",
        serverId: "test",
        database: "shop",
        service: "clickhouse",
        port: 8123,
      },
      endpoint: { host: "127.0.0.1", port: address.port },
    },
    { username, password },
    observe,
  );
  return {
    instance,
    async close() {
      await instance.close?.();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("clickhouse reader permissions and streamed result", async () => {
  const request = vi.fn();
  const observe = vi.fn();
  const f = await fixture((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (part: Buffer) => parts.push(part));
    req.on("end", () => {
      request(req.url, req.headers, Buffer.concat(parts).toString());
      res.setHeader("X-ClickHouse-Format", format);
      if (request.mock.calls.length === 1) {
        res.end(
          '["same","same"]\n[9007199254740993,null]\n["2","b"]\n["3","c"]\n["4","d"]\n["5","TAIL"]\n',
        );
      } else if (request.mock.calls.length === 2) {
        res.write('["first"]\n["1"]\n');
        setImmediate(() => res.end(`Code: 153. DB::Exception: ${markers.join(" ")}\n`));
      } else {
        res.setHeader("X-ClickHouse-Exception-Code", "497");
        res.writeHead(500);
        res.end(`Code: 497. DB::Exception: ${markers.join(" ")}`);
      }
    });
  }, observe);
  const diagnostics = (["debug", "error", "info", "log", "trace", "warn"] as const).map((name) =>
    vi.spyOn(console, name).mockImplementation(() => {}),
  );
  try {
    const inspect = async (query: string) => {
      const report = await f.instance.execute(query, limits).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      const [url] = request.mock.lastCall ?? [];
      const sites = { url, diagnostics: diagnostics.map(({ mock }) => mock.calls), report };
      expect(leakSites(sites, markers)).toEqual([]);
      return report;
    };
    expect(
      leakSites({ url: username, diagnostics: password, report: new Error(basic) }, markers),
    ).toEqual(["url", "diagnostics", "report"]);
    const reply = await inspect(sql);
    if (!("value" in reply)) throw new Error("Expected successful query");
    const result = reply.value;
    expect(result.columns).toEqual([
      { id: 0, heading: "same" },
      { id: 1, heading: "same" },
    ]);
    expect(result.rows[0]?.cells.map(({ value }) => value)).toEqual(["9007199254740993", "NULL"]);
    expect([result.rows.length, result.truncated]).toEqual([3, true]);
    expect(observe).toHaveBeenCalledExactlyOnceWith({ driverRows: 3, lookaheadRows: 1 });
    const [, headers, submitted] = request.mock.calls[0]!;
    expect(headers.authorization === "Basic " + basic).toBe(true);
    expect(submitted).toBe(sql);

    expect(await inspect(sql)).toMatchObject({
      error: { status: "partial", code: "QUERY", message: "QUERY" },
    });
    expect(await inspect("INSERT INTO orders VALUES (4, 'ok')")).toMatchObject({
      error: { status: "error", code: "PERMISSION", message: "PERMISSION" },
    });
    expect(request.mock.calls[2]?.[2]).toBe("INSERT INTO orders VALUES (4, 'ok')");
  } finally {
    for (const diagnostic of diagnostics) diagnostic.mockRestore();
    await f.close();
  }
});

test("closes a request that is still streaming when the driver is revoked", async () => {
  const received = Promise.withResolvers<void>();
  const socketClosed = Promise.withResolvers<void>();
  const f = await fixture((_req, res) => {
    res.socket?.once("close", () => socketClosed.resolve());
    res.setHeader("X-ClickHouse-Format", format);
    res.write('["first"]\n');
    received.resolve();
  });
  try {
    const result = expect(f.instance.execute(sql, limits)).rejects.toMatchObject({
      status: "unknown",
      code: "TUNNEL",
    });
    await received.promise;
    await f.instance.close?.();
    await result;
    await socketClosed.promise;
  } finally {
    await f.close();
  }
});

test("rejects an HTTP redirect without another request", async () => {
  const requests = vi.fn();
  const f = await fixture((req, res) => {
    requests(req.url);
    res.writeHead(307, { Location: "/different-route" }).end();
  });
  try {
    await expect(f.instance.execute(sql, limits)).rejects.toMatchObject({
      status: "unknown",
      code: "TUNNEL",
    });
    expect(requests).toHaveBeenCalledTimes(1);
  } finally {
    await f.close();
  }
});

test("distinguishes a query exception from a failed login", async () => {
  let attempts = 0;
  const f = await fixture((_req, res) => {
    if (attempts++ === 0) {
      res.setHeader("X-ClickHouse-Query-Id", "submitted");
      res.setHeader("X-ClickHouse-Exception-Code", "192");
      res.writeHead(403).end();
    } else {
      res.setHeader("X-ClickHouse-Exception-Code", "516");
      res.writeHead(403).end();
    }
  });
  try {
    await expect(f.instance.execute("SHOW CREATE USER no_such_user", limits)).rejects.toMatchObject(
      {
        status: "error",
        code: "QUERY",
      },
    );
    await expect(f.instance.execute(sql, limits)).rejects.toMatchObject({
      status: "notSent",
      code: "AUTH",
    });
    expect(attempts).toBe(2);
  } finally {
    await f.close();
  }
});

test("requires names for a declared table and accepts an empty answer without a format", async () => {
  let attempts = 0;
  const f = await fixture((_req, res) => {
    const declared = [format, "JSONCompactStringsEachRowWithNames", format][attempts++];
    if (declared) res.setHeader("X-ClickHouse-Format", declared);
    res.end(attempts === 3 ? '["heading"]\n' : undefined);
  });
  try {
    await expect(f.instance.execute(sql, limits)).rejects.toMatchObject({
      status: "unknown",
      code: "QUERY",
    });
    await expect(f.instance.execute(sql, limits)).rejects.toMatchObject({
      status: "unknown",
      code: "QUERY",
    });
    expect(await f.instance.execute(sql, limits)).toEqual({
      columns: [{ id: 0, heading: "heading" }],
      rows: [],
    });
    expect(await f.instance.execute(sql, limits)).toEqual({ columns: [], rows: [] });
  } finally {
    await f.close();
  }
});

test("limits cells for a zero-byte table before materializing more rows", async () => {
  const row = JSON.stringify(Array<string>(256).fill("")) + "\n";
  const observe = vi.fn();
  const f = await fixture((_req, res) => {
    res.setHeader("X-ClickHouse-Format", format);
    res.end(row.repeat(513));
  }, observe);
  try {
    const result = await f.instance.execute(sql, { ...limits, maxRows: 1000 });
    expect(result.columns.length).toBe(256);
    expect(result.rows.length).toBe(390);
    expect(result.truncated).toBe(true);
    expect(observe).toHaveBeenCalledExactlyOnceWith({ driverRows: 390, lookaheadRows: 1 });
  } finally {
    await f.close();
  }
});

test("times out after a row without submitting the query again", async () => {
  const requests = vi.fn();
  const observe = vi.fn();
  const closed = Promise.withResolvers<void>();
  const f = await fixture((req, res) => {
    requests(req.url);
    res.socket?.once("close", () => closed.resolve());
    res.setHeader("X-ClickHouse-Format", format);
    res.write('["v"]\n[1]\n');
  }, observe);
  try {
    await expect(f.instance.execute(sql, { ...limits, timeoutMs: 500 })).rejects.toMatchObject({
      status: "partial",
      code: "TUNNEL",
    });
    await closed.promise;
    expect(requests).toHaveBeenCalledTimes(1);
    expect(observe).toHaveBeenCalledExactlyOnceWith({ driverRows: 1, lookaheadRows: 0 });
    expect(
      new URL(requests.mock.calls[0]?.[0], "http://127.0.0.1").searchParams.has(
        "max_execution_time",
      ),
    ).toBe(false);
    expect(
      new URL(requests.mock.calls[0]?.[0], "http://127.0.0.1").searchParams.has(
        "cancel_http_readonly_queries_on_client_close",
      ),
    ).toBe(false);
  } finally {
    await f.close();
  }
});
