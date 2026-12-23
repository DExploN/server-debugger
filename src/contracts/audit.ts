import type { Mode } from "./results";

interface AuditEntryFields {
  readonly version: 1;
  readonly session: string;
  /** Session-wide dispatch sequence, starting at 1. */
  readonly seq: number;
  /** ISO 8601 timestamps. */
  readonly at: string;
  readonly completedAt: string;
  readonly chatId: string;
  readonly chat: string;
  readonly target: string;
  readonly text?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly error?: string;
  readonly truncated: boolean;
  readonly status: "ok" | "error" | "partial" | "unknown" | "withheld";
}

export type AuditEntry = AuditEntryFields &
  (
    | {
        readonly type: "SSH";
        readonly headers?: string;
        readonly args?: string;
        readonly stdin?: string;
        readonly code?: number;
        readonly container?: {
          readonly id: string;
          readonly operation: "logs" | "restart";
        };
      }
    | {
        readonly type: "SFTP";
        readonly action: "read" | "copy";
        readonly paths?: readonly string[];
      }
    | {
        readonly type: "SQL";
        readonly dbms?: string;
        readonly database?: string;
        readonly mode: Mode;
        readonly rowCount?: number;
      }
  );

export interface AuditFilter {
  readonly chatId?: string;
  readonly serverId?: string;
}
