import type { AuditEntry } from "../../src/contracts/audit";

export function archiveEntries(session: string): AuditEntry[] {
  return ["prod", "prod", "stage", "prod", "stage"].map((target, index) => {
    const common = {
      version: 1,
      session,
      seq: index + 1,
      at: "2026-12-23T08:21:10.000Z",
      completedAt: "2026-12-23T08:21:11.000Z",
      chatId: index === 4 ? "B" : "A",
      chat: index === 4 ? "Chat B" : "Chat A",
      target,
      status: "ok",
      truncated: false,
    } as const;
    return index === 1
      ? { ...common, type: "SFTP", action: "copy", paths: ["/source", "/destination"] }
      : {
          ...common,
          type: "SSH",
          text: session === "live" ? "LIVE_ONLY" : "<script>alert(1)</script>",
          code: 0,
        };
  });
}
