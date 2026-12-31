export function diagnosticToml() {
  return `default_permissions = "diagnostic"

[permissions.diagnostic.network]
enabled = false

[permissions.diagnostic.filesystem]
"/usr" = "read"
"/etc/passwd" = "read"
"/etc/group" = "read"
"/lib" = "read"
"/lib64" = "read"
"/bin" = "read"
"/usr/bin/ssh" = "deny"
"/usr/bin/scp" = "deny"
"/usr/bin/sftp" = "deny"
`;
}
