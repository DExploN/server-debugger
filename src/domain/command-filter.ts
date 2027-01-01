const sensitive = [
  ".ssh",
  ".env",
  "/environ",
  "/etc/shadow",
  "/etc/gshadow",
  "/etc/ssh/ssh_host_",
  "/etc/ssl/private",
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".kube/config",
  ".aws/credentials",
  ".docker/config.json",
  ".git-credentials",
  ".gnupg",
  ".npmrc",
  ".pypirc",
  "auth.json",
];

export function commandMatches(text: string): readonly string[] {
  const lower = text.toLowerCase();
  return sensitive.filter((pattern) => lower.includes(pattern));
}
