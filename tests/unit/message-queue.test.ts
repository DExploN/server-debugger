import { expect, it } from "vitest";
import { createMessageQueue } from "../../src/application/agent/message-queue";

const address = { connection: {}, threadId: "thread" };
const accepted = { status: "accepted", turnId: "one" } as const;
const ended = { status: "unsent", reason: "ended" } as const;

function chat() {
  let id = 0;
  const limits = {
    maxLength: 8,
    maxMessages: 4,
    fitsHistory: (messages: readonly unknown[]) => messages.length <= 3,
    fitsInput: (texts: readonly string[]) => texts.join("").length <= 8,
  };
  const queue = createMessageQueue(limits, () => String(++id));
  return {
    ...queue,
    limits,
    send: (text: string) => queue.enqueue(text).message!.id,
    take: () => queue.begin(address)!.attempt!,
    texts: () => queue.snapshot().entries.map((m) => m.text),
  };
}

it("delivers a whole prefix once and isolates chats, attempts and turns", () => {
  const a = chat();
  const b = chat();
  const first = a.send("A");
  b.send("B");
  const start = a.take();
  expect(a.beginEdit(first, {})).toBeUndefined();
  expect(a.remove(first)).toBe(false);
  expect(a.canWrite(start, { ...address, connection: {} })).toBe(false);
  expect(a.canWrite(start, { ...address, threadId: "other" })).toBe(false);
  expect(b.settle(start, accepted)).toEqual([]);
  expect(b.take().messages[0]?.text).toBe("B");
  const second = a.send("A");
  a.send("C");
  expect(a.begin(address)).toBeUndefined();
  expect(a.settle(start, accepted)).toEqual([{ id: first, text: "A", position: 1 }]);
  expect(a.settle(start, accepted)).toEqual([]);
  const steer = a.take();
  expect(steer.turn?.turnId).toBe("one");
  expect(steer.messages.map((m) => m.text)).toEqual(["A", "C"]);
  expect(steer.messages[0]?.id).toBe(second);
  expect(a.settle(start, { status: "unknown" })).toEqual([]);
  expect(a.canWrite(steer, address)).toBe(true);
  a.finish(steer.turn!, "completed");
  expect(a.canWrite(steer, address)).toBe(false);
  a.send("D");
  expect(a.begin(address)).toBeUndefined();
  expect(a.settle(steer, accepted)).toEqual(steer.messages);
  expect(a.texts()).toEqual(["D"]);
  expect(a.take().turn).toBeUndefined();
});

it.each([true, false])(
  "requires both normal completion and proven refusal, completion first %s",
  (first) => {
    const q = chat();
    q.send("A");
    q.settle(q.take(), accepted);
    q.send("B");
    const steer = q.take();
    q.send("C");
    if (first) q.finish(steer.turn!, "completed");
    else q.settle(steer, ended);
    expect(q.begin(address)).toBeUndefined();
    if (first) q.settle(steer, ended);
    else q.finish(steer.turn!, "completed");
    const next = q.take();
    expect(next.turn).toBeUndefined();
    expect(next.messages.map((m) => m.text)).toEqual(["B", "C"]);
    q.settle(next, { status: "accepted", turnId: "two" });
    q.finish(steer.turn!, "failed");
    expect(q.snapshot().turn?.turnId).toBe("two");
  },
);

it("reserves space for a returned prefix and keeps failed edits open", () => {
  const q = chat();
  expect(q.enqueue("  ").error).toMatch(/непустое/);
  expect(q.enqueue("123456789").error).toMatch(/длинное/);
  q.send("123456");
  const start = q.take();
  const id = q.send("7");
  const document = {};
  const edit = q.beginEdit(id, document)!;
  expect(q.canWrite(start, address)).toBe(false);
  expect(q.save(edit, "789")).toMatch(/Пакет/);
  expect(q.snapshot().editing).toBe(id);
  expect(q.enqueue("89").error).toMatch(/Пакет/);
  q.settle(start, { status: "unsent", reason: "paused" });
  expect(q.texts()).toEqual(["123456", "7"]);
  q.revoke({});
  expect(q.begin(address)).toBeUndefined();
  q.revoke(document);
  const replacement = q.beginEdit(id, {})!;
  expect(q.save(edit, "x")).toMatch(/завершена/);
  expect(q.save(replacement, "78")).toBeUndefined();
  q.limits.fitsInput = () => false;
  expect(q.begin(address)?.error).toMatch(/Пакет/);
  expect(q.texts()).toEqual(["123456", "78"]);
});

it.each(["remove", "retry"] as const)("resolves the second unknown first, then %s", (decision) => {
  const q = chat();
  const first = q.send("1234");
  const second = q.send("56");
  const start = q.take();
  q.settle(start, { status: "unknown" });
  expect(q.enqueue("789").error).toMatch(/Пакет/);
  q.send("7");
  expect(q.enqueue("8").error).toMatch(/историю/);
  expect(q.beginEdit(first, {})).toBeUndefined();
  expect(q.retry(second)).toBe(true);
  expect(q.resume(true)).toBe(false);
  expect(q[decision](first)).toBe(true);
  expect(q.begin(address)).toBeUndefined();
  expect(q.resume(false)).toBe(false);
  expect(q.resume(true)).toBe(true);
  const next = q.take();
  expect(next.attemptId).not.toBe(start.attemptId);
  expect(next.messages.map((m) => m.text)).toEqual(
    decision === "remove" ? ["56", "7"] : ["1234", "56", "7"],
  );
});

it("keeps stop, changed targets, editing and closing independent", () => {
  const q = chat();
  q.send("A");
  const start = q.take();
  const stop = q.stop()!;
  expect(q.stop()).toBeUndefined();
  expect(q.canWrite(start, address)).toBe(false);
  const id = q.send("B");
  expect(q.resume(true)).toBe(false);
  q.settle(start, { status: "unsent", reason: "paused" });
  q.setClosing(true);
  q.targetsChanged();
  expect(q.stopped(stop)).toBe(true);
  q.cancel(q.beginEdit(id, {})!);
  q.setClosing(false);
  expect(q.snapshot()).toMatchObject({ manual: true, changedTargets: true });
  q.send("C");
  expect(q.snapshot()).toMatchObject({ manual: false, changedTargets: true });
  expect(q.begin(address)).toBeUndefined();
  expect(q.resume(true)).toBe(true);
  q.setClosing(true);
  expect(q.begin(address)).toBeUndefined();
  q.setClosing(false);
  expect(q.take().messages.map((m) => m.text)).toEqual(["A", "B", "C"]);
});

it("keeps a manual pause after late acceptance and clears it on last deletion", () => {
  const q = chat();
  q.send("A");
  const start = q.take();
  const stop = q.stop()!;
  q.settle(start, accepted);
  const id = q.send("B");
  expect(q.stopped(stop)).toBe(false);
  q.finish(q.snapshot().turn!, "completed");
  expect(q.stopped(stop)).toBe(true);
  expect(q.begin(address)).toBeUndefined();
  expect(q.remove(id)).toBe(true);
  expect(q.snapshot().manual).toBe(false);
  q.send("C");
  expect(q.take().messages[0]?.text).toBe("C");
});

it("blocks automatic delivery after failure even with proven non-delivery", () => {
  const q = chat();
  q.send("A");
  q.settle(q.take(), accepted);
  q.send("B");
  const steer = q.take();
  q.finish(steer.turn!, "failed");
  q.settle(steer, ended);
  q.send("C");
  expect(q.begin(address)).toBeUndefined();
  expect(q.resume(true)).toBe(true);
  expect(q.take().messages).toHaveLength(2);
});

it("keeps the edited suffix separate across acceptance and a connection failure", () => {
  const q = chat();
  q.limits.maxMessages = 2;
  q.send("A");
  const start = q.take();
  const id = q.send("B");
  expect(q.enqueue("C").error).toMatch(/много сообщений/);
  const edit = q.beginEdit(id, {})!;
  expect(q.settle(start, accepted)).toEqual(start.messages);
  expect(q.begin(address)).toBeUndefined();
  q.fail();
  expect(q.save(edit, " B ")).toBeUndefined();
  expect(q.begin(address)).toBeUndefined();
  expect(q.resume(true)).toBe(true);
  expect(q.take().messages).toEqual([{ id, position: 2, text: " B " }]);
});

it("requires a decision and explicit resume after stop with unknown delivery", () => {
  const q = chat();
  const id = q.send("A");
  const start = q.take();
  const stop = q.stop()!;
  q.send("B");
  q.settle(start, { status: "unknown" });
  expect(q.stopped(stop)).toBe(true);
  q.send("C");
  expect(q.begin(address)).toBeUndefined();
  expect(q.retry(id)).toBe(true);
  expect(q.begin(address)).toBeUndefined();
  expect(q.resume(true)).toBe(true);
  expect(q.take().messages.map((m) => m.text)).toEqual(["A", "B", "C"]);
});
