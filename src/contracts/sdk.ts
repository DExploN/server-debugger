import type { ResultView } from "./results";

export type SdkCapability =
  | "ssh"
  | "ssh-proposal"
  | "files"
  | "pipeline"
  | "form"
  | "editor"
  | "table"
  | "results"
  | "invoke";

export type Scalar = string | boolean | number;
type Args = Readonly<Record<string, Scalar>>;
type File = { readonly serverId: string; readonly path: string };

export interface FormField {
  readonly id: string;
  readonly label: string;
  readonly type: "text" | "number" | "boolean";
  readonly privacy: "public" | "private" | "secret";
  readonly required: boolean;
}

export interface FormSpec {
  readonly title: string;
  readonly fields: readonly FormField[];
}

export interface FormValues {
  readonly values: Args;
  readonly privateResultId?: string;
}

export interface FormPrompt {
  readonly id: string;
  readonly callId: string;
  readonly toolId: string;
  readonly revision: string;
  readonly kind: "form" | "editor";
  readonly schema: FormSpec;
}

export type SdkMessage =
  | { op: "invoke"; toolId: string; args: Args }
  | { op: "commandRevision"; toolId: string }
  | { op: "ssh"; toolId: string; revision: string; args: Record<string, unknown> }
  | { op: "proposeSsh"; target: string; command: string; purpose: string; details: string }
  | { op: "readFile"; target: string; path: string }
  | { op: "compare"; from: File; to: File }
  | { op: "writeFile"; diffId: string }
  | { op: "runPipeline"; revision: string; args: Record<string, unknown> }
  | { op: "form" | "editor"; schema: FormSpec }
  | { op: "table" | "read" | "save"; resultId: string }
  | { op: "filter"; resultId: string; pattern: string };

export type PluginFailure =
  | "ISOLATION_UNAVAILABLE"
  | "STOPPED"
  | "BUNDLE_LIMIT"
  | "RESPONSE_LIMIT"
  | "COMPUTE_LIMIT"
  | "MEMORY_LIMIT"
  | "BUDGET"
  | "FAILED";

export type SdkReply =
  | { readonly ok: false; readonly code: "INVALID" | "DENIED" | "STALE" | "DEPTH" | PluginFailure }
  | {
      readonly ok: true;
      readonly status?: "ok" | "error" | "unknown" | "partial" | "notSent" | "withheld";
      readonly stdout?: string;
      readonly revision?: string;
      readonly stderr?: string;
      readonly truncated?: true;
      readonly result?: Exclude<ResultView, { kind: "denied" | "page" }>;
      readonly resultId?: string;
      readonly form?: FormValues;
      readonly comparison?: SdkComparison;
    };

export type SdkComparison =
  | { readonly kind: "equal" }
  | { readonly kind: "different"; readonly diffId: string };
