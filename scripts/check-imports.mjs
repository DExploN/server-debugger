import { existsSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const allowed = {
  domain: ["domain"],
  contracts: ["contracts"],
  application: ["application", "domain", "contracts"],
  host: ["host", "application", "domain", "contracts"],
  main: ["main", "contracts", "application", "domain", "host"],
  preload: ["preload", "contracts"],
  renderer: ["renderer", "contracts", "domain"],
  workers: ["workers", "contracts", "domain"],
};

const entries = {
  main: "src/main/bootstrap.ts",
  preload: "src/preload/index.ts",
  renderer: "src/renderer/bootstrap.tsx",
  workers: "src/workers/plugin.ts",
};

const configs = {
  application: "core",
  contracts: "core",
  domain: "core",
  host: "host",
  main: "main",
  preload: "preload",
  renderer: "renderer",
  workers: "plugin",
};

const normalize = (path) => path.replaceAll(sep, "/");
const dependencyFile = (path) => /(?:^|\/)node_modules\//.test(path);
const feature = (path) => /^renderer\/features\/([^/]+)\//.exec(path)?.[1];

function layerOf(path) {
  // Only the declarations compiled into the desktop package are trusted from this directory.
  if (
    /^workspace\/plugins\/(?:cat|df|dmesg|docker-(?:exec|inspect|logs|network-inspect|ps|stats)|du|findmnt|getfacl|grep|head|hostname|journalctl|ls|lsblk|lsof|printenv|ps|sort|ss|ssh-exec|stat|systemctl-(?:show|status)|tail)\/plugin\.json$/.test(
      path,
    )
  )
    return "main";
  const layer = path.split("/")[0];
  return Object.hasOwn(allowed, layer) ? layer : undefined;
}

function platformModule(id) {
  if (id === "electron" || id.startsWith("electron/") || id === "@types/electron") {
    return "electron";
  }
  if (isBuiltin(id) || id.startsWith("node:") || id === "@types/node") return "node";
}

function allowsPlatform(layer, id, bundled = false) {
  const platform = platformModule(id);
  if (platform === "electron")
    return layer === "main" || (layer === "preload" && id === "electron");
  if (platform === "node")
    return (
      layer === "main" ||
      layer === "host" ||
      (layer === "workers" && (bundled || id === "node:process"))
    );
  return true;
}

function sourcePath(file) {
  const path = normalize(relative(process.cwd(), file));
  const fixture = "tests/fixtures/imports/";
  if (path.startsWith(fixture)) return path.slice(fixture.length);
  if (path.startsWith("src/")) return path.slice(4);
  return path;
}

function sourceImports(source) {
  const imports = [];

  function add(node, typeOnly = false, mode) {
    if (node && ts.isStringLiteralLike(node)) {
      imports.push({ specifier: node.text, node, typeOnly, mode });
    } else {
      imports.push({ error: "computed module specifier" });
    }
  }

  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      add(node.moduleSpecifier, node.importClause?.isTypeOnly);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      add(node.moduleSpecifier, node.isTypeOnly);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      add(node.moduleReference.expression, node.isTypeOnly, ts.ModuleKind.CommonJS);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node.argument.literal, true);
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        add(node.arguments[0], false, ts.ModuleKind.ESNext);
      } else if (ts.isIdentifier(node.expression) && node.expression.text === "require") {
        add(node.arguments[0], false, ts.ModuleKind.CommonJS);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(source);
  return imports;
}

function resolverFor(project) {
  const resolvers = new Map();

  return (file, layer) => {
    const config =
      ts.findConfigFile(dirname(file), (path) => ts.sys.fileExists(path)) ??
      [configs[layer] && `tsconfig.${configs[layer]}.json`, "tsconfig.base.json"]
        .filter(Boolean)
        .map((name) => resolve(project, name))
        .find(existsSync);

    if (!resolvers.has(config)) {
      let options = {
        module: ts.ModuleKind.Preserve,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        verbatimModuleSyntax: true,
      };
      if (config) {
        const { config: json, error } = ts.readConfigFile(config, (path) => ts.sys.readFile(path));
        if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, "\n"));
        const parsed = ts.parseJsonConfigFileContent(json, ts.sys, dirname(config), {}, config);
        const invalid = parsed.errors.filter(({ code }) => code !== 18002 && code !== 18003);
        if (invalid.length) {
          throw new Error(
            invalid
              .map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, "\n"))
              .join("\n"),
          );
        }
        options = parsed.options;
      }
      const cache = ts.createModuleResolutionCache(project, (path) => path, options);
      resolvers.set(config, { options, cache });
    }

    return resolvers.get(config);
  };
}

function forbiddenDeclarations(files, options, layer) {
  const forbidden = new Map();
  const program = ts.createProgram(files, options);
  for (const source of program.getSourceFiles()) {
    if (!source.isDeclarationFile) continue;
    const file = normalize(source.fileName);
    if (/(?:^|\/)node_modules\/@types\/node\//.test(file)) {
      if (!["main", "preload", "host", "workers"].includes(layer)) forbidden.set("Node", file);
    } else if (/(?:^|\/)node_modules\/(?:@types\/)?electron\//.test(file)) {
      if (layer !== "main" && layer !== "preload") forbidden.set("Electron", file);
    } else if (program.isSourceFileDefaultLibrary(source)) {
      if (/\/lib\.dom(?:\.|$)|\/node_modules\/@typescript\/lib-dom\//.test(file)) {
        if (layer !== "renderer") forbidden.set("DOM", file);
      } else if (/\/lib\.webworker(?:\.|$)/.test(file)) {
        if (layer !== "workers") forbidden.set("WebWorker", file);
      } else if (file.endsWith("/lib.scripthost.d.ts")) {
        forbidden.set("ScriptHost", file);
      }
    }
  }
  return forbidden;
}

/** @param {string[]} roots */
export function checkImports(roots) {
  if (!roots.length) throw new Error("No import roots");
  const diagnostics = new Set();
  const complete = new Set();
  const active = new Set();
  const path = [];
  const getResolver = resolverFor(process.cwd());
  const environments = new Map();

  function report(label, target) {
    diagnostics.add(`${label}: ${[...path, target].join(" -> ")}`);
  }

  function visit(file) {
    if (active.has(file)) {
      report("Import cycle", sourcePath(file));
      return;
    }
    if (complete.has(file)) return;
    const from = sourcePath(file);
    const layer = layerOf(from);
    path.push(from);
    if (!layer) {
      diagnostics.add(`Unknown source layer: ${path.join(" -> ")}`);
      path.pop();
      complete.add(file);
      return;
    }
    active.add(file);
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const { options, cache } = getResolver(file, layer);
    if (!environments.has(layer)) environments.set(layer, new Map());
    const projects = environments.get(layer);
    if (!projects.has(options)) projects.set(options, []);
    projects.get(options).push(file);

    for (const ref of source.typeReferenceDirectives) {
      const id = `@types/${ref.fileName}`;
      if (!allowsPlatform(layer, id) || !allowsPlatform(layer, ref.fileName)) {
        report("Forbidden type reference", ref.fileName);
      }
    }

    for (const edge of sourceImports(source)) {
      if (edge.error) {
        report("Unsupported import", edge.error);
        continue;
      }

      const { specifier, node, typeOnly } = edge;
      const label = typeOnly ? "Forbidden type import" : "Forbidden import";
      const mode = edge.mode ?? ts.getModeForUsageLocation(source, node, options);
      const resolved = ts.resolveModuleName(
        specifier,
        file,
        options,
        ts.sys,
        cache,
        undefined,
        mode,
      ).resolvedModule;

      if (resolved && !dependencyFile(normalize(resolved.resolvedFileName))) {
        const target = resolve(resolved.resolvedFileName);
        const to = sourcePath(target);
        const targetLayer = layerOf(to);
        if (
          !allowed[layer].includes(targetLayer) ||
          (layer === "application" && targetLayer === "contracts" && !typeOnly)
        ) {
          report(label, to);
        }
        const targetFeature = feature(to);
        if (
          targetFeature &&
          targetFeature !== feature(from) &&
          to !== `renderer/features/${targetFeature}/public.ts`
        ) {
          report("Import must use feature public.ts", to);
        }
        visit(target);
      } else {
        const packageName = resolved?.packageId?.name ?? specifier;
        const localOnly = ["domain", "contracts", "application"].includes(layer);
        if (
          localOnly ||
          (layer === "preload" && specifier !== "electron") ||
          !allowsPlatform(layer, specifier) ||
          !allowsPlatform(layer, packageName)
        ) {
          report(label, specifier);
        } else if (!resolved && !platformModule(specifier)) {
          report("Unresolved import", specifier);
        }
      }
    }

    path.pop();
    active.delete(file);
    complete.add(file);
  }

  for (const root of roots) visit(resolve(root));
  for (const [layer, projects] of environments) {
    for (const [options, files] of projects) {
      for (const [platform, file] of forbiddenDeclarations(files, options, layer)) {
        const scope = files.length === 1 ? sourcePath(files[0]) : layer;
        const declaration = normalize(relative(process.cwd(), file));
        diagnostics.add(`Forbidden ambient declarations: ${scope} -> ${platform} (${declaration})`);
      }
    }
  }
  return [...diagnostics];
}

const strings = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");

function checkBuild(project) {
  const diagnostics = [];
  for (const layer of Object.keys(entries)) {
    const file = resolve(project, process.env.SD_OUT ?? ".", "dist", layer, "graph.json");
    const graph = JSON.parse(readFileSync(file, "utf8"));
    if (
      !Array.isArray(graph?.chunks) ||
      graph.chunks.length === 0 ||
      !strings(graph.externals) ||
      graph.chunks.some(
        (chunk) =>
          typeof chunk?.file !== "string" ||
          !chunk.file ||
          !strings(chunk.modules) ||
          !strings(chunk.imports) ||
          !strings(chunk.dynamicImports),
      )
    ) {
      throw new Error(`Invalid build graph: ${file}`);
    }

    const chunks = new Set(graph.chunks.map((chunk) => chunk.file));
    const externals = new Set(graph.externals);
    for (const chunk of graph.chunks) {
      for (const id of [...chunk.imports, ...chunk.dynamicImports]) {
        if (!chunks.has(id) && !externals.has(id)) {
          diagnostics.push(`Unlisted build dependency: ${layer}/${chunk.file} -> ${id}`);
        }
      }
      for (const id of chunk.modules) {
        const modulePath = normalize(id).split("?")[0];
        const bundledLayer = modulePath.startsWith("src/") && layerOf(modulePath.slice(4));
        const browserShim =
          /__vite-browser-external|node-stdlib-browser|node-libs-browser|node-polyfills/;
        if (
          (bundledLayer && !allowed[layer].includes(bundledLayer)) ||
          !allowsPlatform(layer, modulePath) ||
          (layer === "renderer" && browserShim.test(modulePath)) ||
          ((layer === "renderer" || layer === "preload") &&
            /(?:^|\/)node_modules\/electron\//.test(modulePath))
        ) {
          diagnostics.push(`Forbidden bundled module: ${layer}/${chunk.file} -> ${id}`);
        }
      }
    }

    for (const id of externals) {
      if (!allowsPlatform(layer, id, true) || (layer === "preload" && id !== "electron")) {
        diagnostics.push(`Forbidden build external: ${layer} -> ${id}`);
      }
    }
    if (layer === "preload" && (graph.chunks.length !== 1 || !externals.has("electron"))) {
      diagnostics.push("Preload build must contain one chunk and the electron external");
    }
  }
  return diagnostics;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const project = process.cwd();
    const files = ts.sys.readDirectory(resolve(project, "src"), [
      ".ts",
      ".tsx",
      ".mts",
      ".cts",
      ".js",
      ".jsx",
      ".mjs",
      ".cjs",
    ]);
    const diagnostics = checkImports([...Object.values(entries), ...files]);
    if (diagnostics.length) throw new Error(diagnostics.join("\n"));
    diagnostics.push(...checkBuild(project));
    if (diagnostics.length) throw new Error(diagnostics.join("\n"));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
