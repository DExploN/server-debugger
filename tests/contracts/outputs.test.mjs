import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { extname, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { JSDOM } from "jsdom";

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

await test("renderer HTML loads local chunks without Node or Electron dependencies", async () => {
  const directory = join(dist, "renderer");
  const entry = join(directory, "index.html");
  const html = await readOutput(entry);
  const { files, externals, styles } = await readGraph(directory);

  for (const id of [...externals, ...[...files.values()].flatMap(({ modules }) => modules)]) {
    const moduleId = id.replace(/^\0/, "").split("?")[0];
    assert.ok(
      !isBuiltin(moduleId) &&
        !moduleId.startsWith("node:") &&
        !/^(?:electron(?:\/|$))|(?:^|\/)node_modules\/electron(?:\/|$)/.test(moduleId) &&
        !/__vite-browser-external|node-stdlib-browser|node-libs-browser|node-polyfills/.test(
          moduleId,
        ),
      `Forbidden renderer dependency: ${id}`,
    );
  }

  const { window } = new JSDOM(html, { url: pathToFileURL(entry).href });
  try {
    const scripts = [...window.document.querySelectorAll('script[type="module"][src]')];
    const modules = scripts.flatMap((script) => {
      const src = new URL(script.src);
      assert.ok(src.protocol === "file:" && !src.host, `Non-local renderer script: ${src}`);
      const file = relative(directory, fileURLToPath(src)).split(sep).join("/");
      assert.ok([".js", ".mjs"].includes(extname(file)), `Expected renderer JavaScript: ${src}`);
      assert.ok(files.has(file), `Renderer script is missing from the build graph: ${src}`);
      return files.get(file).modules;
    });
    assert.ok(modules.includes("src/renderer/bootstrap.tsx"), "Missing renderer entry script");

    const links = [...window.document.querySelectorAll('link[rel="stylesheet"][href]')];
    assert.ok(links.length > 0, "Missing renderer stylesheet");
    for (const link of links) {
      const href = new URL(link.href);
      assert.ok(href.protocol === "file:" && !href.host, `Non-local renderer stylesheet: ${href}`);
      const file = relative(directory, fileURLToPath(href)).split(sep).join("/");
      assert.match(file, /^assets\/[\w-]+\.css$/);
      assert.ok(styles.includes(file), `Stylesheet is missing from the build graph: ${href}`);
      await readOutput(resolve(directory, file));
    }
  } finally {
    window.close();
  }
});
