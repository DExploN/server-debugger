import { stringify } from "smol-toml";
export function diagnosticToml(cwd: string, profile: string) {
  const filesystem = Object.fromEntries(
    ["/usr", "/etc/passwd", "/etc/group", "/lib", "/lib64", "/bin", cwd, profile + "/skills"].map(
      (path) => [path, "read"],
    ),
  );
  for (const path of [
    cwd + "/.env",
    cwd + "/.codex/local.toml",
    "/usr/bin/ssh",
    "/usr/bin/scp",
    "/usr/bin/sftp",
  ])
    filesystem[path] = "deny";
  return stringify({
    default_permissions: "diagnostic",
    permissions: { diagnostic: { filesystem, network: { enabled: false } } },
  });
}
