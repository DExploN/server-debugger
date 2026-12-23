import type { PluginFailure, Scalar, SdkReply } from "./sdk";

export interface PluginLimits {
  readonly bundleBytes: number;
  readonly responseBytes: number;
  readonly memoryBytes: number;
  readonly cpuMs: number;
  readonly calls: number;
  readonly parallel: number;
}

export interface PluginInvocation {
  readonly args: Readonly<Record<string, Scalar>>;
  current(): boolean;
  subscribe(stop: () => void): () => void;
  handleSdk(message: unknown): Promise<SdkReply>;
  revoke(): void;
}

export type PluginRunReply =
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly code: PluginFailure };

export interface PluginStart {
  readonly entry: string;
  readonly modules: Readonly<Record<string, string>>;
  readonly args: Readonly<Record<string, Scalar>>;
  readonly limits: PluginLimits;
}

export type PluginInput =
  | PluginStart
  | { readonly id: number; readonly sequence: number; readonly reply: SdkReply };

export type PluginOutput =
  | { readonly kind: "ready"; readonly policy: "linux-x64-v1" }
  | { readonly kind: "waiting"; readonly sequence: number }
  | { readonly kind: "request"; readonly id: number; readonly json: string }
  | { readonly kind: "done"; readonly reply: PluginRunReply };

export const sdkModule = "@server-debugger/sdk";
export const sdkMessageBytes = 64 * 1024;
export const wasmPageBytes = 64 * 1024;
export const wasmInitialPages = 256;

export function exceedsPluginBudget(used: number, limit: number) {
  return used > limit;
}
