import { cp, mkdir, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createDevelopment } from "../../src/application/agent/development";
import { createCatalog } from "../../src/application/plugins/catalog";
import type { Session } from "../../src/application/session";
import { parseManifest } from "../../src/contracts/plugin";
import { watchPlugins } from "../../src/host/plugins/watch";
import { createPluginWorkspace } from "../../src/host/plugins/workspace";

export async function desktopStudio(directory: string, session: Session) {
  const projectRoot = join(directory, "studio-project");
  await mkdir(projectRoot);
  await cp("plugins", join(projectRoot, "plugins"), { recursive: true });
  await mkdir(join(projectRoot, "plugins/pipeline"));
  await mkdir(join(projectRoot, "plugins/container-restart"));
  const catalog = createCatalog(parseManifest);
  const watcher = watchPlugins({ projectRoot, catalog, report() {} });
  await watcher.ready;
  let pause: { entered: boolean; release: PromiseWithResolvers<void> } | undefined;
  const workspace = createPluginWorkspace({
    projectRoot,
    stateRoot: directory,
    catalog,
    installer: join(__dirname, "../workers/plugin-install"),
    beginInstall: watcher.beginInstall,
    states: watcher.states,
    async beforeManifest() {
      const gate = pause;
      if (gate) gate.entered = true;
      await gate?.release.promise;
    },
  });
  const sshSources: (string | undefined)[] = [];
  const sqlDrafts: string[] = [];
  const studio = {
    ...workspace,
    async editPlugin(...args: Parameters<typeof workspace.editPlugin>) {
      const draft = await workspace.editPlugin(...args);
      const origin = args[0].resolution?.plan.action.kind;
      if (origin === "ssh") sshSources.push(draft.source ?? undefined);
      if (origin === "sql") sqlDrafts.push(draft.purpose);
      return draft;
    },
  };
  const requests: string[] = [];
  const development = createDevelopment(
    workspace,
    async (_files, current) => {
      if (!current()) throw new Error("DENIED");
      const closed = Promise.withResolvers<void>();
      return {
        threadId: "fixture-development",
        ephemeral: true,
        closed: closed.promise,
        close: () => {
          closed.resolve();
          return Promise.resolve();
        },
        onEvent: () => () => {},
        interrupt: () => Promise.resolve(),
        startTurn(input, authorized) {
          if (!authorized()) throw new Error("DENIED");
          requests.push(input);
          return Promise.resolve({
            id: `fixture-dev-${requests.length}`,
            status: "completed",
            messages: [
              { id: "reply", role: "assistant", text: "Параметры проверены", complete: true },
            ],
          });
        },
      };
    },
    () => () => {},
  );
  return {
    studio,
    development,
    sshSources,
    sqlDrafts,
    controls: {
      requests: () => requests,
      search(chatId: string, term: string) {
        return catalog.search(session.scope(chatId), term);
      },
      async invalidateDraft(id: string) {
        const copy = await workspace.readDraft(id);
        if (!copy) throw new Error("Missing draft");
        await workspace.editDraft(id, copy.base, { ...copy.files, "plugin.json": "{" });
      },
      async restoreDraft(id: string) {
        const copy = await workspace.readDraft(id);
        if (!copy || id !== "nginx-logs") throw new Error("Missing draft");
        const manifest = await readFile(
          join(projectRoot, "plugins/nginx-logs/plugin.json"),
          "utf8",
        );
        await workspace.editDraft(id, copy.base, { ...copy.files, "plugin.json": manifest });
      },
      pausePublication() {
        pause = { entered: false, release: Promise.withResolvers() };
      },
      publicationEntered() {
        return pause?.entered ?? false;
      },
      async deleteBundle(id: string) {
        if (id !== "nginx-logs") throw new Error("Unexpected fixture ID");
        await rm(join(projectRoot, "plugins", id), { recursive: true });
        await watcher.scan();
      },
      resumePublication() {
        pause?.release.resolve();
        pause = undefined;
      },
    },
  };
}
