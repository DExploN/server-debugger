import { isBuiltin } from "node:module";
import { resolve } from "node:path";
import { defineConfig, normalizePath, type Plugin } from "vite";

const project = process.cwd();
const projectPrefix = normalizePath(project) + "/";

function buildGraph(): Plugin {
  return {
    name: "build-graph",
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle)
        .filter((output) => output.type === "chunk")
        .map((chunk) => ({
          file: chunk.fileName,
          modules: Object.keys(chunk.modules).map((id) =>
            id.startsWith(projectPrefix) ? id.slice(projectPrefix.length) : id,
          ),
          imports: chunk.imports,
          dynamicImports: chunk.dynamicImports,
        }));
      const externals = new Set(
        chunks
          .flatMap(({ imports, dynamicImports }) => [...imports, ...dynamicImports])
          .filter((id) => !Object.hasOwn(bundle, id)),
      );
      const styles = Object.values(bundle)
        .filter((output) => output.type === "asset" && output.fileName.endsWith(".css"))
        .map((output) => output.fileName);
      this.emitFile({
        type: "asset",
        fileName: "graph.json",
        source:
          JSON.stringify({ chunks, externals: [...externals].sort(), styles }, null, 2) + "\n",
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  if (
    mode !== "main" &&
    mode !== "preload" &&
    mode !== "renderer" &&
    mode !== "mockup" &&
    mode !== "project-test" &&
    mode !== "desktop-test" &&
    mode !== "workers"
  ) {
    throw new Error("Use pnpm build to build main, preload, renderer and workers.");
  }

  if (mode === "project-test" && !/^[a-f0-9-]{36}$/.test(process.env.SD_VERIFY_RUN ?? ""))
    throw new Error("Missing project verification run ID");
  const renderer = mode === "renderer";
  const mockup = mode === "mockup";
  const browser = renderer || mockup;
  const worker = mode === "workers";
  const desktopTest = mode === "desktop-test";
  const root = renderer ? resolve(project, "src/renderer") : project;
  const input = {
    main: "src/main/bootstrap.ts",
    "project-test": "tests/fixtures/codex/project-main.ts",
    preload: "src/preload/index.ts",
    renderer: "index.html",
    mockup: "mockups/demo.ts",
    workers: "src/workers/plugin.ts",
    "desktop-test": "tests/fixtures/desktop-main.ts",
  };

  return {
    root,
    define: {
      __PROJECT_TEST__: JSON.stringify(mode === "project-test" ? process.env.SD_VERIFY_RUN : false),
    },
    base: "./",
    environments: { client: { keepProcessEnv: !browser } },
    publicDir: false,
    plugins: desktopTest || mockup ? [] : [buildGraph()],
    oxc: { jsx: { runtime: "automatic" } },
    build: {
      outDir: mockup
        ? resolve(project, process.env.SD_OUT ?? ".local", "mockup")
        : resolve(
            project,
            process.env.SD_OUT ?? ".",
            "dist",
            desktopTest || mode === "project-test" ? "main" : mode,
          ),
      emptyOutDir: !desktopTest,
      // The worker contains the pinned WASM bytes and never ships in the renderer graph.
      ...(worker && { modulePreload: false, chunkSizeWarningLimit: 800 }),
      rolldownOptions: {
        input: resolve(root, input[mode]),
        // The bundled single-file variant has no URL-resolved WASM or worker assets.
        ...(worker && { transform: { define: { "import.meta": "({})" } } }),
        external(id) {
          if (id === "electron" && !browser && !worker) return true;
          if (!isBuiltin(id) && id !== "electron" && !id.startsWith("electron/")) return false;
          if (
            (mode === "main" || mode === "project-test" || mode === "workers" || desktopTest) &&
            isBuiltin(id)
          )
            return true;
          throw new Error(`Invalid ${mode} dependency: ${id}`);
        },
        output: renderer
          ? {}
          : {
              format: mockup ? "iife" : "cjs",
              entryFileNames: mockup ? "chat.js" : desktopTest ? "desktop-main.cjs" : "index.cjs",
              codeSplitting: false,
            },
      },
    },
  };
});
