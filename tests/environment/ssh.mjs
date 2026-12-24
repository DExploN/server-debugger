const runner = "test-runner";
const clientDir = "/home/node/.ssh";
const serverDir = "/home/tester/.ssh";
const configPath = `${clientDir}/config`;
const targets = [
  { alias: "test-prod", service: "server-1" },
  { alias: "test-stage", service: "server-2" },
];

export async function generateKey(run, service, path) {
  await run.exec(service, ["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", path]);
  const output = await run.exec(service, ["cat", `${path}.pub`]);
  const key = /^ssh-ed25519 [A-Za-z0-9+/]{68}(?=[ \t\r\n]|$)/.exec(output)?.[0];
  if (!key) throw new Error(`Invalid Ed25519 public key from ${service}`);
  return key;
}

export function writeFile(run, service, path, input) {
  return run.exec(service, ["sh", "-ec", 'umask 077; cat > "$1"', "sh", path], { input });
}

export async function prepareSsh(run, nodes, serverOptions = []) {
  if (nodes !== 1 && nodes !== 2) throw new Error("Expected one or two SSH nodes");
  const active = targets.slice(0, nodes);
  const aliases = active.map(({ alias }) => alias);

  await run.exec(runner, ["install", "-d", "-m", "0700", clientDir]);
  const clientKey = await generateKey(run, runner, `${clientDir}/id_ed25519`);
  const knownHosts = [];
  for (const { service } of active) {
    await run.exec(service, ["install", "-d", "-m", "0700", serverDir]);
    const hostKey = await generateKey(run, service, `${serverDir}/ssh_host_ed25519_key`);
    await writeFile(run, service, `${serverDir}/authorized_keys`, `${clientKey}\n`);
    knownHosts.push(`${service} ${hostKey}\n`);
  }

  await writeFile(run, runner, `${clientDir}/known_hosts`, knownHosts.join(""));
  const config = active.map(
    ({ alias, service }) => `Host ${alias}
    HostName ${service}
    HostKeyAlias ${service}
`,
  );
  await writeFile(
    run,
    runner,
    configPath,
    `${config.join("\n")}
Host ${aliases.join(" ")}
    Port 2222
    User tester
    IdentityFile ${clientDir}/id_ed25519
    IdentitiesOnly yes
    IdentityAgent none
    BatchMode yes
    StrictHostKeyChecking yes
    UserKnownHostsFile ${clientDir}/known_hosts
    GlobalKnownHostsFile /dev/null
    UpdateHostKeys no
    ForwardAgent no
    ConnectTimeout 5
`,
  );

  for (const { service } of active) {
    await run.exec(service, [
      "/usr/sbin/sshd",
      "-f",
      "/etc/ssh/server-debugger-sshd_config",
      ...(typeof serverOptions === "function" ? serverOptions(service) : serverOptions),
    ]);
  }
  return { aliases, configPath };
}

export const databaseForwarding = (destination) => [
  "-o",
  "DisableForwarding=no",
  "-o",
  "AllowTcpForwarding=local",
  "-o",
  `PermitOpen=${destination}`,
  "-o",
  "PermitListen=none",
  "-o",
  "AllowStreamLocalForwarding=no",
  "-o",
  "AllowAgentForwarding=no",
  "-o",
  "X11Forwarding=no",
];

export async function refuseDatabaseForward(run, alias, destination) {
  const result = await run.exec(runner, [
    "sh",
    "-ec",
    `if output=$(timeout 5 /usr/bin/ssh -F "$1" -T -S none -W "$2" -- "$3" </dev/null 2>&1); then
       exit 1
     fi
     case "$output" in *"administratively prohibited"*) printf '%s\n' denied;; *) exit 1;; esac`,
    "sh",
    configPath,
    destination,
    alias,
  ]);
  if (result !== "denied\n")
    throw new Error("Expected the SSH server to refuse database forwarding");
}

export async function reachable(run, source, host, port) {
  const output = await run.exec(source, [
    "/bin/bash",
    "-ec",
    'if timeout 2 /bin/bash -c \'exec 3<>"/dev/tcp/$1/$2"\' sh "$1" "$2"; then echo yes; else echo no; fi',
    "sh",
    host,
    String(port),
  ]);
  return output.trim() === "yes";
}
