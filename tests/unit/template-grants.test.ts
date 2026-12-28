import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { templateKey } from "../../src/application/templates";
import type { Template } from "../../src/domain/action";
import { openTemplateGrants } from "../../src/host/storage/template-grants";

const template = {
  utilityId: "read-log",
  executable: "tail",
  description: "Read recent log lines",
  args: ["-n", "10", "--", { parameter: "path", type: "path" }],
  effect: "read",
} as const satisfies Template;
const savedKey = templateKey(template);
const otherTemplate = { ...template, args: ["-n", "20", ...template.args.slice(2)] };
const otherKey = templateKey(otherTemplate);
const savedGrants = JSON.stringify({ version: 1, keys: [savedKey] });

async function temporaryDirectory() {
  const root = await mkdtemp(join(tmpdir(), "server-debugger-template-grants-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("a private registry restores only the approved template", async () => {
  const root = await temporaryDirectory();
  const file = join(root, "template-grants.json");
  const registry = await openTemplateGrants(file);
  expect(registry).not.toHaveProperty("allowTemplate");
  const previous = { ...template, executable: "/usr/bin/tail" };
  const previousReview = registry.review(previous);
  previousReview.allowTemplate(previousReview.key);
  const review = registry.review(template);
  expect(review.key).toBe(savedKey);
  expect(registry.has(savedKey)).toBe(false);
  review.allowTemplate(review.key);

  const reopened = await openTemplateGrants(file);
  expect(reopened.has(savedKey)).toBe(true);
  expect(reopened.has(otherKey)).toBe(false);
});

test("stock baseline and local approval bind to complete editions across restarts", async () => {
  const root = await temporaryDirectory();
  const file = join(root, "plugin-grants.json");
  const first = { ...template, input: {}, edition: `stock/${"a".repeat(64)}` };
  const changed = { ...first, edition: `stock/${"b".repeat(64)}` };
  const local = { ...first, edition: `local/${"a".repeat(64)}` };
  const store = await openTemplateGrants(file);
  store.seed(first);
  expect(store.has(templateKey(first))).toBe(true);
  expect(store.has(templateKey(local))).toBe(false);
  expect(store.has(savedKey)).toBe(false);
  const review = store.review(local);
  review.allowTemplate(review.key);

  const reopened = await openTemplateGrants(file);
  reopened.seed(changed);
  expect(reopened.has(templateKey(first))).toBe(true);
  expect(reopened.has(templateKey(local))).toBe(true);
  expect(reopened.has(templateKey(changed))).toBe(false);
  await writeFile(file, "{");
  reopened.seed(changed);
  expect(reopened.has(templateKey(changed))).toBe(false);
  expect(await readFile(file, "utf8")).toBe("{");
});

test.each([
  ["symlink", savedGrants],
  ["plugins", savedGrants],
  ["permissive directory", savedGrants],
  ["damaged file", savedGrants.slice(0, -1)],
  ["duplicate version", `{"version":1,${savedGrants.slice(1)}`],
  ["duplicate keys", `{"keys":[],${savedGrants.slice(1)}`],
])("rejects a registry backed by %s", async (scenario, contents) => {
  const root = await temporaryDirectory();
  const directory = join(root, scenario === "plugins" ? "plugins" : "private");
  const file = join(directory, "template-grants.json");
  await mkdir(directory, { mode: 0o700 });
  await writeFile(file, contents, { mode: 0o600 });

  if (scenario === "symlink") {
    const target = join(root, "linked-grants.json");
    await rename(file, target);
    await symlink(target, file);
  }
  if (scenario === "permissive directory") {
    await chmod(directory, 0o777);
  }

  const registry = await openTemplateGrants(file).catch(() => undefined);
  if (registry) {
    expect.soft(registry.has(savedKey)).toBe(false);
    const review = registry.review(otherTemplate);
    expect.soft(() => review.allowTemplate(review.key)).toThrow();
  }
  expect(await readFile(file, "utf8")).toBe(contents);
});
