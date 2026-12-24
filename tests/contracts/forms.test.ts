import { expect, test, vi } from "vitest";
import { sdkFixture } from "../fixtures/sdk";

const schema = {
  title: "Choose a label",
  fields: [
    { id: "name", label: "Name", type: "text", privacy: "public", required: true },
    { id: "note", label: "Private note", type: "text", privacy: "private", required: true },
    { id: "secret", label: "Secret input", type: "text", privacy: "secret", required: true },
    { id: "enabled", label: "Enabled", type: "boolean", privacy: "public", required: false },
  ],
} as const;
const values = { name: "visible", note: "private-form-marker", secret: "secret-form-marker" };

test("binds form fields to the version, call and operator and projects values by class", async () => {
  const f = await sdkFixture();
  const pending = f.sdk.requestForm(f.root, schema);
  const prompt = await vi.waitUntil(() => f.formPrompts[0]);
  expect(prompt).toMatchObject({ kind: "form", toolId: "root", revision: "v1", schema });
  expect(prompt.callId).not.toBe(f.key.callId);
  expect(f.sdk.answerForm(prompt.id, {}, values)).toBe(false);
  expect(f.sdk.answerForm(prompt.id, f.binding(), { ...values, approved: true })).toBe(false);
  expect(f.sdk.answerForm(prompt.id, f.binding(), { ...values, enabled: "true" })).toBe(false);
  expect(f.sdk.answerForm(prompt.id, f.binding(), { ...values, enabled: true })).toBe(true);
  expect(f.sdk.answerForm(prompt.id, f.binding(), values)).toBe(false);
  const form = await pending;
  expect(form.values).toEqual({ name: "visible", enabled: true });
  expect(form.privateResultId).toBeTypeOf("string");
  const reply = await f.sdk.handleSdk(f.root, { op: "read", resultId: form.privateResultId });
  expect(reply).toMatchObject({ ok: true, result: { kind: "reference", rowCount: 1 } });
  expect(f.results.read(f.scope, form.privateResultId ?? "", { kind: "operator" })).toMatchObject({
    kind: "page",
    rows: [{ cells: [values.note] }],
  });
  const sinks = JSON.stringify({
    reply,
    form,
    labels: f.formPrompts,
    auditEntries: await f.audit.entries({}),
  });
  for (const marker of [values.note, values.secret]) expect(sinks).not.toContain(marker);
  expect(f.dismiss).toHaveBeenCalledWith(f.scope, prompt.id);
  expect(f.listeners.size).toBe(0);
  expect(f.actionApproval.pendingCount()).toBe(0);
});

test("expired, revoked and superseded form answers are refused", async () => {
  const f = await sdkFixture();
  const open = () => f.sdk.handleSdk(f.root, { op: "form", schema });
  const expired = open();
  const first = await vi.waitUntil(() => f.formPrompts[0]);
  f.advance(500);
  expect(f.sdk.answerForm(first.id, f.binding(), values)).toBe(false);
  expect(await expired).toEqual({ ok: false, code: "DENIED" });

  const revoked = open();
  const second = await vi.waitUntil(() => f.formPrompts[1]);
  f.declare("root", [], "v2");
  f.changed();
  expect(f.sdk.answerForm(second.id, f.binding(), values)).toBe(false);
  expect(await revoked).toEqual({ ok: false, code: "DENIED" });
  expect(f.listeners.size).toBe(0);
  expect(f.dismiss).toHaveBeenCalledTimes(2);
});

test("a replaced operator binding and a revoked scope discard late input", async () => {
  const f = await sdkFixture();
  const open = () =>
    f.sdk.handleSdk(f.root, {
      op: "editor",
      schema: { title: schema.title, fields: [schema.fields[0]] },
    });
  const stale = open();
  const prompt = await vi.waitUntil(() => f.formPrompts[0]);
  expect(prompt.kind).toBe("editor");
  const oldBinding = f.binding();
  f.replaceOperator();
  expect(f.sdk.answerForm(prompt.id, oldBinding, { name: "late" })).toBe(false);
  expect(await stale).toEqual({ ok: false, code: "DENIED" });
  const revoked = open();
  const current = await vi.waitUntil(() => f.formPrompts[1]);
  f.session.setServers(f.scope.chatId, []);
  expect(f.sdk.answerForm(current.id, f.binding(), { name: "late" })).toBe(false);
  expect(await revoked).toEqual({ ok: false, code: "DENIED" });
  expect(f.listeners.size).toBe(0);
});

test("rejects markup, URLs, substitutes and oversized payloads before publishing", async () => {
  const f = await sdkFixture();
  for (const title of ["<img src=x>", "https://fixture.invalid", "javascript:fixture"]) {
    expect(await f.sdk.handleSdk(f.root, { op: "form", schema: { ...schema, title } })).toEqual({
      ok: false,
      code: "INVALID",
    });
  }
  const getter = vi.fn(() => schema);
  const raw = Object.defineProperty({ op: "form" }, "schema", { enumerable: true, get: getter });
  expect(await f.sdk.handleSdk(f.root, raw)).toEqual({ ok: false, code: "INVALID" });
  expect(getter).not.toHaveBeenCalled();
  expect(
    await f.sdk.handleSdk(f.root, { op: "form", schema: { ...schema, title: "x".repeat(65537) } }),
  ).toEqual({
    ok: false,
    code: "INVALID",
  });
  expect(f.formPrompts).toHaveLength(0);
});
