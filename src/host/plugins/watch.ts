import type { createCatalog } from "../../application/plugins/catalog";
import { ManifestError } from "../../contracts/plugin";
import { buildPlugin, preparePlugin, type RunPlugin } from "./build";
import { listPluginBundles, readPluginSnapshot } from "./read";

export { pluginLimits } from "./build";

type Snapshot = Awaited<ReturnType<typeof readPluginSnapshot>>;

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
    { readonly fingerprint: string; retryAt?: number; building?: boolean } | undefined
  >();
  const diagnostics = new Map<string, string>();
  const installations = new Map<string, object>();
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
        if (ids.has(id) || installations.has(id) || observed.get(id) !== previous) continue;
        observed.delete(id);
        diagnostics.delete(id);
        catalog.remove(id);
      }
      for (const id of ids) {
        if (installations.has(id)) continue;
        catalog.observe(id);
        const previous = observed.get(id);
        if (!observed.has(id)) observed.set(id, undefined);
        let snapshot: Snapshot;
        try {
          snapshot = await readPluginSnapshot(projectRoot, id);
        } catch (error) {
          if (stopped) break;
          if (installations.has(id) || observed.get(id) !== previous) continue;
          observed.set(id, undefined);
          catalog.retireRead(id);
          catalog.invalidate(id);
          reportOnce(id, reason(error));
          continue;
        }
        if (stopped) break;
        if (installations.has(id) || observed.get(id) !== previous) continue;
        const { fingerprint } = snapshot;
        if (
          previous?.fingerprint === fingerprint &&
          (previous.retryAt === undefined || previous.retryAt > now())
        )
          continue;
        const attempt: NonNullable<typeof previous> = { fingerprint, building: true };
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
              attempt.building = false;
              if (result === "superseded") observed.set(id, undefined);
              else diagnostics.delete(id);
            },
            (error: unknown) => {
              if (stopped || observed.get(id) !== attempt) return;
              attempt.building = false;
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
    states(this: void) {
      return new Map(
        [...observed.keys(), ...installations.keys()].map(
          (id) =>
            [
              id,
              installations.has(id) || observed.get(id)?.building
                ? "building"
                : diagnostics.has(id)
                  ? "invalid"
                  : "ready",
            ] as const,
        ),
      );
    },
    beginInstall(this: void, id: string) {
      if (stopped || installations.has(id)) throw new Error("CONFLICT");
      const token = {};
      installations.set(id, token);
      catalog.invalidate(id);
      return (fingerprint?: string) => {
        if (installations.get(id) !== token) return;
        installations.delete(id);
        if (fingerprint !== undefined) {
          observed.set(id, { fingerprint });
          diagnostics.delete(id);
        } else if (observed.has(id)) {
          observed.set(id, undefined);
        }
      };
    },
    async close() {
      stopped = true;
      clearInterval(timer);
      for (const id of observed.keys()) catalog.invalidate(id);
      for (const id of installations.keys()) catalog.invalidate(id);
      await Promise.all(scans);
    },
  };
}
