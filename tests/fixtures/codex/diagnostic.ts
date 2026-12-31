export function diagnosticToml() {
  return `default_permissions = "diagnostic"

[permissions.diagnostic.network]
enabled = false

[permissions.diagnostic.filesystem]
":minimal" = "read"
"/etc" = "deny"
"/bin/ssh" = "deny"
"/bin/scp" = "deny"
"/bin/sftp" = "deny"
"/usr/bin/ssh" = "deny"
"/usr/bin/scp" = "deny"
"/usr/bin/sftp" = "deny"
`;
}
