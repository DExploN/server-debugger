import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readlink, type FileHandle } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { parse } from "smol-toml";
import { settingsFields, type SettingsIssue, type SettingsSource } from "../../contracts/agent.js";
import type { ProjectSettings } from "./project.js";

export class WorkspaceRefusal extends Error {
  constructor(
    readonly code: "TRUST_REQUIRED" | "WORKSPACE_UNAVAILABLE",
    readonly workspace: string,
  ) {
    super(
      code === "TRUST_REQUIRED"
        ? "Grant Codex trust to " + workspace + " and retry."
        : "Codex workspace changed or unavailable.",
    );
  }
}

const directory = constants.O_DIRECTORY | constants.O_NOFOLLOW;
const file = constants.O_NOFOLLOW | constants.O_NONBLOCK;
const maxBytes = 1024 * 1024;

function child(parent: FileHandle, name: string) {
  return `/proc/self/fd/${parent.fd}/${name}`;
}

async function identity(handle: FileHandle) {
  const { dev, ino } = await handle.stat({ bigint: true });
  return `${dev}:${ino}`;
}

async function checkedDirectory(path: string) {
  if (!isAbsolute(path)) throw new Error("Invalid directory");
  const handle = await open(path, directory);
  if ((await readlink(`/proc/self/fd/${handle.fd}`).catch(() => undefined)) !== path) {
    await handle.close();
    throw new Error("Invalid directory");
  }
  return handle;
}

export async function projectWorkspace(
  packaged: boolean,
  checkout = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
) {
  const root = packaged ? env.SD_PLUGIN_PROJECT : checkout;
  try {
    if (!root) throw new Error();
    await using base = await checkedDirectory(root);
    if (!packaged) {
      await using scripts = await open(child(base, "scripts"), directory);
      await using launcher = await open(child(scripts, "start-isolated.mjs"), file);
      if (!(await launcher.stat()).isFile()) throw new Error();
    }
    await using workspace = await open(child(base, "workspace"), directory);
    return { cwd: join(root, "workspace"), id: await identity(workspace) };
  } catch {
    throw new Error("Missing or invalid Codex workspace in the project root.");
  }
}

export class SettingsRefusal extends Error {
  readonly refusal: SettingsIssue;
  constructor(source: SettingsSource, field: SettingsIssue["field"]) {
    super(
      field === "file"
        ? `Cannot read ${source}.`
        : field === "TOML"
          ? `Invalid TOML in ${source}.`
          : `Unsupported field ${field} in ${source}.`,
    );
    this.refusal = { code: "INVALID_SETTINGS", source, field };
  }
}

function absent(error: unknown) {
  if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
  throw error;
}

async function readLayer(path: string, optional: boolean) {
  await using handle = await open(path, file).catch(absent);
  if (!handle) {
    if (optional) return;
    throw new Error();
  }
  const info = await handle.stat();
  if (!info.isFile() || info.nlink !== 1 || info.size > maxBytes) throw new Error();
  const data = new Uint8Array(info.size + 1);
  let offset = 0;
  while (offset < data.length) {
    const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  if (offset !== info.size) throw new Error();
  return data.subarray(0, offset);
}

function parseLayer(bytes: Uint8Array | undefined, source: SettingsSource) {
  try {
    return parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes), {
      unsafeKeyBehaviour: "throw",
    });
  } catch {
    throw new SettingsRefusal(source, "TOML");
  }
}

async function layer(parent: FileHandle, source: SettingsSource) {
  const local = source === "workspace/.codex/local.toml";
  const profile = source === "$CODEX_HOME/config.toml";
  const path = child(parent, local ? "local.toml" : "config.toml");
  const bytes = await readLayer(path, local || profile).catch(() => {
    throw new SettingsRefusal(source, "file");
  });
  const values = parseLayer(bytes, source);
  const defaults: { model?: string; model_reasoning_effort?: string } = {};
  let mcp: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if ((key === "model" || key === "model_reasoning_effort") && typeof value === "string") {
      defaults[key] = value;
    } else if (key === "mcp_servers" && isTable(value)) {
      mcp = value;
    } else if (!local && !profile && (key === "permissions" || key === "default_permissions")) {
      continue;
    } else if (
      profile &&
      (key === "projects" ||
        (["notice", "tui", "desktop"].includes(key) && isTable(value)) ||
        (["service_tier", "model_verbosity", "model_reasoning_summary"].includes(key) &&
          typeof value === "string"))
    ) {
      // Keep the full user layer for config/read without adding preferences to thread overrides.
      continue;
    } else {
      const field = settingsFields.find(
        (name) => name === key && name !== "TOML" && name !== "file",
      );
      throw new SettingsRefusal(source, field ?? "unknown");
    }
  }
  return {
    source,
    values,
    defaults,
    mcp,
    digest: bytes && createHash("sha256").update(bytes).digest("hex"),
  };
}

function isTable(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date)
  );
}

export async function readProjectSettings(
  workspace: { cwd: string; id: string },
  codexHome: string,
) {
  const { cwd, id } = workspace;
  if (codexHome === join(cwd, "../.codex") || codexHome === join(cwd, ".codex")) {
    throw new Error("CODEX_HOME overlaps project configuration.");
  }
  await using root = await checkedDirectory(cwd).catch(() => {
    throw new WorkspaceRefusal("WORKSPACE_UNAVAILABLE", cwd);
  });
  if ((await identity(root)) !== id) throw new WorkspaceRefusal("WORKSPACE_UNAVAILABLE", cwd);
  await using project = await open(child(root, ".codex"), directory).catch(() => {
    throw new Error("Cannot open workspace/.codex.");
  });
  await using profile = await checkedDirectory(codexHome).catch(() => {
    throw new Error("Cannot open CODEX_HOME.");
  });
  const layers = [
    await layer(profile, "$CODEX_HOME/config.toml"),
    await layer(project, "workspace/.codex/config.toml"),
    await layer(project, "workspace/.codex/local.toml"),
  ] as const;
  if ((await readlink(`/proc/self/fd/${root.fd}`)) !== cwd) {
    throw new WorkspaceRefusal("WORKSPACE_UNAVAILABLE", cwd);
  }
  const revision = createHash("sha256")
    .update(JSON.stringify([cwd, id, codexHome, layers.map(({ digest }) => digest)]))
    .digest("hex");
  const settings: ProjectSettings = {
    cwd,
    revision,
    ...layers[0].defaults,
    ...layers[1].defaults,
    ...layers[2].defaults,
  };
  return { settings, layers };
}
