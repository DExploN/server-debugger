import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, normalize, resolve, relative } from "node:path";
import { test } from "node:test";

const root = process.cwd();
const links = /(?<!!)\[[^\]\n]+\]\((<[^>\n]+>|[^)\s]+)\)/g;

function markdownFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = normalize(`${directory}/${entry.name}`);
    return entry.isDirectory() ? markdownFiles(file) : file.endsWith(".md") ? [file] : [];
  });
}

function anchors(body) {
  const result = new Set();
  for (const [, id] of body.matchAll(/\bid="([^"]+)"/g)) result.add(id);
  for (const [, title] of body.matchAll(/^#{1,6}\s+(.+)$/gm)) {
    const slug = title
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/ /g, "-");
    let anchor = slug;
    for (let index = 1; result.has(anchor); index++) anchor = `${slug}-${index}`;
    result.add(anchor);
  }
  return result;
}

await test("documentation links resolve and form a navigable tree", () => {
  const files = ["README.md", "AGENTS.md", "workspace/plugins/README.md", ...markdownFiles("docs")];
  const graph = new Map();
  const errors = [];
  for (const file of files) {
    const body = readFileSync(file, "utf8").replace(/^```[^\n]*\n[\s\S]*?^```\s*$/gm, "");
    const outgoing = [];
    for (const [, spelling] of body.matchAll(links)) {
      if (/^(?:<)?(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(spelling)) continue;
      const [path, fragment] = spelling.replace(/^<|>$/g, "").split("#").map(decodeURIComponent);
      let target = relative(root, path ? resolve(dirname(file), path) : resolve(file));
      if (target.startsWith("../") || !existsSync(target || ".")) {
        errors.push(`${file}: ${spelling}`);
        continue;
      }
      if (statSync(target || ".").isDirectory()) target = normalize(`${target || "."}/README.md`);
      if (
        fragment &&
        (!target.endsWith(".md") || !anchors(readFileSync(target, "utf8")).has(fragment))
      ) {
        errors.push(`${file}: ${spelling}`);
      }
      outgoing.push(target);
    }
    graph.set(file, outgoing);
    if (
      file.startsWith("docs/") &&
      !outgoing.some(
        (target) =>
          target !== file &&
          target.endsWith(".md") &&
          (target === normalize(`${dirname(file)}/README.md`) ||
            target === normalize(`${dirname(file)}/../README.md`)),
      )
    )
      errors.push(`${file}: missing parent navigation`);
  }
  const seen = new Set();
  function visit(file) {
    if (seen.has(file)) return;
    seen.add(file);
    graph.get(file)?.forEach(visit);
  }
  visit("README.md");
  for (const file of files) if (!seen.has(file)) errors.push(`${file}: unreachable from README.md`);
  assert.deepEqual(errors, []);
});
