import type { createCatalog } from "../../application/plugins/catalog";
import { ManifestError, shortExecutableRequired } from "../../contracts/plugin";
import { buildPlugin, preparePlugin, type RunPlugin } from "./build";
import { listPluginBundles, readPluginSnapshot, type PluginRoot } from "./read";

export { pluginLimits } from "./build";

type Snapshot = Awaited<ReturnType<typeof readPluginSnapshot>>;

function reason(error: unknown) {
  if (error instanceof ManifestError) {
    if (error.message === shortExecutableRequired) return error.message;
    return error.code === "INVALID" ? "INVALID_MANIFEST" : "UNSUPPORTED_SDK";
  }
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
  projectRoot: PluginRoot;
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
      const known = new Map(observed);
      const ids = new Set(await listPluginBundles(projectRoot));
      if (stopped) return;
      diagnostics.delete("");
      for (const [id, previous] of known) {
        if (ids.has(id) || observed.get(id) !== previous) continue;
        observed.delete(id);
        diagnostics.delete(id);
        catalog.remove(id);
      }
      for (const id of ids) {
        if (catalog.isStock(id)) {
          reportOnce(id, "CONFLICT");
          continue;
        }
        const previous = observed.get(id);
        if (!observed.has(id)) observed.set(id, undefined);
        let snapshot: Snapshot;
        try {
          snapshot = await readPluginSnapshot(projectRoot, id);
        } catch (error) {
          if (stopped) break;
          if (observed.get(id) !== previous) continue;
          observed.set(id, undefined);
          catalog.retireRead(id);
          catalog.invalidate(id);
          reportOnce(id, reason(error));
          continue;
        }
        if (stopped) break;
        const { fingerprint } = snapshot;
        if (
          previous?.fingerprint === fingerprint &&
          (previous.retryAt === undefined || previous.retryAt > now())
        )
          continue;
        const attempt: NonNullable<typeof previous> = { fingerprint };
        if (previous?.fingerprint !== fingerprint) catalog.retireRead(id);
        observed.set(id, attempt);
        const work = catalog
          .refresh(
            id,
            async () => ({ ...(await preparePlugin(snapshot, runPlugin, build)), fingerprint }),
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
      if (!stopped && typeof projectRoot !== "string") {
        for (const id of observed.keys()) catalog.remove(id);
        observed.clear();
      }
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
