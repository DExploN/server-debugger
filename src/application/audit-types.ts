import type { AuditEntry, AuditFilter } from "../contracts/audit";
import type { Table } from "../contracts/results";
import type { Effect, Plan } from "../domain/action";
import type { DataClass } from "../domain/disclosure";

interface ClassifiedText {
  readonly value: string;
  readonly sources: readonly DataClass[];
}

export type DiagnosticPage = {
  readonly format: "utf8" | "base64" | "json";
  readonly end: boolean;
  readonly continuation?: string;
};

export type Outcome =
  | { readonly status: "notSent"; readonly reason?: "SPAWN" | "CANCELLED" | "PERMISSION" }
  | {
      readonly status: AuditEntry["status"];
      readonly reason?: "TIMEOUT" | "CANCELLED" | "STATUS_LOST" | "PERMISSION" | "SOURCE_CHANGED";
      readonly truncated?: true;
      readonly stdout?: ClassifiedText;
      readonly stderr?: ClassifiedText;
      /** Raw executor failure. Only classified errorText is eligible for the audit entry. */
      readonly error?: unknown;
      readonly errorText?: ClassifiedText;
      readonly code?: number;
      readonly page?: DiagnosticPage;
      readonly table?: Table;
      readonly operatorTable?: Table;
    };

export type EffectKey = string;

export interface EffectIdentity {
  readonly key: EffectKey;
  readonly fingerprint: string;
}

interface Identity {
  readonly id: string;
  readonly session: string;
  readonly chatId: string;
  readonly serverId: string;
  readonly key: EffectKey;
  readonly fingerprint: string;
  readonly effect: Effect;
  /** Null represents a conflict scope that could not be determined. */
  readonly resourceKeys: readonly string[] | null;
}

export interface Intent extends Identity {
  readonly kind: "intent";
  readonly version: 1;
  readonly delivery: Plan["delivery"];
  readonly fields: SafeIntentFields;
}

export type FinalRecord = Identity & {
  readonly kind: "final";
  readonly version: 1;
} & (
    | { readonly status: "notSent"; readonly seq?: number }
    | { readonly status: AuditEntry["status"]; readonly entry: AuditEntry }
  );

interface AuditDescription {
  /** Display metadata supplied by the host. */
  readonly chat: string;
  readonly target: string;
  readonly text?: ClassifiedText;
  readonly paths?: readonly ClassifiedText[];
  readonly headers?: ClassifiedText;
  readonly args?: ClassifiedText;
  readonly stdin?: ClassifiedText;
}

export interface AuditOptions {
  readonly sessionId: string;
  readonly now: () => number;
  readonly maxValueBytes: number;
  readonly describe: (plan: Plan) => AuditDescription;
}

export interface Audit {
  fingerprint(utilityVersion: string, input: unknown): string;
  resourceKeys(plan: Plan): Intent["resourceKeys"];
  prepare(plan: Plan, identity?: EffectIdentity, sessionOutput?: boolean): Promise<Intent>;
  /** Checks that a prepared intent can still be sent without waiting. */
  assertCanStart(intent: Intent): void;
  /** Reserves the sequence at handoff to the executor. */
  sent(intent: Intent): number;
  finish(intent: Intent, outcome: Outcome): Promise<void>;
  entries(filter: AuditFilter): Promise<AuditEntry[]>;
  unresolved(): Promise<Intent[]>;
  lookup(key: EffectKey): Promise<Intent | FinalRecord | null>;
}

export type JournalRecord = Intent | FinalRecord;

export interface AuditStore {
  readonly records: readonly JournalRecord[];
  append(record: JournalRecord): Promise<void>;
  fingerprint(value: string): string;
}

type SafeIntentFields<Entry extends AuditEntry = AuditEntry> = Entry extends AuditEntry
  ? Omit<
      Entry,
      | "version"
      | "session"
      | "chatId"
      | "seq"
      | "at"
      | "completedAt"
      | "status"
      | "stdout"
      | "stderr"
      | "error"
      | "code"
      | "rowCount"
    >
  : never;

export type SafeIntent = (plan: Plan, options: AuditOptions) => SafeIntentFields;

export type SafeOutcome = (
  intent: Intent,
  outcome: Outcome,
  options: AuditOptions,
) =>
  | { readonly status: "notSent" }
  | (Pick<AuditEntry, "status" | "stdout" | "stderr" | "error" | "truncated"> & {
      readonly code?: number;
      readonly rowCount?: number;
    });
