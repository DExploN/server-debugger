import { expect, test, vi } from "vitest";
import { postgres } from "../../src/host/db/postgres";

const pgMock = vi.hoisted(() => ({ failOnConstruct: false, oversizedBatch: false }));

vi.mock("pg", () => ({
  default: {
    Client: class {
      constructor() {
        if (pgMock.failOnConstruct) throw new Error("synthetic setup failure");
      }
      async connect() {}
      on() {}
      query<T>(cursor: T) {
        return cursor;
      }
      async end() {}
    },
    DatabaseError: class extends Error {},
  },
}));

vi.mock("pg-cursor", () => ({
  default: class {
    private rows = [["9223372036854775807", null, "last"]];

    read(_count: number, done: (error: null, rows: unknown[], result: unknown) => void) {
      done(null, pgMock.oversizedBatch ? [["first"], ["extra"]] : this.rows.splice(0, 1), {
        fields: [{ name: "same" }, { name: "same" }, { name: "end" }],
      });
    }

    async close() {}
  },
}));

function driver(observe?: Parameters<typeof postgres>[2]) {
  return postgres(
    {
      id: "db:1",
      target: {
        engine: "postgres",
        serverId: "test",
        database: "shop",
        service: "postgres",
        port: 5432,
      },
      endpoint: { host: "127.0.0.1", port: 32123 },
    },
    { username: "reader", password: "synthetic" },
    observe,
  );
}

test("settles a thrown constructor without an unhandled process rejection", async () => {
  pgMock.failOnConstruct = true;
  try {
    const instance = driver();
    await expect(
      instance.execute("SELECT 1", { maxRows: 2, maxBytes: 1000, timeoutMs: 500 }),
    ).rejects.toMatchObject({ status: "notSent", code: "TUNNEL" });
    await instance.close?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
  } finally {
    pgMock.failOnConstruct = false;
  }
});

test("preserves exact integers, NULL and the positions of duplicate headings", async () => {
  const result = await driver().execute("SELECT 1", { maxRows: 2, maxBytes: 1000, timeoutMs: 500 });
  expect(result.columns).toEqual([
    { id: 0, heading: "same" },
    { id: 1, heading: "same" },
    { id: 2, heading: "end" },
  ]);
  expect(result.rows.map(({ cells }) => cells.map(({ value }) => value))).toEqual([
    ["9223372036854775807", "NULL", "last"],
  ]);
});

test("counts all values in an unexpected batch before dropping the result", async () => {
  pgMock.oversizedBatch = true;
  const observe = vi.fn();
  try {
    await expect(
      driver(observe).execute("SELECT 1", { maxRows: 1, maxBytes: 1000, timeoutMs: 500 }),
    ).rejects.toMatchObject({ status: "unknown" });
    expect(observe).toHaveBeenCalledExactlyOnceWith({ driverRows: 0, lookaheadRows: 2 });
  } finally {
    pgMock.oversizedBatch = false;
  }
});
