import { createRequire } from "node:module";
import { basename, dirname, join, posix } from "node:path";
import type ts from "typescript";
import { matchesToolInput } from "../../application/plugins/sdk-input";
import type { ToolSpec } from "../../contracts/plugin";
import {
  sdkModule,
  type PluginInvocation,
  type PluginLimits,
  type PluginRunReply,
} from "../../contracts/plugin-runtime";
import type { Scalar } from "../../contracts/sdk";
import { hasFields } from "../../contracts/shape";

export interface SourceSet {
  readonly entry: string;
  readonly files: Readonly<Record<string, Uint8Array>>;
}

export interface Bundle {
  readonly entry: string;
  readonly modules: Readonly<Record<string, string>>;
}

const sdkDeclaration = "/sdk.d.ts";
const sourceRoot = "/source/";
const maxSourceBytes = 128 * 1024;
const maxSourceFiles = 64;

class BuildError extends Error {
  constructor(readonly code: "IMPORT_DENIED" | "INVALID_SOURCE" | "TYPE_ERROR" | "SOURCE_LIMIT") {
    super(code);
  }
}

function resolveImport(from: string, specifier: string, files: ReadonlyMap<string, string>) {
  if (specifier === sdkModule) return sdkDeclaration;
  if (!/^\.\.?\/[\w./-]+\.ts$/.test(specifier)) return;
  const path = posix.resolve(posix.dirname(from), specifier);
  if (!path.startsWith(sourceRoot)) return;
  if (files.has(path)) return path;
}

function checkImports(
  ts: typeof import("typescript"),
  source: ts.SourceFile,
  files: ReadonlyMap<string, string>,
) {
  if (
    source.referencedFiles.length ||
    source.typeReferenceDirectives.length ||
    source.libReferenceDirectives.length
  )
    throw new BuildError("IMPORT_DENIED");

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier;
      if (
        specifier &&
        (!ts.isStringLiteral(specifier) || !resolveImport(source.fileName, specifier.text, files))
      )
        throw new BuildError("IMPORT_DENIED");
    } else if (
      ts.isImportEqualsDeclaration(node) ||
      ts.isImportTypeNode(node) ||
      ts.isModuleDeclaration(node) ||
      node.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) ||
      (ts.isIdentifier(node) && node.text === "require")
    ) {
      throw new BuildError("IMPORT_DENIED");
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

export async function buildPlugin(input: SourceSet, compilerRoot?: string): Promise<Bundle> {
  if (Object.keys(input).some((key) => key !== "entry" && key !== "files"))
    throw new BuildError("INVALID_SOURCE");
  const entries = Object.entries(input.files);
  if (entries.length > maxSourceFiles) throw new BuildError("SOURCE_LIMIT");
  const files = new Map<string, string>();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  for (const [name, source] of entries) {
    if (!/^(?:[\w-]+\/)*[\w-]+\.ts$/.test(name) || !(source instanceof Uint8Array))
      throw new BuildError("INVALID_SOURCE");
    bytes += source.byteLength;
    if (bytes > maxSourceBytes) throw new BuildError("SOURCE_LIMIT");
    try {
      files.set(sourceRoot + name, decoder.decode(source));
    } catch {
      throw new BuildError("INVALID_SOURCE");
    }
  }
  const entry = sourceRoot + input.entry;
  if (!files.has(entry)) throw new BuildError("INVALID_SOURCE");

  const requireCompiler = createRequire(join(compilerRoot ?? process.cwd(), "package.json"));
  const compiler = requireCompiler.resolve(
    compilerRoot ? join(compilerRoot, "node_modules/typescript") : "typescript",
  );
  const ts = requireCompiler(compiler) as typeof import("typescript");

  for (const [path, code] of files) {
    if (/@ts-(?:ignore|expect-error|nocheck)\b/.test(code)) throw new BuildError("TYPE_ERROR");
    checkImports(ts, ts.createSourceFile(path, code, ts.ScriptTarget.ES2022, true), files);
  }

  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    lib: ["lib.es2022.d.ts"],
    types: [],
    strict: true,
    allowImportingTsExtensions: true,
    moduleDetection: ts.ModuleDetectionKind.Force,
    noEmit: true,
  };
  const host = ts.createCompilerHost(options);
  const trustedLib = dirname(compiler);
  host.getDefaultLibLocation = () => trustedLib;
  host.getDefaultLibFileName = (opts) => join(trustedLib, ts.getDefaultLibFileName(opts));
  const readCompilerFile = host.readFile.bind(host);
  host.readFile = (file) => {
    if (file === sdkDeclaration)
      return "export function request(message: unknown): Promise<unknown>;";
    if (files.has(file)) return files.get(file);
    if (/^lib\.[\w.]+\.d\.ts$/.test(basename(file)) && dirname(file) === trustedLib)
      return readCompilerFile(join(trustedLib, basename(file)));
  };
  host.fileExists = (file) => host.readFile(file) !== undefined;
  host.resolveModuleNames = (names, from) =>
    names.map((name) => {
      const resolvedFileName = resolveImport(from, name, files);
      return resolvedFileName
        ? { resolvedFileName, extension: name === sdkModule ? ts.Extension.Dts : ts.Extension.Ts }
        : undefined;
    });
  const program = ts.createProgram([...files.keys()], options, host);
  if (ts.getPreEmitDiagnostics(program).length) throw new BuildError("TYPE_ERROR");
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(entry);
  const module = source && checker.getSymbolAtLocation(source);
  const run = module && checker.getExportsOfModule(module).find(({ name }) => name === "default");
  if (
    !source ||
    !run ||
    checker.getTypeOfSymbolAtLocation(run, source).getCallSignatures().length === 0
  )
    throw new BuildError("TYPE_ERROR");

  const modules = Object.fromEntries(
    [...files].map(([path, code]) => [
      path,
      ts.transpileModule(code, { compilerOptions: options, fileName: path }).outputText,
    ]),
  );
  return Object.freeze({ entry, modules: Object.freeze(modules) });
}

export const pluginLimits = {
  bundleBytes: 512 * 1024,
  responseBytes: 64 * 1024,
  memoryBytes: 32 * 1024 * 1024,
  cpuMs: 1000,
  calls: 64,
  parallel: 4,
} as const;

interface Candidate {
  readonly raw: unknown;
  readonly spec: ToolSpec;
  readonly source?: SourceSet;
  readonly examples?: unknown;
}
export type RunPlugin = (
  bundle: Bundle,
  invocation: PluginInvocation,
  limits: PluginLimits,
) => Promise<PluginRunReply>;

async function checkExamples(
  snapshot: Candidate,
  bundle: Awaited<ReturnType<typeof buildPlugin>>,
  run: RunPlugin,
) {
  const { examples, spec } = snapshot;
  if (!Array.isArray(examples) || examples.length < 1 || examples.length > 8)
    throw new Error("INVALID_EXAMPLES");
  for (const example of examples as unknown[]) {
    if (
      !hasFields(example, "args", "stdout") ||
      typeof example.stdout !== "string" ||
      Buffer.byteLength(example.stdout) > spec.result.maxBytes ||
      example.args === null ||
      typeof example.args !== "object" ||
      Array.isArray(example.args) ||
      !matchesToolInput(spec.input, example.args as Record<string, Scalar>)
    )
      throw new Error("INVALID_EXAMPLES");

    let active = true;
    let requested = false;
    const invocation: PluginInvocation = {
      args: example.args as Record<string, Scalar>,
      current: () => active,
      subscribe: () => () => {},
      handleSdk() {
        requested = true;
        return Promise.resolve({ ok: false, code: "DENIED" });
      },
      revoke() {
        active = false;
      },
    };
    const reply = await run(bundle, invocation, pluginLimits);
    if (!reply.ok && reply.code === "ISOLATION_UNAVAILABLE") throw new Error(reply.code);
    if (requested || !reply.ok || reply.stdout !== example.stdout)
      throw new Error("CONTRACT_FAILED");
  }
}

export async function preparePlugin(
  snapshot: Candidate,
  runPlugin?: RunPlugin,
  build = buildPlugin,
) {
  const { raw, source } = snapshot;
  if (!source) return { raw };
  if (!runPlugin) throw new Error("ISOLATION_UNAVAILABLE");
  const bundle = await build(source);
  await checkExamples(snapshot, bundle, runPlugin);
  return { raw, bundle };
}
