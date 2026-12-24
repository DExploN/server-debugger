import { createInterface } from "node:readline";

const script = String.raw`
use strict;
use warnings;
use Cwd qw(realpath);
use Errno qw(ENOENT);
use Fcntl qw(O_RDONLY O_DIRECTORY O_NOFOLLOW O_NONBLOCK);
$| = 1;
my ($service) = @ARGV;
sub existing_parent {
  my ($parent) = @_;
  return defined($parent) && (realpath($parent) // '') eq $parent && -d $parent;
}
while (<STDIN>) {
  chomp;
  my ($op, $path) = split / /, $_, 2;
  my ($parent) = $path =~ m{^(.+)/[^/]+$};
  die unless existing_parent($parent);
  if ($service eq 'protected') {
    die unless $op eq 'read' && $path eq '/home/tester/root-only';
  } elsif ($service eq 'test-runner') {
    die unless $path =~ m{^/output/} || $path eq '/workspace/src/environment-probe.ts';
  } else {
    die unless $service =~ /^server-[12]$/ && (
      $path =~ m{^/home/tester/(?:work|fixtures|config-compare)/} ||
      $path =~ m{^/(?:var/log/nginx/access\.log|etc/nginx/nginx\.conf|home/tester/config-compare)$}
    );
  }
  my @original = lstat($path);
  if (!@original) {
    die unless $! == ENOENT && existing_parent($parent);
    print "absent\n";
    next;
  }
  if ($op eq 'fifo' || $op eq 'ready') {
    die unless $op eq 'fifo' ? -p _ : -f _;
    print "present\n";
    next;
  }
  my $bytes;
  if ($op eq 'link') {
    die unless -l _;
    $bytes = readlink($path);
    die unless defined($bytes);
    $bytes .= "\n";
  } else {
    die unless $op eq 'entries' ? -d _ : -f _;
    my $flags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
    $flags |= O_DIRECTORY if $op eq 'entries';
    sysopen(my $file, $path, $flags) or die;
    my @opened = stat($file);
    my $descriptor = '/proc/self/fd/' . fileno($file);
    die unless @opened && $opened[0] == $original[0] && $opened[1] == $original[1] &&
      (readlink($descriptor) // '') eq $path;
    if ($op eq 'entries') {
      opendir(my $directory, $descriptor) or die;
      $bytes = '';
      while (defined(my $name = readdir($directory))) {
        next if $name eq '.' || $name eq '..';
        die if $name =~ /\n/ || length($bytes) + length($name) >= 4096;
        $bytes .= "$name\n";
      }
      closedir($directory) or die;
    } else {
      die unless -f $file;
      die if $service eq 'protected' && ($opened[4] != 0 || ($opened[2] & 0777) != 0600);
      defined(read($file, $bytes, 4097)) or die;
    }
  }
  die if length($bytes) > 4096;
  print 'bytes ', unpack('H*', $bytes), "\n";
}
`;

export async function openReader(open, container, service, signal) {
  const { child, close } = await open([
    "exec",
    "-i",
    ...(service === "protected" ? ["--user", "0"] : []),
    container,
    "/usr/bin/perl",
    "-e",
    script,
    service,
  ]);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const responses = lines[Symbol.asyncIterator]();
  let pending = Promise.resolve();
  async function read(op, path, requestSignal) {
    const result = pending.then(async () => {
      if (
        !["read", "bytes", "link", "entries", "ready", "fifo"].includes(op) ||
        !/^\/[\x20-\x7e]{1,240}$/.test(path)
      ) {
        throw new Error("Invalid observer request");
      }
      const deadline = AbortSignal.timeout(3500);
      const stop = AbortSignal.any([deadline, ...[signal, requestSignal].filter(Boolean)]);
      stop.throwIfAborted();
      const abort = () => lines.close();
      stop.addEventListener("abort", abort, { once: true });
      try {
        child.stdin.write(`${op} ${path}\n`);
        const { value, done } = await responses.next();
        stop.throwIfAborted();
        if (!done && value === "absent") return null;
        if (!done && value === "present" && ["ready", "fifo"].includes(op)) return true;
        if (!done && /^bytes (?:[a-f0-9]{2}){0,4096}$/.test(value)) {
          const bytes = Buffer.from(value.slice(6), "hex");
          return op === "bytes" ? bytes : bytes.toString("utf8");
        }
        throw new Error("Observer response invalid or closed");
      } finally {
        stop.removeEventListener("abort", abort);
      }
    });
    pending = result;
    return result;
  }
  return { read, close };
}
