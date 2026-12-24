import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { archiveLimits, isArchiveName } from "../../contracts/audit";
import type { ArchiveFile } from "../../contracts/audit";
import { directoryAt, fdPath, inProfile } from "./jsonl";

export function archiveFiles(profile: string) {
  const root = join(profile, "archives");
  return {
    root,
    async prepare(current: () => boolean) {
      await inProfile(profile, (directory) => {
        if (!current()) throw new Error("Archive access revoked");
        return directoryAt(directory, "archives", "create", async () => {});
      });
    },
    read(path: string, current: () => boolean) {
      const name = basename(path);
      if (dirname(path) !== root || !name.endsWith(".jsonl"))
        throw new Error("Archive outside project directory");
      return inProfile(profile, (directory) =>
        directoryAt(directory, "archives", "private", async (archives) => {
          if (!current()) throw new Error("Archive access revoked");
          const file = await open(
            fdPath(archives, name),
            constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
          );
          try {
            const info = await file.stat();
            if (
              !info.isFile() ||
              info.uid !== process.getuid?.() ||
              info.nlink !== 1 ||
              info.mode & 0o022 ||
              info.size > archiveLimits.maxBytes
            )
              throw new Error("Invalid archive file");
            const bytes = new Uint8Array(info.size + 1);
            let offset = 0;
            while (offset < bytes.length) {
              const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
              if (!bytesRead) break;
              offset += bytesRead;
            }
            if (offset !== info.size || (await file.stat()).mtimeMs !== info.mtimeMs)
              throw new Error("Archive changed while reading");
            return bytes.subarray(0, offset);
          } finally {
            await file.close();
          }
        }),
      );
    },
    async write(file: ArchiveFile, current: () => boolean) {
      if (!isArchiveName(file.name)) throw new Error("Invalid archive name");
      await inProfile(profile, (directory) =>
        directoryAt(directory, "archives", "create", async (archives) => {
          if (!current()) throw new Error("Archive access revoked");
          const pending = fdPath(archives, "." + randomUUID());
          const output = await open(
            pending,
            constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
            0o600,
          );
          try {
            try {
              await output.writeFile(file.bytes);
              await output.sync();
            } finally {
              await output.close();
            }
            if (!current()) throw new Error("Archive access revoked");
            await rename(pending, fdPath(archives, file.name));
            await archives.sync();
          } finally {
            await unlink(pending).catch(() => {});
          }
        }),
      );
      return file.name;
    },
  };
}
