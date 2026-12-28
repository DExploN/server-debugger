import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { getuid } from "node:process";
function checkDirectory(directory: string, uid: number, privateDirectory = true): void {
  const parent = dirname(directory);
  if (parent !== directory) checkDirectory(parent, uid, false);

  const info = lstatSync(directory);
  const restricted = privateDirectory
    ? info.uid === uid && (info.mode & 0o777) === 0o700
    : (info.uid === uid || info.uid === 0) &&
      ((info.mode & 0o022) === 0 || (info.mode & 0o1000) !== 0);
  if (!info.isDirectory() || !restricted) {
    throw new Error(`Unsafe profile directory: ${directory}`);
  }
}

function readSnapshot(file: string, uid: number, maxBytes: number): string | undefined {
  checkDirectory(dirname(file), uid);
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return undefined;
  if (!entry.isFile() || entry.uid !== uid || entry.nlink !== 1 || (entry.mode & 0o777) !== 0o600) {
    throw new Error("Unsafe profile snapshot");
  }

  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.dev !== entry.dev ||
      opened.ino !== entry.ino ||
      opened.uid !== entry.uid ||
      opened.mode !== entry.mode ||
      opened.nlink !== entry.nlink ||
      opened.size > maxBytes
    ) {
      throw new Error("Profile snapshot changed while opening");
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

// shortcut: one trusted application process owns the profile, coordinate writes before sharing it.
export function openPrivateSnapshot(file: string, maxBytes = Infinity) {
  const uid = getuid?.();
  if (
    uid === undefined ||
    !constants.O_NOFOLLOW ||
    !constants.O_NONBLOCK ||
    !isAbsolute(file) ||
    file !== resolve(file) ||
    file.split(sep).some((part) => part.toLowerCase() === "plugins")
  ) {
    throw new Error("Expected a snapshot path in the private profile outside plugins");
  }
  const directory = dirname(file);
  checkDirectory(directory, uid);

  const read = () => readSnapshot(file, uid, maxBytes);
  function replace(expected: string | undefined, contents: string) {
    const temporaryDirectory = mkdtempSync(join(directory, ".profile-snapshot-"));
    const temporaryFile = join(temporaryDirectory, "grants.json");
    try {
      writeFileSync(temporaryFile, contents, {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
      if (read() !== expected) {
        throw new Error("Profile snapshot changed before replacement");
      }
      renameSync(temporaryFile, file);
    } finally {
      try {
        rmSync(temporaryDirectory, { recursive: true, force: true });
      } catch {
        // Cleanup cannot roll back a committed replacement.
      }
    }
  }
  return { read, replace };
}
