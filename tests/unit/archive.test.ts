import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deepEqual, equal, throws } from "node:assert/strict";
import { test } from "vitest";
import { archiveLimits } from "../../src/contracts/audit";
import { createArchiveLog } from "../../src/application/archive";
import { archiveFiles } from "../../src/host/audit/archive-files";
import { formatArchive, readArchive } from "../../src/host/audit/archive-format";
import { archiveEntries } from "../fixtures/archive";

const encode = (text: string) => new TextEncoder().encode(text);
const lines = (rows: readonly unknown[]) =>
  encode(rows.map((row) => JSON.stringify(row)).join("\n") + "\n");

test("export ignores search and replay never executes", async () => {
  const live = archiveEntries("live");
  const archived = archiveEntries("archive");
  let next = 0;
  const log = createArchiveLog(
    async () => live,
    () => String(++next),
    readArchive,
    formatArchive,
  );
  const owner = {};
  const prod = { chatId: "A", serverId: "prod", search: "missing", step: 1 };
  const liveSource = { kind: "live" } as const;
  const first = await log.exportLog(owner, liveSource, prod);
  const stage = await log.exportLog(owner, liveSource, { serverId: "stage" });
  const imported = log.load(owner, lines(archived));
  const archiveSource = { kind: "archive", id: imported.id } as const;
  const second = await log.exportLog(owner, archiveSource, prod);
  deepEqual(
    readArchive(first.bytes).entries.map((row) => row.seq),
    [1, 2, 4],
  );
  deepEqual(
    readArchive(stage.bytes).entries.map((row) => row.seq),
    [3, 5],
  );
  deepEqual(
    readArchive(second.bytes).entries.map((row) => row.seq),
    [1, 2, 4],
  );
  equal(second.name, "server-debugger-archive-chat-A-server-prod.jsonl");
  equal(new TextDecoder().decode(second.bytes).includes("LIVE_ONLY"), false);
  deepEqual(await log.exportLog(owner, liveSource, prod), first);
  await log.exportLog({}, archiveSource, {}).then(
    () => {
      throw new Error("foreign archive");
    },
    () => {},
  );
  throws(() => log.load(owner, encode("invalid")));
  throws(() => log.load(owner, lines([{ ...archived[0], completedAt: "2026-02-30T00:00:00Z" }])));
  throws(() => log.load(owner, lines([{ ...archived[0], at: "2026-02-30T00:00:00Z" }])));
  deepEqual(await log.exportLog(owner, archiveSource, prod), second);
  log.release(owner);
  await log.exportLog(owner, archiveSource, {}).then(
    () => {
      throw new Error("released archive");
    },
    () => {},
  );
});

test("accepts exactly the import byte and line limits", () => {
  const [row] = archiveEntries("archive");
  const input = Array.from({ length: archiveLimits.maxLines }, (_, index) => ({
    ...row!,
    seq: index + 1,
  }));
  const raw = new TextDecoder().decode(lines(input));
  const padding = " ".repeat(archiveLimits.maxBytes - encode(raw).length);
  const exact = encode(padding + raw);
  equal(exact.length, archiveLimits.maxBytes);
  equal(readArchive(exact).entries.length, archiveLimits.maxLines);
  throws(() => readArchive(encode(" " + padding + raw)), /Invalid JSONL/);
  throws(() => readArchive(lines([...input, { ...row!, seq: input.length + 1 }])), /Invalid JSONL/);
});

test("validates every record and preserves useful legacy rows without SQL results", () => {
  const base = {
    at: "2026-12-23T08:21:10.000Z",
    chatId: "A",
    chat: "Chat A",
    target: "shop-db",
    operation: 1,
  };
  const command = { ...base, type: "command", text: "SELECT 42" };
  const result = { ...base, type: "result", text: "SECRET" };
  const archive = readArchive(lines([{ ...base, type: "agent", text: "note" }, command, result]));
  equal(archive.session, "legacy-" + Date.parse(base.at));
  equal(archive.approximateOrder, true);
  equal(archive.entries[0]?.seq, 2);
  equal(archive.entries[0]?.type, "SQL");
  equal(JSON.stringify(archive).includes("SECRET"), false);
  const modern = archiveEntries("archive");
  for (const bytes of [
    lines([command, { ...result, operation: 2 }]),
    lines([command, { ...result, target: "other" }]),
    lines([command, { ...result, chatId: "B" }]),
    lines([command]),
    lines([modern[0], modern[0]]),
    lines([modern[0], { ...modern[1], session: "other" }]),
    lines([{ ...modern[0], at: "yesterday" }]),
    lines([{ ...modern[0], version: 2 }]),
    lines([{ ...modern[0], rawInput: "SECRET" }]),
    new Uint8Array([255]),
    encode(JSON.stringify(modern[0]) + '\n{"SECRET"'),
  ]) {
    throws(
      () => readArchive(bytes),
      (error: Error) => !error.message.includes("SECRET"),
    );
  }
  const mock = readArchive(
    lines([
      {
        ...base,
        type: "SFTP",
        text: "changed",
        output: "old output",
      },
    ]),
  );
  equal(mock.entries[0]?.type, "SFTP");
});

test("confusable scopes keep separate files", async () => {
  const profile = await mkdtemp(join(tmpdir(), "sd-archive-"));
  try {
    const [first, second, third] = archiveEntries("live");
    const prefix = "a".repeat(60);
    const entries = [
      { ...first!, target: "all" },
      { ...second!, target: prefix + "1" },
      { ...third!, target: prefix + "2" },
    ];
    const log = createArchiveLog(
      async () => entries,
      () => "id",
      readArchive,
      formatArchive,
    );
    const files = archiveFiles(profile);
    const owner = {};
    const source = { kind: "live" } as const;
    const names: string[] = [];
    for (const target of [undefined, ...entries.map((row) => row.target)]) {
      const file = await log.exportLog(owner, source, target ? { serverId: target } : {});
      names.push(await files.write(file, () => true));
    }
    equal(new Set(names).size, 4);
    const results = await Promise.all(
      names.map(async (name) =>
        readArchive(await readFile(join(files.root, name))).entries.map((row) => row.seq),
      ),
    );
    deepEqual(results, [[1, 2, 3], [1], [2], [3]]);
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});
