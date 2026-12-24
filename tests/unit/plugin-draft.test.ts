import { expect, test } from "vitest";
import { isPublicDraftSource } from "../../src/application/plugins/drafts";
import { draftHandoff } from "../fixtures/draft-handoff";

test("draft never executes original command", async () => {
  const { develop, ssh, start, prepareAction, records, secret } = await draftHandoff();
  const draft = await develop("edited-ssh", ssh("hostname"), ssh("whoami"));
  const secondDraft = await develop("second-ssh", ssh(`echo ${secret}`), ssh("/usr/bin/hostname"));
  const privateDraft = await develop("private-ssh", ssh(`echo ${secret}`));
  expect(draft.source === "whoami" && secondDraft.source === "/usr/bin/hostname").toBe(true);
  expect(privateDraft.source).toBeUndefined();
  expect(JSON.stringify([...records.values()]).includes(secret)).toBe(false);
  expect([
    start.mock.calls.length,
    prepareAction.mock.calls.filter((call) => call[2]).length,
  ]).toEqual([0, 0]);
});

test.each(["SELECT 42", "SELECT 42;"])("only old JSON drafts admit source %s", async (source) => {
  const { develop, ssh } = await draftHandoff();
  const draft = await develop("ssh-with-sql-text", ssh(source));
  expect(draft.output).toBe("text");
  expect(draft.source).toBeUndefined();
  expect(isPublicDraftSource(source, "json")).toBe(true);
});
