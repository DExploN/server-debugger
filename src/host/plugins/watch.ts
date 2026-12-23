import type { createCatalog } from "../../application/plugins/catalog";
import { matchesToolInput } from "../../application/plugins/sdk-input";
import { ManifestError } from "../../contracts/plugin";
import { hasFields } from "../../contracts/shape";
import type { PluginInvocation } from "../../contracts/plugin-runtime";
import type { Scalar } from "../../contracts/sdk";
import { buildPlugin } from "./build";
import { listPluginBundles, readPluginSnapshot } from "./read";
import type { createPluginRuntime } from "./runtime";

export const pluginLimits = {
  bundleBytes: 512 * 1024,
  responseBytes: 64 * 1024,
  memoryBytes: 32 * 1024 * 1024,
  cpuMs: 1000,
  calls: 64,
  parallel: 4,
} as const;

type Snapshot = Awaited<ReturnType<typeof readPluginSnapshot>>;
type RunPlugin = ReturnType<typeof createPluginRuntime>["runPlugin"];

async function checkExamples(
  snapshot: Snapshot,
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

function reason(error: unknown) {
  if (error instanceof ManifestError)
    return error.code === "INVALID" ? "INVALID_MANIFEST" : "UNSUPPORTED_SDK";
  if (error instanceof SyntaxError) return "INVALID_JSON";
  if (
    error instanceof Error &&
    [
      "INPUT_MISMATCH",
      "ID_MISMATCH",
      "INVALID_EXAMPLES",
      "CONTRACT_FAILED",
      "ISOLATION_UNAVAILABLE",
      "INVALID",
      "UNSUPPORTED",
      "IMPORT_DENIED",
      "INVALID_SOURCE",
      "TYPE_ERROR",
      "SOURCE_LIMIT",
    ].includes(error.message)
  )
    return error.message;
  return "UNREADABLE";
}

export function watchPlugins({
  projectRoot,
  catalog,
  report,
  runPlugin,
  build = buildPlugin,
  intervalMs = 500,
  now = Date.now,
}: {
  projectRoot: string;
  catalog: ReturnType<typeof createCatalog>;
  report(this: void, id: string, reason: string): void;
  runPlugin?: RunPlugin;
  build?: typeof buildPlugin;
  intervalMs?: number;
  now?: () => number;
}) {
  // Reopen from the root on each scan so directory replacement cannot strand the watcher.
  const observed = new Map<
    string,
    { readonly fingerprint: string; retryAt?: number } | undefined
  >();
  const diagnostics = new Map<string, string>();
  const scans = new Set<Promise<void>>();
  let stopped = false;
  let reading = false;

  function reportOnce(id: string, message: string) {
    if (diagnostics.get(id) === message) return;
    diagnostics.set(id, message);
    report(id, message);
  }

  async function reconcile() {
    if (stopped || reading) return;
    reading = true;
    const builds: Promise<void>[] = [];
    try {
      const ids = new Set(await listPluginBundles(projectRoot));
      if (stopped) return;
      diagnostics.delete("");
      for (const id of observed.keys()) {
        if (ids.has(id)) continue;
        observed.delete(id);
        diagnostics.delete(id);
        catalog.remove(id);
      }
      for (const id of ids) {
        if (!observed.has(id)) observed.set(id, undefined);
        let snapshot: Snapshot;
        try {
          snapshot = await readPluginSnapshot(projectRoot, id);
        } catch (error) {
          if (stopped) break;
          observed.set(id, undefined);
          catalog.invalidate(id);
          reportOnce(id, reason(error));
          continue;
        }
        if (stopped) break;
        const { raw, fingerprint, source } = snapshot;
        const previous = observed.get(id);
        if (
          previous?.fingerprint === fingerprint &&
          (previous.retryAt === undefined || previous.retryAt > now())
        )
          continue;
        const attempt: NonNullable<typeof previous> = { fingerprint };
        observed.set(id, attempt);
        const work = catalog
          .refresh(
            id,
            async () => {
              if (!source) return { raw };
              if (!runPlugin) throw new Error("ISOLATION_UNAVAILABLE");
              const bundle = await build(source);
              await checkExamples(snapshot, bundle, runPlugin);
              return { raw, bundle };
            },
            async () => {
              try {
                return (await readPluginSnapshot(projectRoot, id)).fingerprint === fingerprint;
              } catch {
                return false;
              }
            },
          )
          .then(
            (result) => {
              if (observed.get(id) !== attempt || stopped) return;
              if (result === "superseded") observed.set(id, undefined);
              else diagnostics.delete(id);
            },
            (error: unknown) => {
              if (stopped || observed.get(id) !== attempt) return;
              const failure = reason(error);
              if (failure === "ISOLATION_UNAVAILABLE") attempt.retryAt = now() + 1000;
              reportOnce(id, failure);
            },
          );
        builds.push(work);
      }
    } catch (error) {
      if (!stopped) reportOnce("", reason(error));
    } finally {
      reading = false;
    }
    await Promise.all(builds);
  }

  function scan() {
    const work = reconcile().finally(() => scans.delete(work));
    scans.add(work);
    return work;
  }
  const ready = scan();
  const timer = setInterval(() => {
    scan().catch((error: unknown) => reportOnce("", reason(error)));
  }, intervalMs);
  timer.unref();
  return {
    ready,
    scan,
    async close() {
      stopped = true;
      clearInterval(timer);
      for (const id of observed.keys()) catalog.invalidate(id);
      await Promise.all(scans);
    },
  };
}
