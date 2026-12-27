import { hasFields, isArrayOf } from "./shape.js";

export interface FileRef {
  readonly serverId: string;
  readonly path: string;
}

export interface FilePair {
  readonly from: FileRef;
  readonly to: FileRef;
}

export interface CompareProposal extends FilePair {
  readonly id: string;
  readonly revision: number;
  readonly result: DiffView | null;
}

export interface FilePreview {
  readonly proposalId: string;
  readonly lines: readonly string[];
}

export type DiffView =
  | {
      readonly kind: "unavailable";
      readonly reason:
        | "source"
        | "destination"
        | "source-permission"
        | "destination-permission"
        | "preview"
        | "unconfigured"
        | "stale";
    }
  | ({ readonly kind: "equal" } & FilePair)
  | ({
      readonly kind: "different";
      readonly id: string;
      readonly lines: readonly string[];
    } & FilePair);

export type CopyResult =
  | "ok"
  | "ok-audit-failed"
  | "denied"
  | "conflict"
  | "error"
  | "unknown"
  | "STALE";

export interface FileActions {
  changePair(id: string, from: FileRef, to: FileRef): Promise<void>;
  compareFiles(id: string, from: FileRef, to: FileRef): Promise<DiffView>;
  requestCopy(diffId: string): Promise<CopyResult>;
}

function isFileId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && value.trim().length > 0;
}

export function isFileRef(value: unknown): value is FileRef {
  return (
    hasFields(value, "serverId", "path") &&
    (value.serverId === "" || isFileId(value.serverId)) &&
    typeof value.path === "string" &&
    value.path.startsWith("/") &&
    value.path.length <= 4096 &&
    !value.path.includes("\0")
  );
}

export function sameFile(left: FileRef, right: FileRef): boolean {
  return left.serverId === right.serverId && left.path === right.path;
}

export function isCompareProposal(value: unknown): value is CompareProposal {
  return (
    hasFields(value, "id", "revision", "from", "to", "result") &&
    isFileId(value.id) &&
    typeof value.revision === "number" &&
    Number.isSafeInteger(value.revision) &&
    value.revision >= 0 &&
    isFileRef(value.from) &&
    isFileRef(value.to) &&
    (value.result === null ||
      (isDiffView(value.result) &&
        (value.result.kind === "unavailable" ||
          (sameFile(value.from, value.result.from) && sameFile(value.to, value.result.to)))))
  );
}

export function isDiffLines(value: unknown): value is readonly string[] {
  return (
    isArrayOf(
      value,
      (line): line is string =>
        typeof line === "string" && line.length <= 4096 && /^[−+] /.test(line),
      128,
    ) &&
    value.length > 0 &&
    value.reduce((size, line) => size + line.length, 0) <= 8192
  );
}

export function isDiffView(value: unknown): value is DiffView {
  if (hasFields(value, "kind", "reason") && value.kind === "unavailable")
    return (
      value.reason === "source" ||
      value.reason === "destination" ||
      value.reason === "source-permission" ||
      value.reason === "destination-permission" ||
      value.reason === "preview" ||
      value.reason === "unconfigured" ||
      value.reason === "stale"
    );
  return (
    ((hasFields(value, "kind", "from", "to") && value.kind === "equal") ||
      (hasFields(value, "kind", "from", "to", "id", "lines") &&
        value.kind === "different" &&
        isFileId(value.id) &&
        isDiffLines(value.lines))) &&
    isFileRef(value.from) &&
    isFileRef(value.to)
  );
}

export function isCopyResult(value: unknown): value is CopyResult {
  return (
    value === "ok" ||
    value === "ok-audit-failed" ||
    value === "denied" ||
    value === "conflict" ||
    value === "error" ||
    value === "unknown" ||
    value === "STALE"
  );
}
