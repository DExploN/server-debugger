import { createDiagnosticCatalog } from "../application/agent/diagnostic-catalog";
import { createCompiledPluginInvoker } from "../application/plugins/invoke";
import { pluginLimits, watchPlugins } from "../host/plugins/watch";

export async function openDiagnosticPlugins(
  ports: Omit<Parameters<typeof createDiagnosticCatalog>[0], "run">,
  project?: Omit<Parameters<typeof watchPlugins>[0], "catalog" | "runPlugin">,
  runPlugin?: Parameters<typeof watchPlugins>[0]["runPlugin"],
) {
  const watcher =
    project &&
    watchPlugins({
      ...project,
      catalog: ports.catalog,
      ...(runPlugin && { runPlugin }),
    });
  await watcher?.ready;
  return {
    watcher,
    tools: createDiagnosticCatalog({
      ...ports,
      ...(runPlugin && {
        run: createCompiledPluginInvoker(ports.catalog.acquire, pluginLimits, runPlugin),
      }),
    }),
  };
}
