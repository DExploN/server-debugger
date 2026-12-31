import { lstatSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { projectMcp } from "./project-mcp.js";
import { isTable, readProjectSettings, SettingsRefusal, WorkspaceRefusal } from "./settings.js";

export type ProjectPolicy = Awaited<ReturnType<typeof projectPolicy>>;

export async function projectPolicy(
  workspace: { cwd: string; id: string },
  codexHome: string,
  node: string,
) {
  const { cwd } = workspace;
  const project = join(cwd, ".codex");
  if (codexHome === cwd || codexHome.startsWith(cwd + "/") || cwd.startsWith(codexHome + "/"))
    throw new Error("Overlapping profile");
  const paths = [
    cwd,
    project,
    codexHome,
    join(project, "local.toml"),
    join(project, "config.toml"),
    join(codexHome, "config.toml"),
  ];
  const sources = [join(codexHome, "AGENTS.md"), join(cwd, "AGENTS.md")];
  const firstSource = paths.length;
  paths.push(...sources, join(codexHome, "AGENTS.override.md"), join(cwd, "AGENTS.override.md"));
  function stamp() {
    return paths.map((path) => {
      let stat;
      try {
        stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      } catch (error) {
        if (path === cwd) throw new WorkspaceRefusal("WORKSPACE_UNAVAILABLE", cwd);
        throw error;
      }
      if (path === cwd && !stat?.isDirectory())
        throw new WorkspaceRefusal("WORKSPACE_UNAVAILABLE", cwd);
      if (!stat) return null;
      if (stat.isDirectory() && [cwd, project, codexHome].includes(path))
        return [stat.ino, stat.dev, path === project ? stat.ctimeNs : null].join(":");
      if (
        !stat.isFile() ||
        stat.nlink !== 1n ||
        !(sources.includes(path) || path.endsWith("/config.toml") || path.endsWith("/local.toml"))
      )
        throw new Error("Unsupported Codex source");
      return String(stat.ino) + ":" + String(stat.ctimeNs);
    });
  }
  const before = stamp();
  const { settings, layers } = await readProjectSettings(workspace, codexHome);
  const [profile, shared, local] = layers;
  const mcp = projectMcp(layers);
  const active = mcp.overrides.length > 0;
  const include_only = ["HOME", "PATH", "SHELL"];
  const projects = isTable(profile.values.projects) ? profile.values.projects : {};
  const inherited = !Object.hasOwn(projects, cwd);
  const trust = projects[inherited ? dirname(cwd) : cwd];
  if (!isTable(trust) || trust.trust_level !== "trusted")
    throw new WorkspaceRefusal("TRUST_REQUIRED", cwd);
  if (shared.values.default_permissions !== "diagnostic")
    throw new SettingsRefusal(shared.source, "default_permissions");
  if (!hasDiagnosticDenials(shared.values.permissions))
    throw new SettingsRefusal(shared.source, "permissions");
  if (
    !node.endsWith("/node") ||
    realpathSync(node) !== node ||
    !lstatSync(node).isFile() ||
    [cwd, codexHome, node].some((path) => /[*?[\]{}\\]/.test(path))
  )
    throw new Error("Unsupported diagnostic path");
  const filesystem: Record<string, string> = {
    [cwd]: "read",
    [join(codexHome, "skills")]: "read",
    [node]: "read",
    [join(cwd, ".env")]: "deny",
    [join(cwd, ".codex/local.toml")]: "deny",
  };
  const features = {
    apps: false,
    hooks: false,
    plugins: false,
    shell_snapshot: false,
    skill_mcp_dependency_install: false,
    remote_plugin: false,
    remote_control: false,
  };
  const top = {
    notify: [] as string[],
    model_provider: "openai",
    approval_policy: "never",
    allow_login_shell: false,
    web_search: "live",
  };
  const flags = {
    ...top,
    permissions: { diagnostic: { filesystem } },
    ...(active && { shell_environment_policy: { include_only } }),
    project_root_markers: [],
    features,
  };
  const overrides = [
    // account/read reloads workspace requirements without the project defaults.
    'default_permissions="diagnostic"',
    // Empty project_root_markers also prevents Codex from inheriting root trust.
    ...(inherited ? ["projects={" + JSON.stringify(cwd) + '={trust_level="trusted"}}'] : []),
    ...mcp.overrides,
    "permissions.diagnostic.filesystem={" +
      Object.entries(filesystem)
        .map(([path, mode]) => JSON.stringify(path) + "=" + JSON.stringify(mode))
        .join(",") +
      "}",
    ...(active ? ["shell_environment_policy.include_only=" + JSON.stringify(include_only)] : []),
    ...Object.entries(top).map(([key, value]) => key + "=" + JSON.stringify(value)),
    ...Object.keys(features).map((key) => "features." + key + "=false"),
  ];
  function current() {
    try {
      return isDeepStrictEqual(stamp(), before);
    } catch {
      return false;
    }
  }
  return {
    settings,
    node,
    overrides,
    current,
    flags,
    mcp,
    config: { ...local.defaults, ...(active && { mcp_servers: mcp.servers }) },
    sources: sources.filter((_, index) => before[firstSource + index] !== null),
  };
}

export function hasDiagnosticDenials(permissions: unknown) {
  if (!isTable(permissions) || !isTable(permissions.diagnostic)) return false;
  const { filesystem, network } = permissions.diagnostic;
  return (
    isTable(network) &&
    network.enabled === false &&
    isTable(filesystem) &&
    ["ssh", "scp", "sftp"].every((client) => filesystem["/usr/bin/" + client] === "deny") &&
    (!Object.hasOwn(filesystem, ":minimal") ||
      (filesystem["/etc"] === "deny" &&
        ["ssh", "scp", "sftp"].every((client) => filesystem["/bin/" + client] === "deny")))
  );
}
