import { expect, test } from "vitest";
import { draftHandoff } from "../fixtures/draft-handoff";

test("draft never executes original command", async () => {
  const { develop, ssh, sql, start, prepareAction, records, secret } = await draftHandoff();
  const draft = await develop("edited-ssh", ssh("hostname"), ssh("whoami"));
  const sqlDraft = await develop("edited-sql", sql(`SELECT '${secret}'`), sql("SELECT 42"));
  const privateDraft = await develop("private-sql", sql(`SELECT '${secret}'`));
  expect(draft.source === "whoami" && sqlDraft.source === "SELECT 42").toBe(true);
  expect(privateDraft.source).toBeUndefined();
  expect(JSON.stringify([...records.values()]).includes(secret)).toBe(false);
  expect([
    start.mock.calls.length,
    prepareAction.mock.calls.filter((call) => call[2]).length,
  ]).toEqual([0, 0]);
});
