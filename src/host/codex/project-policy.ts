import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { projectMcp } from "./project-mcp.js";
import { readProjectSettings, SettingsRefusal, WorkspaceRefusal } from "./settings.js";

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
  const paths = [cwd, project, codexHome, join(project, "local.toml"), "/etc/codex"];
  for (const base of [codexHome, project]) {
    paths.push(join(base, "config.toml"));
    for (const name of [
      "rules",
      "hooks.json",
      "hooks",
      "plugins",
      "managed_config.toml",
      "requirements.toml",
    ])
      paths.push(join(base, name));
  }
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
  const projects = profile.values.projects;
  const trust = projects && typeof projects === "object" ? Reflect.get(projects, cwd) : undefined;
  if (!trust || typeof trust !== "object" || Reflect.get(trust, "trust_level") !== "trusted")
    throw new WorkspaceRefusal("TRUST_REQUIRED", cwd);
  const permissions = diagnosticPermissions();
  if (shared.values.default_permissions !== "diagnostic")
    throw new SettingsRefusal(shared.source, "default_permissions");
  if (!isDeepStrictEqual(structuredClone(shared.values.permissions), permissions))
    throw new SettingsRefusal(shared.source, "permissions");
  if (
    !node.endsWith("/node") ||
    realpathSync(node) !== node ||
    !lstatSync(node).isFile() ||
    [cwd, codexHome, node].some((path) => /[*?[\]{}\\]/.test(path))
  )
    throw new Error("Unsupported diagnostic path");
  const filesystem = {
    [cwd]: "read",
    [join(codexHome, "skills")]: "read",
    [node]: "read",
    [join(cwd, ".env")]: "deny",
    [join(cwd, ".codex/local.toml")]: "deny",
  };
  Object.assign(permissions.diagnostic.filesystem, filesystem);
  const features = { apps: false, hooks: false, remote_plugin: false, remote_control: false };
  const top = {
    model_provider: "openai",
    approval_policy: "never",
    allow_login_shell: false,
    web_search: "live",
  };
  const flags = {
    ...top,
    permissions: { diagnostic: { filesystem } },
    ...(active && { mcp_servers: mcp.servers, shell_environment_policy: { include_only } }),
    project_root_markers: [],
    features,
  };
  const overrides = [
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
    permissions,
    overrides,
    current,
    flags,
    mcp,
    config: { ...local.defaults, ...(active && { mcp_servers: mcp.servers }) },
    sources: sources.filter((_, index) => before[firstSource + index] !== null),
    layers: [
      { name: { type: "sessionFlags" }, config: flags },
      {
        name: { type: "project", dotCodexFolder: project },
        config: structuredClone(shared.values),
      },
      {
        name: { type: "user", file: join(codexHome, "config.toml"), profile: null },
        config: structuredClone(profile.values),
      },
      { name: { type: "system", file: "/etc/codex/config.toml" }, config: {} },
    ],
  };
}

function diagnosticPermissions() {
  const filesystem: Record<string, string> = Object.fromEntries(
    ["/usr", "/etc/passwd", "/etc/group", "/lib", "/lib64", "/bin"].map((path) => [path, "read"]),
  );

  for (const client of ["ssh", "scp", "sftp"]) filesystem["/usr/bin/" + client] = "deny";
  return { diagnostic: { filesystem, network: { enabled: false } } };
}
