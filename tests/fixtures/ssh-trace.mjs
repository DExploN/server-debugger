import assert from "node:assert/strict";

export const traceArgs = ["-f", "-xx", "-s", "131072", "-e", "trace=%file,bind"];

function strings(line) {
  return [...line.matchAll(/"((?:\\x[\da-f]{2})*)"/g)].map(([, value]) =>
    Buffer.from(value.replaceAll("\\x", ""), "hex").toString("utf8"),
  );
}

export function sshCommands(trace, sshPath = "/usr/bin/ssh") {
  return trace.split("\n").flatMap((line) => {
    if (!/\bexecve\(/.test(line)) return [];
    const [file, ...args] = strings(line);
    const separator = args.lastIndexOf("--");
    return file === sshPath && !args.includes("-G") && separator === args.length - 3
      ? [{ alias: args[separator + 1], command: args[separator + 2] }]
      : [];
  });
}

export function noTemporarySshFiles(trace, expected = () => false) {
  const unexpected = trace.split("\n").filter((line) => {
    if (/\bbind\(.*sa_family=AF_UNIX.*sun_path="/.test(line)) return true;
    const creation =
      /\b(?:mkdir(?:at)?|mknod(?:at)?|link(?:at)?|symlink(?:at)?|creat)\(/.test(line) ||
      /\bopen(?:at2?)?\(.*\bO_(?:CREAT|TMPFILE)\b/.test(line);
    if (!creation) return false;
    const [path] = strings(line);
    return !(
      path === "/dev/null" ||
      path === "/proc/self/oom_score_adj" ||
      /^\/proc\/\d+\/fd\/\d+$/.test(path) ||
      expected(path)
    );
  });
  assert.equal(unexpected.length, 0, "Unexpected file creation in the traced SSH operation");
}
