import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";
import type { createCatalog } from "../../application/plugins/catalog";
import {
  createDrafts,
  updateDraft,
  isPublicDraftSource,
  type Draft,
  type DraftSource,
} from "../../application/plugins/drafts";
import {
  isDraftBase,
  isDraftId,
  isDraftFields,
  type Draft as DraftView,
  type DraftFields,
  type DraftUpdate,
  type PluginCard,
  type PublishResult,
} from "../../contracts/development";
import { isDraftPath, isWritableDraftPath } from "../../contracts/draft-path";
import { parseManifest, parsePluginInput } from "../../contracts/plugin";
import { matchesToolInput } from "../../application/plugins/sdk-input";
import { hasFields } from "../../contracts/shape";
import type { Scalar } from "../../contracts/sdk";
import { child, directoryFlags, openRoot, readBundleSnapshot, readBytes } from "./read";
import { preparePlugin, type RunPlugin } from "./build";
import type { watchPlugins } from "./watch";

type Files = Readonly<Record<string, string>>;
interface WorkingCopy {
  readonly draft: Draft;
  readonly base: string | null;
  readonly generation: string;
  readonly files: Files;
  readonly fields?: DraftFields;
  readonly sourceWithheld?: true;
}

const manifest = "plugin.json";
const cases = "tests/cases.json";
const busy = new Set<string>();
const maxBytes = 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const absent = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "ENOENT";

function draftId(id: string) {
  if (!isDraftId(id)) throw new Error("INVALID");
}

function checkFiles(files: unknown): Files {
  if (!files || typeof files !== "object" || Array.isArray(files)) throw new Error("INVALID");
  const entries = Object.entries(files);
  let bytes = 0;
  if (entries.length > 67) throw new Error("INVALID");
  for (const [path, text] of entries) {
    if (!isDraftPath(path) || typeof text !== "string") throw new Error("INVALID");
    bytes += Buffer.byteLength(text);
    if (bytes > maxBytes) throw new Error("INVALID");
  }
  return Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : a === b ? 0 : 1))) as Files;
}

function openBundle(parent: FileHandle, id: string) {
  return open(child(parent, id), directoryFlags).catch((error: unknown) => {
    if (!absent(error)) throw error;
    return undefined;
  });
}

function fingerprint(files: Files) {
  return createHash("sha256").update(JSON.stringify(files)).digest("hex");
}

async function sameDirectory(path: string, directory: FileHandle) {
  const [actual, expected] = await Promise.all([
    lstat(path).catch((error: unknown) => {
      if (!absent(error)) throw error;
      return undefined;
    }),
    directory.stat(),
  ]);
  if (!actual) return false;
  return actual.isDirectory() && actual.dev === expected.dev && actual.ino === expected.ino;
}

async function readTree(bundle: FileHandle) {
  const files: Record<string, string> = Object.create(null) as Record<string, string>;
  let remaining = maxBytes;
  let entries = 0;
  async function collect(directory: FileHandle, prefix: string) {
    for (const entry of await readdir(child(directory, "."), { withFileTypes: true })) {
      const path = prefix + entry.name;
      if (++entries > 128 || path.length > 256) throw new Error("INVALID");
      if (entry.isDirectory() && /^[\w-]+$/.test(entry.name)) {
        await using sub = await open(child(directory, entry.name), directoryFlags);
        const before = Object.keys(files).length;
        await collect(sub, path + "/");
        if (Object.keys(files).length === before) throw new Error("INVALID");
      } else {
        if (!isDraftPath(path)) throw new Error("INVALID");
        const bytes = await readBytes(directory, entry.name, remaining);
        remaining -= bytes.length;
        files[path] = decoder.decode(bytes);
      }
    }
  }
  await collect(bundle, "");
  return checkFiles(files);
}

function snapshot(bundle: FileHandle, id: string, files: Files) {
  return readBundleSnapshot(bundle, id, (path, limit) => {
    const text = files[path];
    if (typeof text !== "string" || Buffer.byteLength(text) > limit) throw new Error("INVALID");
    return Promise.resolve(Buffer.from(text));
  });
}

async function createFile(directory: FileHandle, path: string, text: string): Promise<void> {
  const [name, ...rest] = path.split("/");
  if (!name) throw new Error("INVALID");
  const destination = child(directory, name);
  if (rest.length) {
    await mkdir(destination).catch(allowExists);
    await using subdirectory = await open(destination, directoryFlags);
    await createFile(subdirectory, rest.join("/"), text);
    return;
  }
  await using file = await open(destination, "wx", 0o644);
  await file.writeFile(text);
}

function allowExists(error: unknown) {
  if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
}

async function checkTree(parent: FileHandle, id: string, pinned: FileHandle, expected: string) {
  const path = child(parent, id);
  if (
    !(await sameDirectory(path, pinned)) ||
    fingerprint(await readTree(pinned)) !== expected ||
    !(await sameDirectory(path, pinned))
  )
    throw new Error("CONFLICT");
}

async function clearVerifiedTree(directory: FileHandle, files: Files) {
  const folders = new Set<string>();
  for (const [path, text] of Object.entries(files)) {
    const slash = path.indexOf("/");
    if (slash !== -1) {
      folders.add(path.slice(0, slash));
      continue;
    }
    const bytes = await readBytes(directory, path, maxBytes);
    if (decoder.decode(bytes) !== text) throw new Error("CONFLICT");
    await unlink(child(directory, path));
  }
  for (const folder of folders) {
    const path = child(directory, folder);
    await using subdirectory = await open(path, directoryFlags);
    await clearVerifiedTree(
      subdirectory,
      Object.fromEntries(
        Object.entries(files)
          .filter(([file]) => file.startsWith(folder + "/"))
          .map(([file, text]) => [file.slice(folder.length + 1), text]),
      ),
    );
    if (await sameDirectory(path, subdirectory)) await rmdir(path);
  }
}

export function createPluginWorkspace({
  projectRoot,
  stateRoot,
  catalog,
  installer,
  runPlugin,
  build,
  beforeManifest,
  beginInstall,
  states = () => new Map(),
}: {
  projectRoot: string;
  stateRoot: string;
  catalog: ReturnType<typeof createCatalog>;
  installer: string;
  runPlugin?: RunPlugin;
  build?: Parameters<typeof preparePlugin>[2];
  beforeManifest?: () => Promise<void>;
  beginInstall: ReturnType<typeof watchPlugins>["beginInstall"];
  states?: ReturnType<typeof watchPlugins>["states"];
}) {
  async function privateDirectory() {
    const directory = join(stateRoot, "plugin-drafts");
    await mkdir(directory, { mode: 0o700 }).catch(allowExists);
    await using parent = await openRoot(directory);
    const { uid, mode } = await parent.stat();
    if (uid !== process.getuid?.() || (mode & 0o077) !== 0) throw new Error("UNAVAILABLE");
    const project = child(
      parent,
      createHash("sha256")
        .update(await realpath(projectRoot))
        .digest("hex"),
    );
    await mkdir(project, { mode: 0o700 }).catch(allowExists);
    return await open(project, directoryFlags);
  }

  async function read(directory: FileHandle, id: string): Promise<WorkingCopy | undefined> {
    const bytes = await readBytes(directory, id, 8 * maxBytes).catch((error: unknown) => {
      if (!absent(error)) throw error;
      return undefined;
    });
    if (!bytes) return;
    const copy: unknown = JSON.parse(decoder.decode(bytes));
    const fieldsKey = "fields";
    const withheldKey = "sourceWithheld";
    const optional =
      copy && typeof copy === "object"
        ? ([fieldsKey, withheldKey] as const).filter((key) => Object.hasOwn(copy, key))
        : [];
    if (
      !hasFields(copy, "draft", "base", "generation", "files", ...optional) ||
      (Object.hasOwn(copy, fieldsKey) && !isDraftFields(copy.fields)) ||
      (Object.hasOwn(copy, withheldKey) && copy.sourceWithheld !== true) ||
      !isDraftBase(copy.base) ||
      typeof copy.generation !== "string" ||
      !/^[a-f0-9-]{36}$/.test(copy.generation)
    )
      throw new Error("INVALID");
    const { draft } = copy;
    const fields = ["id", "name", "description", "parameters", "output"] as const;
    if (
      (!hasFields(draft, ...fields) && !hasFields(draft, ...fields, "source")) ||
      draft.id !== id ||
      typeof draft.name !== "string" ||
      !draft.name.trim() ||
      draft.name.length > 128 ||
      typeof draft.description !== "string" ||
      !draft.description.trim() ||
      draft.description.length > 4096 ||
      (draft.output !== "text" && draft.output !== "json")
    )
      throw new Error("INVALID");
    const source = "source" in draft ? draft.source : undefined;
    if (
      source !== undefined &&
      (copy.base !== null ||
        !isPublicDraftSource(source) ||
        (draft.output === "json") !== source.startsWith("SELECT "))
    )
      throw new Error("INVALID");
    return {
      ...(isDraftFields(copy.fields) && { fields: copy.fields }),
      ...(copy.sourceWithheld === true && { sourceWithheld: true as const }),
      base: copy.base,
      generation: copy.generation,
      files: checkFiles(copy.files),
      draft: {
        id,
        name: draft.name,
        description: draft.description,
        output: draft.output,
        parameters: parsePluginInput(draft.parameters, id),
        ...(typeof source === "string" && { source }),
      },
    };
  }

  async function persist(
    directory: FileHandle,
    copy: Omit<WorkingCopy, "generation">,
    current = () => true,
  ) {
    const temp = child(directory, "." + randomUUID());
    await using file = await open(temp, "wx", 0o600);
    try {
      const next = { ...copy, generation: randomUUID() };
      await file.writeFile(JSON.stringify(next));
      if (!current()) throw new Error("DENIED");
      await rename(temp, child(directory, copy.draft.id));
      return next;
    } finally {
      await unlink(temp).catch(() => {});
    }
  }

  async function exclusive<T>(id: string, work: () => Promise<T>) {
    draftId(id);
    const key = JSON.stringify([await realpath(projectRoot), id]);
    if (busy.has(key)) throw new Error("CONFLICT");
    busy.add(key);
    try {
      return await work();
    } finally {
      busy.delete(key);
    }
  }

  const drafts = createDrafts({
    async read(id) {
      await using directory = await privateDirectory();
      return (await read(directory, id))?.draft;
    },
    create(draft, fromProposal, current, requireInstalled = false) {
      return exclusive(draft.id, async () => {
        const { id } = draft;
        await using directory = await privateDirectory();
        if (await read(directory, id)) throw new Error("CONFLICT");
        await using root = await openRoot(projectRoot);
        await using plugins = await open(child(root, "plugins"), directoryFlags);
        await using existing = await openBundle(plugins, id);
        if (requireInstalled && !existing) throw new Error("CONFLICT");
        const files = existing ? await readTree(existing) : {};
        // A proposal opens a new ID, never an existing utility's working copy.
        if (existing && fromProposal) throw new Error("CONFLICT");
        const spec = existing && (await snapshot(existing, id, files)).spec;
        const metadata: Draft = spec
          ? {
              id,
              name: spec.name,
              description: spec.description,
              parameters: spec.input,
              output: spec.result.type,
            }
          : draft;
        await persist(
          directory,
          {
            draft: metadata,
            ...(fromProposal && draft.source === undefined && { sourceWithheld: true as const }),
            base: existing ? fingerprint(files) : null,
            files,
          },
          current,
        );
        return metadata;
      });
    },
  });

  function safe(error: unknown): never {
    const message = error instanceof Error ? error.message : "";
    throw new Error(["DENIED", "INVALID", "CONFLICT"].includes(message) ? message : "UNAVAILABLE");
  }

  function view(copy: WorkingCopy): DraftView {
    const { draft, fields, base, generation, sourceWithheld } = copy;
    let spec;
    try {
      const manifestText = copy.files[manifest];
      if (manifestText !== undefined) spec = parseManifest(JSON.parse(manifestText));
    } catch {
      // An unfinished manifest remains editable and is checked again at publication.
    }
    if (spec?.id !== draft.id) spec = undefined;
    return {
      id: draft.id,
      base,
      revision: generation,
      name: fields?.name ?? spec?.name ?? draft.name,
      purpose: fields?.purpose ?? spec?.description ?? draft.description,
      parameters: spec?.input ?? draft.parameters,
      output: spec?.result.type ?? draft.output,
      source: draft.source ?? null,
      sourceWithheld: sourceWithheld === true,
      turns: [],
    };
  }

  async function readView(id: string, current: () => boolean) {
    draftId(id);
    await using directory = await privateDirectory();
    const copy = await read(directory, id);
    if (!current() || !copy) throw new Error("DENIED");
    return view(copy);
  }

  async function editPlugin(source: DraftSource, current: () => boolean) {
    draftId(source.id);
    await drafts.openDraft(source, current);
    return readView(source.id, current);
  }

  return {
    editPlugin,
    readView,
    async listPlugins(): Promise<PluginCard[]> {
      await using directory = await privateDirectory();
      const copies = new Map<string, Draft>();
      for (const id of await readdir(child(directory, "."))) {
        if (!isDraftId(id)) continue;
        const copy = await read(directory, id).catch(() => undefined);
        if (copy) copies.set(id, copy.draft);
      }
      const observed = states();
      const published = new Map(catalog.published().map((tool) => [tool.id, tool]));
      return [...new Set([...published.keys(), ...observed.keys(), ...copies.keys()])]
        .filter(isDraftId)
        .sort()
        .map((id) => {
          const active = published.get(id);
          const draft = copies.get(id);
          const status = observed.get(id);
          return {
            id,
            name: active?.name ?? draft?.name ?? id,
            purpose: active?.description ?? draft?.description ?? id,
            version: active?.version ?? null,
            revision: active?.revision ?? null,
            status:
              status === "ready" && !active
                ? "missing"
                : (status ?? (active ? "ready" : "missing")),
            draft: draft !== undefined,
          };
        });
    },
    async updateDraft(
      id: string,
      revision: string,
      fields: DraftFields,
      current: () => boolean,
    ): Promise<DraftUpdate> {
      try {
        return await exclusive(id, async () => {
          if (!current()) throw new Error("DENIED");
          await using directory = await privateDirectory();
          const copy = await read(directory, id);
          const draft = updateDraft(id, revision, fields, copy);
          if (!copy) throw new Error("CONFLICT");
          const next = await persist(
            directory,
            {
              ...copy,
              draft,
              fields: { name: draft.name, purpose: draft.description },
            },
            current,
          );
          return view(next);
        });
      } catch (error) {
        if (error instanceof Error && (error.message === "CONFLICT" || error.message === "INVALID"))
          return { code: error.message };
        safe(error);
      }
    },
    async openDraft(this: void, source: DraftSource, current = () => true) {
      draftId(source.id);
      return await drafts.openDraft(source, current).catch(safe);
    },
    async readDraft(id: string) {
      draftId(id);
      try {
        await using directory = await privateDirectory();
        return await read(directory, id);
      } catch (error) {
        safe(error);
      }
    },
    editDraft(id: string, base: string | null, files: Files) {
      const edited = checkFiles(files);
      return exclusive(id, async () => {
        await using directory = await privateDirectory();
        const copy = await read(directory, id);
        if (!copy || copy.base !== base) throw new Error("CONFLICT");
        await persist(directory, { ...copy, files: edited });
      }).catch(safe);
    },
    editDevelopmentFile(
      id: string,
      base: string | null,
      path: string,
      text: string | null,
      current: () => boolean,
    ) {
      if (text === null ? !isDraftPath(path) : !isWritableDraftPath(path))
        throw new Error("INVALID");
      return exclusive(id, async () => {
        if (!current()) throw new Error("DENIED");
        await using directory = await privateDirectory();
        const copy = await read(directory, id);
        if (!copy || copy.base !== base) throw new Error("CONFLICT");
        const files = { ...copy.files };
        if (text === null) delete files[path];
        else files[path] = text;
        await persist(directory, { ...copy, files: checkFiles(files) }, current);
        return text === null ? null : createHash("sha256").update(text).digest("hex");
      }).catch(safe);
    },
    async saveDraft(
      id: string,
      base: string | null,
      authorized = () => true,
      revision?: string,
    ): Promise<PublishResult> {
      try {
        return await exclusive(id, async () => {
          if (!authorized()) return { code: "UNAVAILABLE" };
          await using directory = await privateDirectory();
          const copy = await read(directory, id);
          if (
            !copy ||
            copy.base !== base ||
            (revision !== undefined && copy.generation !== revision)
          )
            return { code: "CONFLICT" };
          const originalManifest = copy.files[manifest];
          if (originalManifest === undefined) return { code: "INVALID" };
          const raw: unknown = JSON.parse(originalManifest);
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { code: "INVALID" };
          const manifestText = copy.fields
            ? JSON.stringify(
                {
                  ...raw,
                  name: copy.fields.name,
                  description: copy.fields.purpose,
                },
                null,
                2,
              ) + "\n"
            : originalManifest;
          const files = checkFiles({ ...copy.files, [manifest]: manifestText });

          await using root = await openRoot(projectRoot);
          await using plugins = await open(child(root, "plugins"), directoryFlags);
          const original = await openBundle(plugins, id).catch(() => {
            throw new Error("CONFLICT");
          });
          await using previous = original;
          const oldFiles =
            previous &&
            (await readTree(previous).catch(() => {
              throw new Error("CONFLICT");
            }));
          if ((oldFiles ? fingerprint(oldFiles) : null) !== base) return { code: "CONFLICT" };
          const stagePath = await mkdtemp(child(plugins, ".draft-"));
          await using stage = await open(stagePath, directoryFlags);
          const bundlePath = child(stage, id);
          await mkdir(bundlePath);
          await using bundle = await open(bundlePath, directoryFlags);
          for (const [path, text] of Object.entries(files)) {
            if (path !== manifest) await createFile(bundle, path, text);
          }
          await beforeManifest?.();
          if (
            !(await sameDirectory(stagePath, stage)) ||
            !(await sameDirectory(bundlePath, bundle))
          )
            throw new Error("CONFLICT");
          await createFile(bundle, manifest, manifestText);
          const candidate = await snapshot(bundle, id, files);
          for (const path of Object.keys(files)) {
            if (path === manifest || path === cases) continue;
            if (candidate.spec.program && Object.hasOwn(candidate.spec.program.files, path))
              continue;
            throw new Error("INVALID");
          }
          if (files[cases] !== undefined) checkInputCases(candidate.spec.input, files[cases]);
          const expected = fingerprint(files);
          const checkRoot = async () => {
            if (
              !(await sameDirectory(projectRoot, root)) ||
              !(await sameDirectory(child(root, "plugins"), plugins)) ||
              !(await sameDirectory(stagePath, stage))
            )
              throw new Error("CONFLICT");
          };
          const checkGeneration = async () => {
            if ((await read(directory, id))?.generation !== copy.generation)
              throw new Error("CONFLICT");
          };
          const install = (
            from: FileHandle,
            to: FileHandle,
            incoming: FileHandle,
            outgoing?: FileHandle,
          ) =>
            spawnSync(installer, [id, outgoing ? "replace" : "new"], {
              stdio: [
                "ignore",
                "ignore",
                "ignore",
                from.fd,
                to.fd,
                incoming.fd,
                ...(outgoing ? [outgoing.fd] : []),
              ],
              env: {},
            }).status;

          if (!authorized()) return { code: "UNAVAILABLE" };
          const prepared = await preparePlugin(
            candidate,
            runPlugin &&
              ((bundle, invocation, limits) => {
                if (!authorized()) throw new Error("UNAVAILABLE");
                return runPlugin(
                  bundle,
                  { ...invocation, current: () => authorized() && invocation.current() },
                  limits,
                );
              }),
            build,
          );
          if (!authorized()) return { code: "UNAVAILABLE" };
          const finish = beginInstall(id);
          let observed: string | undefined;
          try {
            const result = await catalog.refresh(
              id,
              () => Promise.resolve(prepared),
              async (current) => {
                await checkGeneration();
                await checkRoot();
                await checkTree(stage, id, bundle, expected);
                if (previous && base !== null) await checkTree(plugins, id, previous, base);
                if (!current() || !authorized()) return false;
                const status = install(stage, plugins, bundle, previous);
                if (status !== 2) observed = candidate.fingerprint;
                try {
                  await checkRoot();
                  await checkTree(plugins, id, bundle, expected);
                  if (previous && base !== null) await checkTree(stage, id, previous, base);
                  await checkGeneration();
                  if (status !== 0 || !current() || !authorized()) throw new Error("UNAVAILABLE");
                } catch (error) {
                  // Reversal is conditional on the same pinned directories, including after a lost exit status.
                  if (await sameDirectory(child(plugins, id), bundle).catch(() => false))
                    install(plugins, stage, bundle, previous);
                  if (
                    status === 2 ||
                    (status === 0 && error instanceof Error && error.message === "CONFLICT")
                  )
                    throw new Error("CONFLICT");
                  throw new Error("UNAVAILABLE");
                }
                return true;
              },
            );
            if (result === "superseded") return result;
            // The catalog is committed. A failed cleanup leaves the working copy or backup for recovery.
            try {
              await checkGeneration();
              await checkTree(plugins, id, bundle, expected);
              if (previous && base !== null && oldFiles) {
                await checkTree(stage, id, previous, base);
                await clearVerifiedTree(previous, oldFiles);
                if (await sameDirectory(child(stage, id), previous)) await rmdir(child(stage, id));
              }
              if (await sameDirectory(stagePath, stage)) await rmdir(stagePath);
              await unlink(child(directory, id));
            } catch {
              // Cleanup must never follow an unverified path or remove another draft generation.
            }
            return result;
          } finally {
            finish(observed);
          }
        });
      } catch (error) {
        if (error instanceof Error && error.message === "CONFLICT") return { code: "CONFLICT" };
        if (
          !(error instanceof Error) ||
          error.message === "UNAVAILABLE" ||
          error.message === "ISOLATION_UNAVAILABLE" ||
          "errno" in error
        )
          return { code: "UNAVAILABLE" };
        return { code: "INVALID" };
      }
    },
  };
}

function checkInputCases(input: Draft["parameters"], text: string) {
  const examples: unknown = JSON.parse(text);
  if (!Array.isArray(examples) || examples.length !== 2) throw new Error("INVALID");
  for (const [index, example] of examples.entries() as Iterable<[number, unknown]>) {
    const accepted = index === 0;
    if (
      !hasFields(example, "args", "accepted") ||
      example.accepted !== accepted ||
      example.args === null ||
      typeof example.args !== "object" ||
      Array.isArray(example.args) ||
      matchesToolInput(input, example.args as Record<string, Scalar>) !== accepted
    )
      throw new Error("INVALID");
  }
}
