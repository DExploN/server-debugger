import {
  appendFile,
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, test as base } from "vitest";
import type { AuditOptions } from "../../src/application/audit-types";
import { createResults } from "../../src/application/results";
import { createSession, type Scope } from "../../src/application/session";
import type { Table } from "../../src/contracts/results";
import type { Action, Plan } from "../../src/domain/action";
import { openAudit } from "../../src/host/audit/jsonl";
import { leakSites } from "../fixtures/leaks";
import { prod, stage, targets } from "../fixtures/session";

const now = Date.parse("2026-12-23T08:21:10.000Z");
const publicText = (value: string) => ({ value, sources: ["public"] as const });

const ssh: Action = {
  kind: "ssh",
  targetIds: [prod.id],
  resources: [],
  command: { kind: "text", text: "hostname" },
};

const source = { kind: "file", targetId: stage.id, path: "/fixture/data", access: "read" } as const;
const sftp: Action = {
  kind: "sftp",
  targetIds: [stage.id],
  resources: [source],
  source,
};

const sql: Action = {
  kind: "sql",
  targetIds: [prod.id],
  resources: [{ kind: "database", targetId: prod.id, connectionId: "fixture-db" }],
  connectionId: "fixture-db",
  text: "SELECT value FROM fixture",
};

const table: Table = {
  columns: [{ id: 1, heading: "HEADER_PASSWORD" }],
  rows: [
    { id: 1, cells: [{ value: "PRIVATE_ROW_SELECTED", sources: ["private"] }] },
    { id: 2, cells: [{ value: "PRIVATE_ROW_HIDDEN", sources: ["private"] }] },
  ],
};

function plan(
  scope: Scope,
  callId: string,
  action = ssh,
  delivery: Plan["delivery"] = "agent",
): Plan {
  return { scope, callId, utilityVersion: "1", action, delivery, effect: "read" };
}

type AuditDetails = ReturnType<AuditOptions["describe"]>;

function describe({ action }: Plan, chat: string): AuditDetails {
  const { kind } = action;
  return {
    chat,
    target: action.targetIds[0] === stage.id ? stage.alias : prod.alias,
    ...(kind === "ssh" &&
      action.command.kind === "text" && { text: publicText(action.command.text) }),
    ...(kind === "sql" && { dbms: "postgres", database: "fixture", text: publicText(action.text) }),
    ...(kind === "sftp" && {
      paths: [action.source.path, ...(action.destination ? [action.destination.path] : [])].map(
        publicText,
      ),
    }),
  };
}

const test = base.extend<{ profile: string }>({
  profile: async ({ task: _task }, run) => {
    const profile = await mkdtemp(join(tmpdir(), "server-debugger-audit-"));
    try {
      await run(profile);
    } finally {
      await rm(profile, { recursive: true, force: true });
    }
  },
});

function fixture(profile: string, sessionId = "audit-first") {
  const session = createSession(targets, sessionId);
  const a = session.openChat("A");
  const b = session.openChat("B");
  session.setServers(a, [prod.id]);
  session.setServers(b, [stage.id]);
  const titles = new Map([
    [a, "A"],
    [b, "B"],
  ]);
  return {
    session,
    a: session.scope(a),
    b: session.scope(b),
    titles,
    file: (scope: Scope, serverId: string) =>
      join(profile, "logs", scope.sessionId, scope.chatId, serverId + ".jsonl"),
    open: (
      details?: (plan: Plan) => AuditDetails,
      maxValueBytes = 4096,
      maxJournalBytes?: number,
    ) =>
      openAudit(profile, {
        sessionId,
        now: () => now,
        maxValueBytes,
        ...(maxJournalBytes !== undefined && { maxJournalBytes }),
        describe: (input: Plan) =>
          details?.(input) ?? describe(input, titles.get(input.scope.chatId) ?? ""),
      }),
  };
}

test("dispatch order survives reversed completion", async ({ profile }) => {
  const { a, b, file, open } = fixture(profile);
  const audit = await open((input) => ({
    ...describe(input, input.scope === a ? "A" : "B"),
    ...(input.action.kind === "ssh" ? { stdin: publicText("permitted input") } : {}),
  }));
  const [query, transfer, command] = await Promise.all([
    audit.prepare(plan(a, "sql", sql, "private")),
    audit.prepare(plan(b, "sftp", sftp)),
    audit.prepare(plan(a, "ssh")),
  ]);
  const rawIntent = await readFile(file(a, prod.id), "utf8");
  expect(rawIntent.length).toBeGreaterThan(0);
  expect(await audit.entries({})).toEqual([]);
  expect([audit.sent(command), audit.sent(transfer), audit.sent(query)]).toEqual([1, 2, 3]);

  await audit.finish(query, { status: "ok", table });
  await audit.finish(transfer, { status: "ok" });
  await audit.finish(command, {
    status: "error",
    stdout: publicText("output"),
    stderr: publicText("problem"),
    code: 7,
  });

  const reopened = await open();
  const restored = await reopened.entries({});
  const rawFiles = await Promise.all([
    readFile(file(a, prod.id), "utf8"),
    readFile(file(b, stage.id), "utf8"),
  ]);
  expect(leakSites({ rawIntent, rawFiles, restored }, ["PRIVATE_ROW", "HEADER_PASSWORD"])).toEqual(
    [],
  );
  expect(rawFiles[0]).toContain(sql.text);
  expect(rawFiles[0]).not.toContain(source.path);
  expect(rawFiles[1]).toContain(source.path);
  expect(rawFiles[1]).not.toContain(sql.text);
  expect(restored.map(({ seq, type }) => [seq, type])).toEqual([
    [1, "SSH"],
    [2, "SFTP"],
    [3, "SQL"],
  ]);
  expect(restored[0]).toMatchObject({
    version: 1,
    session: a.sessionId,
    at: new Date(now).toISOString(),
    completedAt: new Date(now).toISOString(),
    chatId: a.chatId,
    chat: "A",
    target: prod.alias,
    text: "hostname",
    stdin: "permitted input",
    stdout: "output",
    stderr: "problem",
    code: 7,
    status: "error",
    truncated: false,
  });
  expect(restored[1]).toMatchObject({
    chatId: b.chatId,
    chat: "B",
    target: stage.alias,
    action: "read",
    paths: [source.path],
  });
  expect(restored[2]).toMatchObject({
    dbms: "postgres",
    database: "fixture",
    text: sql.text,
    mode: "private",
    rowCount: 2,
  });
  expect(await reopened.entries({ chatId: a.chatId, serverId: prod.id })).toEqual([
    restored[0],
    restored[2],
  ]);
  expect(await reopened.entries({ chatId: b.chatId })).toEqual([restored[1]]);
  expect(await reopened.entries({ chatId: b.chatId, serverId: prod.id })).toEqual([]);
  expect(await reopened.unresolved()).toEqual([]);
  expect(await reopened.entries({})).toEqual(restored);
  expect(leakSites({ restored }, [command.key, transfer.key, query.key])).toEqual([]);
});

test("rejecting a send consumes its number and leaves an unknown result distinct from cancellation", async ({
  profile,
}) => {
  const { a, b, session, open } = fixture(profile);
  const audit = await open();
  const rejected = await audit.prepare(plan(a, "rejected"));
  expect(audit.sent(rejected)).toBe(1);
  await audit.finish(rejected, { status: "notSent" });

  const disconnected = await audit.prepare(plan(a, "disconnected"));
  expect(audit.sent(disconnected)).toBe(2);
  await audit.finish(disconnected, { status: "unknown" });

  const cancelled = await audit.prepare(plan(b, "cancelled", sftp));
  await session.closeChat(b.chatId);
  expect(b.signal.revoked).toBe(true);
  await audit.finish(cancelled, { status: "notSent" });

  const later = await audit.prepare(plan(a, "partial"));
  expect(audit.sent(later)).toBe(3);
  await audit.finish(later, { status: "partial", stdout: publicText("first chunk") });

  const reopened = await open();
  const restored = await reopened.entries({});
  expect(restored.map(({ seq, status }) => [seq, status])).toEqual([
    [2, "unknown"],
    [3, "partial"],
  ]);
  expect(restored[1]).toMatchObject({ stdout: "first chunk" });
  expect(await reopened.lookup(rejected.key)).toMatchObject({ status: "notSent" });
});

test("failed intent write stops the executor before dispatch", async ({ profile }) => {
  const { a, file, open } = fixture(profile);
  const audit = await open();
  const parent = dirname(file(a, prod.id));
  await mkdir(parent, { recursive: true });
  await chmod(parent, 0o500);
  let starts = 0;
  try {
    await expect(
      (async () => {
        const intent = await audit.prepare(plan(a, "failed-prepare"));
        audit.sent(intent);
        starts++;
      })(),
    ).rejects.toMatchObject({ code: "AUDIT_IO" });
    expect(starts).toBe(0);
  } finally {
    await chmod(parent, 0o700);
  }
  expect(await (await open()).entries({})).toEqual([]);
});

test("finish I/O failure retains the live outcome and leaves a pending intent on disk", async ({
  profile,
}) => {
  const { a, b, file, open } = fixture(profile);
  const audit = await open();
  let starts = 0;
  const start = () => {
    starts++;
    return { status: "ok", stdout: publicText("confirmed") } as const;
  };
  const intent = await audit.prepare(plan(a, "finish-failure"));
  expect(audit.sent(intent)).toBe(1);
  const reply = start();
  const path = file(a, prod.id);
  await chmod(path, 0o400);
  await chmod(dirname(path), 0o500);
  try {
    await expect(audit.finish(intent, reply)).rejects.toMatchObject({ code: "AUDIT_IO" });
    expect(await audit.entries({})).toMatchObject([{ seq: 1, status: "ok", stdout: "confirmed" }]);
    await expect(
      (async () => {
        const next = await audit.prepare(plan(b, "after-failure", sftp));
        audit.sent(next);
        start();
      })(),
    ).rejects.toMatchObject({ code: "AUDIT_IO" });
    expect(starts).toBe(1);
  } finally {
    await chmod(dirname(path), 0o700);
    await chmod(path, 0o600);
  }

  const nextSession = await fixture(profile, "audit-reopened").open();
  expect(await nextSession.unresolved()).toMatchObject([{ key: intent.key }]);
  expect(await nextSession.lookup(intent.key)).toMatchObject({ kind: "intent", key: intent.key });
  expect(await nextSession.entries({})).toEqual([]);
  expect(await readFile(path, "utf8")).not.toContain("confirmed");
});

test("machine IDs preserve file partitions through renaming and recovery from a torn tail", async ({
  profile,
}) => {
  const { a, b, file, open, titles } = fixture(profile);
  const audit = await open();
  const first = await audit.prepare(plan(a, "before-rename"));
  audit.sent(first);
  await audit.finish(first, { status: "ok", stdout: publicText("old record") });

  const preparedOnly = await audit.prepare(plan(b, "prepared-only", sftp));
  const path = file(a, prod.id);
  const untouched = await readFile(file(b, stage.id), "utf8");
  await appendFile(path, '{"version":1,"torn":');
  titles.set(a.chatId, "../A renamed");

  const reopened = await open();
  expect(await reopened.entries({})).toMatchObject([{ seq: 1, chat: "A" }]);
  expect(await reopened.unresolved()).toMatchObject([{ key: preparedOnly.key }]);
  const renamed = await reopened.prepare(plan(a, "after-rename"));
  expect(reopened.sent(renamed)).toBe(2);
  await reopened.finish(renamed, { status: "ok" });

  expect(await readdir(dirname(path))).toEqual([prod.id + ".jsonl"]);
  expect(await readFile(file(b, stage.id), "utf8")).toBe(untouched);
  expect(await (await open()).entries({})).toMatchObject([
    { seq: 1, chatId: a.chatId, chat: "A" },
    { seq: 2, chatId: a.chatId, chat: "../A renamed" },
  ]);

  const later = await fixture(profile, "another-session").open();
  expect(await later.entries({})).toEqual([]);
  expect(await later.lookup(first.key)).toMatchObject({ status: "ok" });
});

test("filesystem paths reject invalid machine IDs", async ({ profile }) => {
  const { a, file, open } = fixture(profile);
  const audit = await open();
  const path = file(a, prod.id);
  const invalidId = "../../unrelated";
  const outside = file(a, invalidId);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(outside, "");

  await expect(
    audit.prepare(plan(a, "invalid-id", { ...ssh, targetIds: [invalidId] })),
  ).rejects.toBeDefined();
  expect(await readFile(outside, "utf8")).toBe("");
});

test("the journal byte limit covers every session and preserves existing files", async ({
  profile,
}) => {
  const first = fixture(profile);
  const second = fixture(profile, "audit-second");
  const partitions = [first, second];
  for (const partition of partitions) {
    const audit = await partition.open();
    const intent = await audit.prepare(plan(partition.a, "saved"));
    audit.sent(intent);
    await audit.finish(intent, { status: "ok", stdout: publicText("сохранено") });
  }

  const paths = partitions.map(({ a, file }) => file(a, prod.id));
  const read = () => Promise.all(paths.map((path) => readFile(path)));
  const saved = await read();
  const limit = saved.reduce((bytes, content) => bytes + content.length, 0);

  const exact = await first.open(undefined, 4096, limit);
  expect(await exact.entries({})).toMatchObject([{ seq: 1, stdout: "сохранено" }]);
  await expect(exact.prepare(plan(first.b, "over-limit", sftp))).rejects.toMatchObject({
    code: "AUDIT_IO",
  });
  await expect(first.open(undefined, 4096, limit - 1)).rejects.toMatchObject({ code: "AUDIT_IO" });

  expect(await read()).toEqual(saved);
  expect(await readdir(dirname(dirname(first.file(first.a, prod.id))))).toEqual([first.a.chatId]);
  const reopened = await second.open(undefined, 4096, limit);
  expect(await reopened.entries({})).toMatchObject([{ seq: 1, stdout: "сохранено" }]);
});

test("opening a journal with an extra private field fails safely", async ({ profile }) => {
  const { a, file, open } = fixture(profile);
  const audit = await open();
  const intent = await audit.prepare(plan(a, "saved"));
  audit.sent(intent);
  await audit.finish(intent, { status: "ok", stdout: publicText("visible") });
  expect(await (await open()).entries({})).toMatchObject([{ seq: 1, stdout: "visible" }]);

  const path = file(a, prod.id);
  const marker = "PRIVATE_RESTORED_FIELD";
  const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
  const final = JSON.parse(lines.pop() ?? "") as { kind: string; entry: Record<string, unknown> };
  expect(final.kind).toBe("final");
  final.entry.extra = { value: marker };
  const modified = [...lines, JSON.stringify(final), ""].join("\n");
  await writeFile(path, modified);

  const error = await open().then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(leakSites({ error }, [marker])).toEqual([]);
  expect(error).toMatchObject({ code: "AUDIT_IO" });
  expect((await readFile(path, "utf8")) === modified).toBe(true);
});

test.for(["intent", "final"] as const)(
  "opening rejects a duplicate %s line",
  async (kind, { profile }) => {
    const { a, file, open } = fixture(profile);
    const audit = await open();
    const intent = await audit.prepare(plan(a, "saved"));
    audit.sent(intent);
    await audit.finish(intent, { status: "ok" });
    expect(await (await open()).entries({})).toMatchObject([{ seq: 1 }]);

    const path = file(a, prod.id);
    const [intentLine, finalLine, tail] = (await readFile(path, "utf8")).split("\n");
    expect(tail).toBe("");
    expect(intentLine).toBeTruthy();
    expect(finalLine).toBeTruthy();
    const lines =
      kind === "intent" ? [intentLine, intentLine, finalLine] : [intentLine, finalLine, finalLine];
    const repeated = [...lines, ""].join("\n");
    await writeFile(path, repeated);
    await expect(open()).rejects.toMatchObject({ code: "AUDIT_IO" });
    expect(await readFile(path, "utf8")).toBe(repeated);
  },
);

test("opening rejects duplicate sequence numbers across journals in one session", async ({
  profile,
}) => {
  const otherProfile = join(profile, "second-profile");
  await mkdir(otherProfile, { mode: 0o700 });
  const key = new Uint8Array(32).fill(1);
  for (const root of [profile, otherProfile]) {
    await writeFile(join(root, ".audit-key"), key, { mode: 0o600 });
  }

  const first = fixture(profile);
  const second = fixture(otherProfile);
  const primary = await first.open();
  const secondary = await second.open();
  const command = await primary.prepare(plan(first.a, "command"));
  const transfer = await secondary.prepare(plan(second.b, "transfer", sftp));
  expect([primary.sent(command), secondary.sent(transfer)]).toEqual([1, 1]);
  await primary.finish(command, { status: "ok" });
  await secondary.finish(transfer, { status: "ok" });
  expect(await (await first.open()).entries({})).toMatchObject([{ type: "SSH", seq: 1 }]);
  expect(await (await second.open()).entries({})).toMatchObject([{ type: "SFTP", seq: 1 }]);

  const original = first.file(first.a, prod.id);
  const transferred = first.file(first.b, stage.id);
  const source = second.file(second.b, stage.id);
  const saved = await readFile(original);
  await mkdir(dirname(transferred), { mode: 0o700 });
  await copyFile(source, transferred);
  await expect(first.open()).rejects.toMatchObject({ code: "AUDIT_IO" });
  expect(await readFile(original)).toEqual(saved);
  expect(await readFile(transferred)).toEqual(await readFile(source));
});

test("opening rejects a journal after replacing its audit key", async ({ profile }) => {
  const { a, file, open } = fixture(profile);
  const keyFile = join(profile, ".audit-key");
  const key = new Uint8Array(32).fill(1);
  await writeFile(keyFile, key, { mode: 0o600 });
  const audit = await open();
  const intent = await audit.prepare(plan(a, "saved"));
  audit.sent(intent);
  await audit.finish(intent, { status: "ok" });
  expect(await (await open()).entries({})).toMatchObject([{ seq: 1 }]);

  const path = file(a, prod.id);
  const saved = await readFile(path);
  await writeFile(keyFile, new Uint8Array(32).fill(2));
  await expect(open()).rejects.toMatchObject({ code: "AUDIT_IO" });
  expect(await readFile(path)).toEqual(saved);
  await writeFile(keyFile, key);
  expect(await (await open()).entries({})).toMatchObject([{ seq: 1 }]);
});

test("filesystem paths reject a link outside the log tree", async ({ profile }) => {
  const { a, file, open } = fixture(profile);
  const audit = await open();
  const path = file(a, prod.id);
  const outside = join(profile, "unrelated.jsonl");
  await writeFile(outside, "untouched");
  await mkdir(dirname(path), { recursive: true });
  await symlink(outside, path);

  await expect(audit.prepare(plan(a, "linked-file"))).rejects.toBeDefined();
  expect(await readFile(outside, "utf8")).toBe("untouched");
});

test("mixed and unclassified fields are hidden before persistence", async ({ profile }) => {
  const { a, file, open } = fixture(profile);
  const audit = await open((input) => ({
    ...describe(input, "A"),
    headers: { value: "Authorization: PASSWORD; safe header", sources: ["public", "secret"] },
    args: { value: "--identity PRIVATE_KEY safe argument", sources: ["public", "secret"] },
    stdin: { value: "DSN_MARK safe stdin", sources: ["public", "secret"] },
  }));

  const hidden = await audit.prepare(plan(a, "hidden"));
  audit.sent(hidden);
  const error = await audit
    .finish(hidden, {
      status: "error",
      error: new Error("EXCEPTION_MARK"),
      stdout: { value: "STDOUT_SECRET safe stdout", sources: ["public", "secret"] },
      stderr: { value: "STDERR_PRIVATE safe stderr", sources: ["private"] },
    })
    .catch((error: unknown) => error);

  const restored = await (await open()).entries({});
  const rawFiles = await readFile(file(a, prod.id), "utf8");
  expect(
    leakSites({ error, rawFiles, restored }, [
      "PASSWORD",
      "PRIVATE_KEY",
      "DSN_MARK",
      "EXCEPTION_MARK",
      "STDOUT_SECRET",
      "STDERR_PRIVATE",
      "safe header",
      "safe argument",
      "safe stdin",
      "safe stdout",
      "safe stderr",
    ]),
  ).toEqual([]);
  expect(error).toBeUndefined();
  expect(restored).toMatchObject([{ seq: 1, status: "error" }]);
});

test("unclassified SSH and SQL text and SFTP paths stay out of the journal", async ({
  profile,
}) => {
  const { a, b, file, open } = fixture(profile);
  const audit = await open((input) => ({
    chat: input.scope === a ? "A" : "B",
    target: input.scope === a ? prod.alias : stage.alias,
  }));
  const hiddenSource = { ...source, path: "/fixture/UNCLASSIFIED_SFTP_PATH" };
  const operations = [
    plan(a, "ssh", { ...ssh, command: { kind: "text", text: "echo UNCLASSIFIED_SSH_TEXT" } }),
    plan(a, "sql", { ...sql, text: "SELECT 'UNCLASSIFIED_SQL_TEXT'" }),
    plan(b, "sftp", { ...sftp, source: hiddenSource, resources: [hiddenSource] }),
  ];
  for (const operation of operations) {
    const intent = await audit.prepare(operation);
    audit.sent(intent);
    await audit.finish(intent, { status: "ok" });
  }

  const restored = await (await open()).entries({});
  const rawFiles = await Promise.all([
    readFile(file(a, prod.id), "utf8"),
    readFile(file(b, stage.id), "utf8"),
  ]);
  expect(
    leakSites({ rawFiles, restored }, [
      "UNCLASSIFIED_SSH_TEXT",
      "UNCLASSIFIED_SQL_TEXT",
      "UNCLASSIFIED_SFTP_PATH",
    ]),
  ).toEqual([]);
  expect(restored.map(({ type }) => type)).toEqual(["SSH", "SQL", "SFTP"]);
});

test("public output truncates at the configured UTF-8 byte limit", async ({ profile }) => {
  const { a, file, open } = fixture(profile);
  const audit = await open(undefined, 8);
  const exact = await audit.prepare(plan(a, "exact"));
  audit.sent(exact);
  await audit.finish(exact, { status: "ok", stdout: publicText("💡💡") });
  const extra = await audit.prepare(plan(a, "extra"));
  audit.sent(extra);
  await audit.finish(extra, { status: "ok", stdout: publicText("💡💡x") });
  const clipped = await audit.prepare(plan(a, "already-clipped"));
  audit.sent(clipped);
  await audit.finish(clipped, { status: "ok", stdout: publicText("ok"), truncated: true });

  expect(await readFile(file(a, prod.id), "utf8")).not.toContain("💡💡x");
  expect(await (await open()).entries({})).toMatchObject([
    { seq: 1, stdout: "💡💡", truncated: false },
    { seq: 2, stdout: "💡💡", truncated: true },
    { seq: 3, stdout: "ok", truncated: true },
  ]);
});

test.for(["private", "save"] as const)(
  "%s audit keeps only the row count through selective release",
  async (mode, { profile }) => {
    const { a, file, open, session } = fixture(profile);
    const audit = await open();
    const intent = await audit.prepare(plan(a, "query", sql, mode));
    audit.sent(intent);
    await audit.finish(intent, { status: "ok", table });
    const path = file(a, prod.id);
    const before = await readFile(path, "utf8");

    const results = createResults(session);
    const result = results.save(a, table, mode);
    const selected = results.preview(a, result, { rowIds: [1], columnIds: [1] });
    if (selected.kind !== "preview") throw new Error("Expected a selection preview");
    const released = results.release(a, selected.id, "share one cell");
    expect(released).toMatchObject({ kind: "disclosure", rows: [["PRIVATE_ROW_SELECTED"]] });

    const restored = await (await open()).entries({});
    const after = await readFile(path, "utf8");
    expect(leakSites({ before, after, restored }, ["PRIVATE_ROW", "HEADER_PASSWORD"])).toEqual([]);
    expect(after).toBe(before);
    expect(restored).toMatchObject([{ type: "SQL", mode, rowCount: 2 }]);
  },
);
