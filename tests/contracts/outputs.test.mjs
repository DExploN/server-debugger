import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { test } from "node:test";

const dist = resolve(process.env.SD_OUT ?? ".", "dist");
const strings = (value) =>
  Array.isArray(value) && value.every((item) => typeof item === "string" && item.length > 0);

async function readOutput(file) {
  const content = await readFile(file, "utf8");
  assert.ok(content.trim(), `Empty build output: ${file}`);
  return content;
}

async function readGraph(directory) {
  const report = join(directory, "graph.json");
  const graph = JSON.parse(await readOutput(report));
  assert.ok(graph && Array.isArray(graph.chunks) && graph.chunks.length, `No chunks: ${report}`);
  assert.ok(strings(graph.externals), `Invalid externals: ${report}`);
  assert.ok(strings(graph.styles), `Invalid styles: ${report}`);

  const files = new Map();
  for (const chunk of graph.chunks) {
    const { file, modules, imports, dynamicImports } = chunk;
    assert.ok(typeof file === "string" && file.length > 0, `Invalid chunk file: ${report}`);
    assert.ok(
      strings(modules) && strings(imports) && strings(dynamicImports),
      `Invalid chunk metadata: ${directory}/${file}`,
    );
    const path = resolve(directory, file);
    assert.equal(
      relative(directory, path).split(sep).join("/"),
      file,
      `Invalid chunk path: ${file}`,
    );
    assert.ok(file !== ".." && !file.startsWith("../"), `Chunk is outside its output: ${file}`);
    assert.ok(!files.has(file), `Duplicate chunk: ${directory}/${file}`);
    await readOutput(path);
    files.set(file, chunk);
  }

  const externals = new Set(
    graph.chunks
      .flatMap(({ imports, dynamicImports }) => [...imports, ...dynamicImports])
      .filter((id) => !files.has(id)),
  );
  assert.deepEqual(new Set(graph.externals), externals, `External edges: ${report}`);
  return { files, externals, styles: graph.styles };
}

await test("main build contains its CommonJS entry", async () => {
  const { files } = await readGraph(join(dist, "main"));
  assert.ok(files.get("index.cjs")?.modules.includes("src/main/bootstrap.ts"));
});

await test("preload build contains one CommonJS chunk with only electron external", async () => {
  const { files, externals } = await readGraph(join(dist, "preload"));
  assert.deepEqual([...files.keys()], ["index.cjs"]);
  assert.ok(files.get("index.cjs").modules.includes("src/preload/index.ts"));
  assert.deepEqual([...externals], ["electron"]);
});
