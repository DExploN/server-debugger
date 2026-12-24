import type {
  Archive,
  ArchiveEntry,
  ArchiveFile,
  AuditEntry,
  AuditFilter,
  LogSource,
} from "../contracts/audit";

export function createArchiveLog(
  entries: (filter: AuditFilter) => Promise<readonly AuditEntry[]>,
  newId: () => string,
  readArchive: (bytes: Uint8Array) => Archive,
  formatArchive: (
    session: string,
    rows: readonly ArchiveEntry[],
    filter: AuditFilter,
  ) => ArchiveFile,
) {
  const archives = new WeakMap<object, Archive & { id: string }>();
  return {
    entries,
    load(owner: object, bytes: Uint8Array) {
      const archive = { ...readArchive(bytes), id: newId() };
      archives.set(owner, archive);
      return archive;
    },
    release(this: void, owner: object) {
      archives.delete(owner);
    },
    async exportLog(owner: object, source: LogSource, filter: AuditFilter): Promise<ArchiveFile> {
      const { chatId, serverId } = filter;
      const archive = archives.get(owner);
      if (source.kind === "archive" && archive?.id !== source.id)
        throw new Error("Archive unavailable");
      const rows = (source.kind === "live" ? await entries({}) : archive!.entries).filter(
        (row) =>
          (chatId === undefined || chatId === row.chatId) &&
          (serverId === undefined || serverId === row.target),
      );
      if (!rows.length) throw new Error("Archive unavailable");
      return formatArchive(rows[0]!.session, rows, filter);
    },
  };
}
