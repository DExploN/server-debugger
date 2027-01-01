import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createSession } from "../../src/application/session";
import { openAudit } from "../../src/host/audit/jsonl";
import {
  projectTurn,
  restoreCodexHistory,
  selectedTargetsPrefix,
} from "../../src/host/codex/history";

const known = { threadId: "thread", profileId: "profile", chatId: "chat" };
const owned = { ...known, mode: "diagnostic", ephemeral: false } as const;
const assistant = { type: "agentMessage", id: "msg", text: "ответ" };
const turn = {
  id: "turn",
  status: "completed",
  itemsView: "full",
  items: [
    assistant,
    { type: "dynamicToolCall", id: "call", contentItems: [{ text: "private" }] },
    { type: "functionCallOutput", id: "result-id", output: "old-result" },
  ],
};

function source(metadata = owned) {
  return {
    metadata: vi.fn(() => metadata),
    verify: vi.fn(() => Promise.resolve(true)),
    resume: vi.fn(() =>
      Promise.resolve({
        thread: { id: "thread", ephemeral: false },
        initialTurnsPage: { data: [turn], nextCursor: "first" },
        itemsRevision: "revision",
      }),
    ),
    page: vi.fn(() =>
      Promise.resolve({
        data: [{ ...turn, id: "older" }],
        nextCursor: "first",
        itemsRevision: "revision",
      }),
    ),
  };
}

it("projects owned text, bounds a repeated cursor and keeps operation records independently", async () => {
  const path = await mkdtemp(join(tmpdir(), "fixture-codex-history-"));
  try {
    const desktop = createSession([{ id: "target", alias: "fixture" }], "fixture");
    const scope = desktop.scope(desktop.openChat("A"));
    const audit = await openAudit(path, {
      sessionId: scope.sessionId,
      now: () => 0,
      maxValueBytes: 256,
      describe: () => ({ chat: "A", target: "target" }),
    });
    const key = {
      profileId: known.profileId,
      sessionId: scope.sessionId,
      chatId: scope.chatId,
      dialogId: known.threadId,
      turnId: "older",
      callId: "call",
      actionId: "single",
    };
    const intent = await audit.prepare({
      scope,
      callId: key.callId,
      utilityVersion: "1",
      delivery: "agent",
      effect: "read",
      action: {
        kind: "ssh",
        targetIds: ["target"],
        resources: [],
        command: { kind: "text", text: "hostname" },
      },
    });
    audit.sent(intent);
    await audit.finish(intent, { status: "unknown" });
    const entries = await audit.entries({});
    expect(entries).toHaveLength(1);
    const peer = source();
    const view = await restoreCodexHistory(peer, known, () => true);
    expect(peer.resume).toHaveBeenCalledExactlyOnceWith("thread");
    expect(peer.page).toHaveBeenCalledExactlyOnceWith("thread", "first", 8);
    expect(view).toEqual({
      partial: true,
      turns: ["older", "turn"].map((id) => ({
        id,
        status: "completed",
        messages: [{ id: "msg", role: "assistant", text: "ответ", complete: true }],
      })),
    });
    peer.page.mockResolvedValueOnce({ data: [], nextCursor: "second", itemsRevision: "changed" });
    expect((await restoreCodexHistory(peer, known, () => true)).turns.map(({ id }) => id)).toEqual([
      "turn",
    ]);
    expect(await audit.entries({})).toEqual(entries);
  } finally {
    await rm(path, { recursive: true, force: true });
  }
});

it("rejects temporary, foreign and non-diagnostic metadata before contacting the thread", async () => {
  for (const metadata of [
    { ...owned, ephemeral: true },
    { ...owned, mode: "development" },
    { ...owned, mode: "unknown" },
    { ...owned, profileId: "different" },
    { ...owned, chatId: "different" },
    { ...owned, threadId: "different" },
  ]) {
    const peer = { ...source(), metadata: () => metadata };
    await expect(restoreCodexHistory(peer, known, () => true)).rejects.toThrow(
      "History unavailable",
    );
    expect(peer.verify).not.toHaveBeenCalled();
    expect(peer.resume).not.toHaveBeenCalled();
  }
  const peer = source();
  peer.verify.mockResolvedValueOnce(false);
  await expect(restoreCodexHistory(peer, known, () => true)).rejects.toThrow("History unavailable");
  expect(peer.resume).not.toHaveBeenCalled();
  peer.verify.mockImplementationOnce(() =>
    Promise.resolve().then(() => {
      authorized = false;
      return true;
    }),
  );
  let authorized = true;
  await expect(restoreCodexHistory(peer, known, () => authorized)).rejects.toThrow(
    "History unavailable",
  );
  expect(peer.resume).not.toHaveBeenCalled();
});

it("omits tagged batch echoes before truncation and hides the final target context", () => {
  const echo = {
    type: "userMessage",
    id: "echo",
    clientId: "mq:0000000000000001",
    content: ["same", "same", selectedTargetsPrefix + '["A"]'].map((text) => ({
      type: "text",
      text,
    })),
  };
  const projected = projectTurn(
    { ...turn, items: [...Array(33).fill(echo), assistant] },
    new Set([echo.clientId]),
  )!;
  expect(projected.partial).toBe(false);
  expect(projected.turn.messages.map((m) => m.text)).toEqual(["ответ"]);
  expect(
    projectTurn({ ...turn, items: [{ ...echo, clientId: null }] })?.turn.messages[0]?.text,
  ).toBe("samesame");
});
