import {
  permits,
  resourceAccess,
  type FileOp,
  type ResourceBoundary,
  type ResourceProof,
} from "../../domain/resource";
import type { Scope } from "../../application/session";
import { openSsh, prepareSshDiagnostics, type SshResult, type SshSpawn } from "./client";
import type { PinnedTarget } from "./target";
import { pageScript, resourcePageBytes } from "./page-script";

type ResourceOptions = {
  readonly spawn?: SshSpawn;
  readonly signal?: Scope["signal"];
};

export type ReadOptions = ResourceOptions & {
  readonly diagnostics?: Awaited<ReturnType<typeof prepareSshDiagnostics>>;
};

const root = "/var/log/nginx";
const denied = 40;
const bootId = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const identityPart = "[0-9]+:[0-9]+:[0-9]+";
const trustedRootPattern = new RegExp(`^${identityPart}(?![\\s\\S])`);
const checked = new WeakMap<
  ResourceProof,
  {
    target: PinnedTarget;
    path: string;
    identity: string;
    root: string;
    mode: "protected" | "explicit";
    trustedRoot: string;
  }
>();

const directorySwitch = "$ARGV[5] && $ARGV[5] eq 'directory'";

const walk = String.raw`
use strict;
use warnings;
use Errno qw(ELOOP ENOTDIR ENOENT);
use Fcntl qw(O_RDONLY O_WRONLY O_CREAT O_EXCL O_APPEND O_DIRECTORY O_NOFOLLOW O_NONBLOCK F_GETFL S_ISDIR S_ISREG);
exit 1 unless $^O eq 'linux';

# Linux O_PATH lets the metadata probe inspect files without opening them for I/O.
use constant O_PATH => 0x200000;
sub fd_path { '/proc/self/fd/' . fileno($_[0]) }

sub mount_id {
    open(my $info, '<', '/proc/self/fdinfo/' . fileno($_[0])) or exit 1;
    while (<$info>) { return $1 if /\Amnt_id:\s+([0-9]+)\n\z/ }
    exit 1;
}

sub inspect {
    my ($name, $flags) = @_;
    unless (sysopen(my $fd, $name, O_PATH | O_NOFOLLOW | $flags)) {
        exit(($! == ELOOP || $! == ENOTDIR) ? ${denied} : 1);
    } else {
        my $actual = fcntl($fd, F_GETFL, 0);
        exit 1 unless defined($actual) && ($actual & O_PATH);
        return $fd;
    }
}

my ($path, $root, $mode, $trusted_root, $expected) = @ARGV;
exit 1 unless $mode eq 'protected' || $mode eq 'explicit';
exit 1 if length($trusted_root) &&
    ($mode ne 'protected' || $root ne '${root}' || $trusted_root !~ /\A${identityPart}\z/);
my $prefix = $root eq '/' ? '/' : "$root/";
exit ${denied} unless index($path, $prefix) == 0 || ((${directorySwitch}) && $path eq $root);
my @components = split('/', substr($path, 1), -1);
exit ${denied} if grep { !length || $_ eq '.' || $_ eq '..' } @components;
my $leaf = pop @components;
my $root_depth = split('/', $root, -1) - 1;

sub dir_identity {
    my ($fd, $mount) = @_;
    my @s = stat($fd);
    exit 1 unless @s;
    exit ${denied} unless S_ISDIR($s[2]);
    exit ${denied} if $mode eq 'protected' && ($s[4] != 0 || $s[2] & 0022);
    return join(':', $mount, @s[0, 1]);
}

my $namespace = readlink('/proc/self/ns/mnt');
exit 1 unless defined($namespace) && $namespace =~ /\Amnt:\[([0-9]+)\]\z/;
my $ns = $1;
open(my $boot_file, '<', '/proc/sys/kernel/random/boot_id') or exit 1;
my $boot = <$boot_file>;
exit 1 unless defined($boot) && $boot =~ /\A(${bootId})\n\z/;
$boot = $1;

sub walk_dirs {
    my @dirs = (inspect('/', O_DIRECTORY));
    my $mount = mount_id($dirs[0]);
    my @dir_ids = (dir_identity($dirs[0], $mount));
    my ($dev) = (split(':', $dir_ids[0]))[1];
    for my $i (0 .. $#components) {
        my $next = inspect(fd_path($dirs[-1]) . '/' . $components[$i], O_DIRECTORY);
        my $next_mount = mount_id($next);
        my $next_id = dir_identity($next, $next_mount);
        my ($next_dev) = (split(':', $next_id))[1];
        if (length($trusted_root) && $i + 1 == $root_depth) {
            exit ${denied} unless $next_id eq $trusted_root;
            $dev = $next_dev if $next_mount ne $mount;
            $mount = $next_mount;
        }
        exit ${denied} unless $next_mount eq $mount && $next_dev eq $dev;
        push @dir_ids, $next_id;
        push @dirs, $next;
    }
    return (\@dirs, \@dir_ids, $mount, $dev);
}

sub walk_path {
    my ($dirs, $dir_ids, $mount, $dev) = walk_dirs();
    my $object = inspect(fd_path($dirs->[-1]) . '/' . $leaf, 0);
    my @s = stat($object);
    exit 1 unless @s;
    my $object_mount = mount_id($object);
    if (${directorySwitch}) {
        my $object_id = dir_identity($object, $object_mount);
        if (length($trusted_root) && $path eq $root) {
            exit ${denied} unless $object_id eq $trusted_root;
            ($mount, $dev) = ($object_mount, $s[0]);
        }
    } else {
        exit ${denied} unless S_ISREG($s[2]) && $s[3] == 1;
    }
    exit ${denied} unless $object_mount eq $mount && $s[0] eq $dev;
    my $id = join(' ', "$boot:$ns", join(',', @$dir_ids), join(':', $mount, @s[0, 1]));
    return ($id, $object, $mount, $s[0], $s[1], $dirs);
}

`;

const probe =
  walk +
  String.raw`
my ($identity) = walk_path();
print "$identity\n" or exit 1;
`;

const read =
  walk +
  String.raw`
my ($identity, $object, $mount, $dev, $ino, $held_dirs) = walk_path();
exit 1 unless defined($expected) && ($expected eq '' || $identity eq $expected);
# Convert the checked O_PATH reference into a readable handle under the SSH user's credentials.
sysopen(my $input, fd_path($object), O_RDONLY | O_NONBLOCK) or exit 1;
my @opened = stat($input);
exit 1 unless @opened && S_ISREG($opened[2]) && $opened[3] == 1 &&
    $opened[0] == $dev && $opened[1] == $ino && mount_id($input) eq $mount;
# Recheck the full name while retaining the readable descriptor.
my ($current) = walk_path();
exit 1 unless $current eq $identity;
open(STDIN, '<&', $input) or exit 1;
exec { '/usr/bin/cat' } qw(/usr/bin/cat --) or exit 1;
`;

export function quoteWord(word: string): string {
  return "'" + word.replaceAll("'", "'\\''") + "'";
}

function command(script: string, ...args: string[]): string {
  const quoted = [script, ...args].map(quoteWord);
  return `exec /usr/bin/env -i LC_ALL=C /usr/bin/perl -e ${quoted[0]} -- ${quoted.slice(1).join(" ")}`;
}

// The private directory belongs to a trusted SSH account and has no competing writers.
const writePipeline =
  walk +
  String.raw`
my ($dirs, $dir_ids, $mount, $dev) = walk_dirs();
for my $dir (@$dirs) {
    my @s = stat($dir);
    exit 1 unless @s && ($s[4] == 0 || $s[4] == $>) && !($s[2] & 0022);
}
my @parent = stat($dirs->[-1]);
exit 1 unless @parent && $parent[4] == $> && ($parent[2] & 0777) == 0700;
my $name = fd_path($dirs->[-1]) . '/' . $leaf;
my $flags = O_WRONLY | O_NONBLOCK | ($expected eq 'append' ? O_APPEND : 0);
my $output;
if (sysopen(my $object, $name, O_PATH | O_NOFOLLOW)) {
    my @s = stat($object);
    exit 1 unless @s && S_ISREG($s[2]) && $s[3] == 1 && $s[0] == $dev &&
        $s[4] == $> && !($s[2] & 0022) && mount_id($object) eq $mount;
    sysopen($output, fd_path($object), $flags) or exit 1;
    my @opened = stat($output);
    exit 1 unless @opened && $opened[0] == $s[0] && $opened[1] == $s[1] &&
        $opened[3] == 1 && mount_id($output) eq $mount;
    truncate($output, 0) or exit 1 if $expected eq 'replace';
} else {
    exit 1 unless $! == ENOENT;
    sysopen($output, $name, $flags | O_NOFOLLOW | O_CREAT | O_EXCL, 0600) or exit 1;
}
open(STDOUT, '>&', $output) or exit 1;
exec { '/usr/bin/cat' } qw(/usr/bin/cat --) or exit 1;
`;

export function pipelineReadCommand(
  targetId: string,
  path: string,
  boundary?: ResourceBoundary,
  trustedRoot?: string,
): string | undefined {
  const allowed = boundary ?? {
    targetId,
    namespace: { kind: "host" as const, id: "" },
    root,
    exclusions: [],
  };
  if (
    allowed.targetId !== targetId ||
    allowed.namespace.kind !== "host" ||
    (boundary && allowed.namespace.id !== targetId) ||
    resourceAccess({ boundary: allowed, path, op: "read" }, "read") === "deny" ||
    (trustedRoot !== undefined && (boundary || !trustedRootPattern.test(trustedRoot)))
  )
    return;
  return command(
    read,
    path,
    allowed.root,
    boundary ? "explicit" : "protected",
    trustedRoot ?? "",
    "",
  );
}

export function pipelineWriteCommand(directory: string, path: string, mode: "replace" | "append") {
  if (!path.startsWith(directory + "/") || path.slice(directory.length + 1).includes("/")) return;
  return command(writePipeline, path, directory, "explicit", "", mode);
}

const identityLine = new RegExp(
  `^(${bootId}:[0-9]+) ((?:${identityPart},)*${identityPart}) (${identityPart})\\n(?![\\s\\S])`,
);

function parseIdentity(output: string, path: string, trustedRoot: string) {
  const match = identityLine.exec(output);
  if (!match) return undefined;
  const [, namespace, chain, object] = match;
  const directories = chain!.split(",");
  if (directories.length !== path.split("/").length - 1) return undefined;

  const rootIndex = root.split("/").length - 1;
  const chainIds = [...directories, object!];
  if (trustedRoot && chainIds[rootIndex] !== trustedRoot) return undefined;
  let [mount, dev] = directories[0]!.split(":");
  for (const [index, entry] of chainIds.entries()) {
    const [nextMount, nextDev] = entry.split(":");
    if (trustedRoot && index === rootIndex && nextMount !== mount) {
      mount = nextMount;
      dev = nextDev;
    }
    if (nextMount !== mount || nextDev !== dev) return undefined;
  }
  return { namespace: namespace!, parent: directories.at(-1)!, object: object! };
}

export async function resolveResource(
  target: PinnedTarget,
  path: string,
  op: FileOp,
  {
    spawn,
    signal,
    boundary: explicit,
    trustedRoot,
  }: ResourceOptions & { boundary?: ResourceBoundary; trustedRoot?: string } = {},
): Promise<ResourceProof> {
  const boundary: ResourceBoundary = explicit
    ? {
        ...explicit,
        namespace: { ...explicit.namespace },
        exclusions: [...explicit.exclusions],
      }
    : {
        targetId: target.id,
        namespace: { kind: "host" as const, id: "" },
        root,
        exclusions: [],
      };
  const candidate = { boundary, path, op };
  if (op === "list" && boundary.exclusions.some((entry) => entry.startsWith(`${path}/`))) {
    return { ...candidate, boundary: { ...boundary, exclusions: [path] } };
  }
  if (
    explicit &&
    (boundary.targetId !== target.id ||
      boundary.namespace.kind !== "host" ||
      boundary.namespace.id !== target.id)
  )
    return { ...candidate, boundary: { ...boundary, exclusions: [path] } };
  if (
    resourceAccess(candidate, op) === "deny" ||
    (op !== "read" && op !== "list") ||
    signal?.revoked
  )
    return candidate;
  if (trustedRoot !== undefined && (explicit || !trustedRootPattern.test(trustedRoot)))
    return candidate;
  if (Buffer.byteLength(path) > 4095 || Buffer.from(path).toString() !== path) return candidate;

  const mode = explicit ? "explicit" : "protected";
  const request = Object.freeze({
    target,
    command: command(
      probe,
      path,
      boundary.root,
      mode,
      trustedRoot ?? "",
      ...(op === "list" ? ["", "directory"] : []),
    ),
  });
  let diagnostics: ReadOptions["diagnostics"] = await prepareSshDiagnostics();
  let result: SshResult;
  try {
    if (target.refresh && !(await target.refresh())) return candidate;
    const channel = diagnostics;
    diagnostics = undefined;
    result = await openSsh(request, channel, spawn, signal);
  } finally {
    await diagnostics?.close();
  }
  if (result.status !== "exited" || result.truncated || result.stderr || signal?.revoked) {
    return candidate;
  }
  if (result.code === denied && !result.stdout) {
    return { ...candidate, boundary: { ...boundary, exclusions: [path] } };
  }
  if (result.code !== 0) return candidate;
  const parsed = parseIdentity(result.stdout, path, trustedRoot ?? "");
  if (!parsed) return candidate;

  const namespace = explicit ? boundary.namespace : { kind: "host" as const, id: parsed.namespace };
  const proof: ResourceProof = {
    ...candidate,
    boundary: { ...boundary, namespace },
    evidence: {
      targetId: target.id,
      namespace,
      parent: { path: path.slice(0, path.lastIndexOf("/")) || "/", id: parsed.parent },
      object:
        op === "list"
          ? { path, id: parsed.object, kind: "directory" }
          : { path, id: parsed.object, kind: "file", links: 1 },
      symlinks: "none",
      mount: "same",
      basis: "held",
    },
  };
  checked.set(proof, {
    target,
    path,
    identity: result.stdout.slice(0, -1),
    root: boundary.root,
    mode,
    trustedRoot: trustedRoot ?? "",
  });
  return proof;
}

export function resourceFingerprint(proof: ResourceProof): string | undefined {
  return checked.get(proof)?.identity;
}

export async function startResourceRead(
  target: PinnedTarget,
  proof: ResourceProof,
  { diagnostics, spawn, signal }: ReadOptions = {},
): Promise<SshResult> {
  try {
    const prepared = checked.get(proof);
    if (
      prepared?.target !== target ||
      prepared.path !== proof.path ||
      proof.boundary.targetId !== target.id ||
      !permits(proof, "read")
    )
      return { status: "notStarted", code: "PERMISSION" };
    checked.delete(proof);

    if (signal?.revoked) return { status: "notStarted", code: "CANCELLED" };
    const request = Object.freeze({
      target,
      command: command(
        read,
        prepared.path,
        prepared.root,
        prepared.mode,
        prepared.trustedRoot,
        prepared.identity,
      ),
    });
    diagnostics ??= await prepareSshDiagnostics();
    const channel = diagnostics;
    diagnostics = undefined;
    const result = await openSsh(request, channel, spawn, signal);
    if (result.status !== "exited") return result;
    return { ...result, stdout: result.code === 0 ? result.stdout : "", stderr: "" };
  } finally {
    await diagnostics?.close();
  }
}

export async function startResourcePage(
  target: PinnedTarget,
  proof: ResourceProof,
  args: {
    directory: boolean;
    stamp: string;
    offset: number;
    line: number;
    last: number;
    mask: string;
  },
  { diagnostics, spawn, signal }: ReadOptions = {},
): Promise<SshResult> {
  try {
    const prepared = checked.get(proof);
    if (prepared?.target !== target || !permits(proof, args.directory ? "list" : "read")) {
      return { status: "notStarted", code: "PERMISSION" };
    }
    checked.delete(proof);
    if (signal?.revoked) return { status: "notStarted", code: "CANCELLED" };
    const request = Object.freeze({
      target,
      command: command(
        walk + pageScript,
        prepared.path,
        prepared.root,
        prepared.mode,
        prepared.trustedRoot,
        prepared.identity,
        args.directory ? "directory" : "file",
        args.stamp,
        String(args.offset),
        String(args.line),
        String(args.last),
        args.mask,
      ),
    });
    diagnostics ??= await prepareSshDiagnostics();
    const channel = diagnostics;
    diagnostics = undefined;
    return await openSsh(
      request,
      channel,
      spawn,
      signal,
      Math.ceil(resourcePageBytes / 3) * 4 + 256,
    );
  } finally {
    await diagnostics?.close();
  }
}
