import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { PassThrough, Writable } from "node:stream";
import { expect, test } from "vitest";
import { createApproval } from "../../src/application/approval";
import { createFiles, type FileAccess } from "../../src/application/files";
import { createSession } from "../../src/application/session";
import { evaluate, type Facts } from "../../src/domain/policy";
import { openAudit } from "../../src/host/audit/jsonl";
import {
  createSftpProtocol,
  replaceSftpFile,
  sftpAdmission,
  transferSftpRead,
} from "../../src/host/ssh/sftp";

const u32 = (number: number) => {
  const data = Buffer.alloc(4);
  data.writeUInt32BE(number);
  return data;
};
const field = (data: Buffer) => Buffer.concat([u32(data.length), data]);

test.each([
  { fault: "create", writes: 0, renames: 0, removals: 1, status: "notSent" },
  { fault: "root-create", writes: 0, renames: 0, removals: 1, status: "notSent" },
  { fault: "root-write", writes: 1, renames: 0, removals: 1, status: "partial" },
  { fault: "conflict", writes: 1, renames: 0, removals: 1, status: "partial" },
  { fault: "revoke-write", writes: 1, renames: 0, removals: 1, status: "partial" },
  { fault: "disconnect-write", writes: 1, renames: 0, removals: 0, status: "partial" },
  { fault: "rename", writes: 1, renames: 1, removals: 0, status: "unknown" },
])("SFTP reports $fault with $writes write packets", async (expected) => {
  const output = new PassThrough();
  const counts = { writes: 0, renames: 0, removals: 0 };
  const bytes = Buffer.alloc(
    ["revoke-write", "root-write"].includes(expected.fault) ? 32 * 1024 + 1 : 4,
    65,
  );
  let granted = true;
  const roots = new Map([
    ["source", "/a"],
    ["destination", "/b"],
  ]);
  const current = sftpAdmission(
    [...roots],
    (id) => roots.get(id),
    () => granted,
  );
  let checks = 0;
  let disconnected = false;
  const input = new Writable({
    write(frame: Buffer, _encoding, done) {
      if (disconnected) {
        done(new Error("Transport disconnected"));
        return;
      }
      const type = frame[4];
      const id = frame.subarray(5, 9);
      let reply = Buffer.concat([Buffer.of(101), id, u32(0)]);
      if (type === 1) {
        reply = Buffer.concat([Buffer.of(2), u32(3)]);
      } else if (type === 3) {
        const flags = frame.readUInt32BE(13 + frame.readUInt32BE(9));
        if ((flags & 32) !== 0) {
          if (expected.fault === "create") granted = false;
          if (expected.fault === "root-create") roots.delete("source");
        }
        reply = Buffer.concat([Buffer.of(102), id, field(Buffer.of(42))]);
      } else if (type === 6) {
        counts.writes++;
        if (expected.fault === "revoke-write") granted = false;
        if (expected.fault === "root-write") roots.delete("destination");
        disconnected = expected.fault === "disconnect-write";
      } else if (type === 5) {
        const offset = frame.readUInt32BE(17 + frame.readUInt32BE(9));
        reply = offset
          ? Buffer.concat([Buffer.of(101), id, u32(1)])
          : Buffer.concat([Buffer.of(103), id, field(bytes)]);
      } else if (type === 200) {
        counts.renames++;
        disconnected = expected.fault === "rename";
      } else if (type === 13) {
        counts.removals++;
      }
      if (disconnected) output.end();
      else output.write(field(reply));
      done();
    },
  }).on("error", () => {});
  try {
    const client = await createSftpProtocol(input, output);
    const outcome = await replaceSftpFile(
      client,
      "/tmp/stage",
      "/tmp/destination",
      { bytes, current },
      () => Promise.resolve(++checks === 1 || expected.fault !== "conflict"),
    );
    expect(outcome).toEqual(
      expected.status === "unknown"
        ? { status: "unknown", reason: "STATUS_LOST" }
        : { status: expected.status },
    );
    expect(counts).toEqual({
      writes: expected.writes,
      renames: expected.renames,
      removals: expected.removals,
    });
  } finally {
    input.destroy();
    output.destroy();
  }
});

test.each([
  { fault: "grant-on-open", reads: 0 },
  { fault: "peer-root-on-open", reads: 0 },
  { fault: "root-on-data", reads: 1 },
  { fault: "root-on-close", reads: 2 },
  { fault: "empty-on-close", reads: 1 },
  { fault: "root-after-read", reads: 2 },
])("SFTP discards bytes after $fault and closes the handle", async ({ fault, reads }) => {
  const output = new PassThrough();
  const roots = new Map([
    ["source", "/a"],
    ["destination", "/b"],
  ]);
  let granted = true;
  const privateBytes = Buffer.from("PRIVATE_READ_MARKER");
  let sentReads = 0;
  let closes = 0;
  const current = sftpAdmission(
    [...roots],
    (id) => roots.get(id),
    () => granted,
  );
  const input = new Writable({
    write(frame: Buffer, _encoding, done) {
      const type = frame[4];
      const id = frame.subarray(5, 9);
      let reply = Buffer.concat([Buffer.of(101), id, u32(0)]);
      if (type === 1) {
        reply = Buffer.concat([Buffer.of(2), u32(3)]);
      } else if (type === 3) {
        if (fault === "grant-on-open") granted = false;
        if (fault === "peer-root-on-open") roots.delete("destination");
        reply = Buffer.concat([Buffer.of(102), id, field(Buffer.of(42))]);
      } else if (type === 5) {
        sentReads++;
        if (fault === "root-on-data") roots.delete("destination");
        reply =
          sentReads === 1 && fault !== "empty-on-close"
            ? Buffer.concat([Buffer.of(103), id, field(privateBytes)])
            : Buffer.concat([Buffer.of(101), id, u32(1)]);
      } else if (type === 4) {
        closes++;
        if (fault === "root-on-close" || fault === "empty-on-close") roots.delete("destination");
      }
      output.write(field(reply));
      done();
    },
  });
  const directory = await mkdtemp("/tmp/sd-sftp-revoke-");
  const targets = [
    { id: "source", alias: "source" },
    { id: "destination", alias: "destination" },
  ];
  const session = createSession(targets, "sftp-revoke");
  try {
    const chatId = session.openChat("Compare");
    const ids = new Set(targets.map(({ id }) => id));
    session.setServers(chatId, [...ids]);
    const scope = session.scope(chatId);
    const facts = (): Facts => ({
      targetIds: ids,
      grants: { serverIds: ids, containerDecisions: new Map() },
      resourceAccess: () => "allow",
      isTemplateAllowed: () => false,
    });
    const approval = createApproval({
      current: () => session.current(scope),
      binding: () => ({ documentId: 1, routeRevision: scope.generation }),
      evaluate: (plan) => evaluate(plan, facts()),
      revise: () => undefined,
      publish: (prompt) => {
        approval.decide(prompt.id, { kind: "allow" });
      },
      maxPending: 2,
      timeoutMs: 1000,
    });
    const openJournal = () =>
      openAudit(directory, {
        sessionId: scope.sessionId,
        now: Date.now,
        maxValueBytes: 4096,
        describe: ({ action }) => ({ chat: "Compare", target: action.targetIds[0] ?? "" }),
      });
    const client = await createSftpProtocol(input, output);
    let deliveries = 0;
    let transfers = 0;
    const open: FileAccess = async () => ({
      fingerprint: "pair",
      release: () => Promise.resolve(),
      async transfer(plan, operation) {
        transfers++;
        if (operation.kind !== "read" || plan.action.kind !== "sftp")
          throw new Error("Expected SFTP read");
        const path = plan.action.source.path;
        const admitted = () => current() && operation.current();
        return transferSftpRead(
          async (sent) => {
            const result = await client.read(path, admitted, sent);
            if (fault === "root-after-read") roots.delete("destination");
            return result;
          },
          {
            current: admitted,
            receive(bytes) {
              deliveries++;
              operation.receive(bytes);
            },
          },
        );
      },
    });
    const files = createFiles({
      session,
      approval,
      open,
      audit: await openJournal(),
      id: randomUUID,
      maxPending: 2,
      facts,
      authorizeReplay: () => true,
    });
    const key = {
      profileId: "fixture",
      sessionId: scope.sessionId,
      chatId,
      dialogId: "compare",
      turnId: "1",
      callId: "revoked",
      actionId: "tool",
    };
    const pair = [
      { serverId: "source", path: "/a/config" },
      { serverId: "destination", path: "/b/config" },
    ] as const;
    let published = 0;
    const status = reads > 0 ? "partial" : "notSent";
    expect(
      await files.invokeCompare(
        scope,
        pair,
        {
          key,
          utilityVersion: "1.0.0",
          input: JSON.stringify(pair),
        },
        () => {
          published++;
        },
      ),
    ).toEqual({ status });
    expect([sentReads, closes, transfers, deliveries, published]).toEqual([reads, 1, 1, 0, 0]);

    const reopened = await openJournal();
    const record = await reopened.lookup(JSON.stringify(Object.values(key)));
    expect(record).toMatchObject({ kind: "final", status });
    const entries = await reopened.entries({ serverId: "source" });
    if (reads > 0) {
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ type: "SFTP", action: "read", status: "partial", seq: 1 });
      expect(entries[0]).not.toHaveProperty("stdout");
      expect(entries[0]).not.toHaveProperty("stderr");
    } else {
      expect(entries).toEqual([]);
    }
    expect(await reopened.entries({ serverId: "destination" })).toEqual([]);
    expect(JSON.stringify(record)).not.toContain(privateBytes.toString());
  } finally {
    input.destroy();
    output.destroy();
    try {
      await session.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
});
