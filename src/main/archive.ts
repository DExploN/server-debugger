import { formatArchive, readArchive } from "../host/audit/archive-format";
import { randomUUID } from "node:crypto";
import { dialog } from "electron";
import type { BrowserWindow } from "electron";
import { createArchiveLog } from "../application/archive";
import type { AuditFilter, LogSource } from "../contracts/audit";
import { archiveFiles } from "../host/audit/archive-files";

export function createArchiveActions(
  win: BrowserWindow,
  profile: string,
  entries: Parameters<typeof createArchiveLog>[0],
  pick = async (root: string) => {
    const result = await dialog.showOpenDialog(win, {
      defaultPath: root,
      filters: [{ name: "JSONL", extensions: ["jsonl"] }],
      properties: ["openFile"],
    });
    return result.canceled ? undefined : result.filePaths[0];
  },
) {
  const log = createArchiveLog(entries, randomUUID, readArchive, formatArchive);
  const files = archiveFiles(profile);
  const loading = new WeakSet<object>();
  return {
    entries: () => log.entries({}),
    release: log.release,
    async load(owner: object, current: () => boolean) {
      if (loading.has(owner)) throw new Error("Archive selection pending");
      loading.add(owner);
      try {
        await files.prepare(current);
        if (!current()) throw new Error("Archive access revoked");
        const path = await pick(files.root);
        if (!path) return null;
        const bytes = await files.read(path, current);
        if (!current()) throw new Error("Archive access revoked");
        return log.load(owner, bytes);
      } finally {
        loading.delete(owner);
      }
    },
    async exportLog(owner: object, source: LogSource, filter: AuditFilter, current: () => boolean) {
      const file = await log.exportLog(owner, source, filter);
      if (!current()) throw new Error("Archive access revoked");
      return files.write(file, current);
    },
  };
}
