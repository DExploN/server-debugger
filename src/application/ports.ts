import type { ResultId, ResultView } from "../contracts/results";
import type { SdkComparison } from "../contracts/sdk";
import type { Plan } from "../domain/action";
import type { checkReadCommand, Facts } from "../domain/policy";
import type { ActionGuard, createApproval } from "./approval";
import type { FilePreview } from "../contracts/files";
import type { Audit, Outcome } from "./audit-types";
import type { createResults } from "./results";
import type { CommandArgument, CommandCall, CommandInput, UtilityCall } from "../contracts/command";
import type { PipelineLimits } from "../domain/pipeline";
import type { Scope, Session } from "./session";

export interface ActionKey {
  readonly profileId: string;
  readonly sessionId: string;
  readonly chatId: string;
  readonly dialogId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly actionId: string;
}

export interface PluginRecipient {
  readonly owner: object;
}

export interface PreparedCommand {
  readonly status: "prepared";
  readonly scope: Scope;
  readonly input: CommandInput & { readonly targetId: string };
  readonly key: ActionKey;
  readonly guard: ActionGuard;
  readonly composition: {
    readonly composed: boolean;
    readonly ruleKeys: readonly string[];
    command(
      call: UtilityCall,
    ): Extract<ReturnType<typeof checkReadCommand<readonly CommandArgument[]>>, { ok: true }>;
    limits(call: CommandCall): PipelineLimits;
  };
  claim(): boolean;
}

export interface ToolInvocationOptions {
  readonly guard?: ActionGuard;
  readonly pluginRecipient?: PluginRecipient;
  readonly diagnostic?: true;
  /** Set by the diagnostic catalog for direct ssh-exec, outside tool arguments. */
  readonly agentSshExec?: true;
}

export interface ActionRequest extends ToolInvocationOptions {
  readonly key: ActionKey;
  readonly utilityVersion: string;
  readonly input: unknown;
  readonly preparedCommand?: PreparedCommand;
  readonly filePreview?: FilePreview;
  onPublished?(this: void): void;
  onSettled?(this: void, reply: ActionReply): void;
}

export type { ActionGuard } from "./approval";

export type ActionReply =
  | {
      readonly status: "denied";
      readonly code: "OPERATOR_DECLINED";
      readonly reason?: string;
    }
  | {
      readonly status: "denied";
      readonly code: "EXPLANATION_REQUIRED";
      readonly revision: { readonly command: string; readonly target: string };
    }
  | {
      readonly status: "denied";
      readonly code?:
        | "ID_REUSED"
        | "AUDIT_IO"
        | "CLARIFY"
        | "PREPARE_FAILED"
        | "INVALID"
        | "STALE"
        | "SOURCE_CHANGED"
        | "UNAVAILABLE"
        | "DENIED";
      readonly reason?: string;
    }
  | {
      readonly status: Outcome["status"];
      readonly code?: "AUDIT_IO" | "RESULT_LIMIT";
      readonly reason?: NonNullable<Outcome["reason"]>;
      readonly truncated?: true;
      readonly output?: DeliveredOutput;
      readonly result?: Exclude<ResultView, { kind: "denied" | "page" }>;
      readonly action?: ActualAction;
      readonly comparison?: SdkComparison;
    };

export interface ActualAction {
  readonly kind: Plan["action"]["kind"];
  readonly targetIds: readonly string[];
  readonly effect: Plan["effect"];
  readonly edited: true;
  readonly revisionId: string;
}

type CompletedOutcome = Exclude<Outcome, { status: "notSent" }>;

export type DeliveredOutput = Pick<
  CompletedOutcome,
  "status" | "stdout" | "stderr" | "errorText" | "code" | "truncated"
>;

export interface Executor {
  /** Hands off synchronously or throws before handoff. The promise reports the outcome. */
  start(plan: Plan): Promise<Outcome>;
}

export interface PreparedAction {
  readonly plan: Plan;
  readonly facts: Facts;
  /** Verified independently before probing remote resources in final preparation. */
  readonly transportFingerprint?: string;
  readonly local?: Executor & { release(): Promise<void> };
}

export interface ExecutionPorts {
  readonly session: Session;
  readonly audit: Audit;
  readonly executor: Executor;
  readonly approval: Pick<ReturnType<typeof createApproval>, "propose" | "consume">;
  readonly maxPending: number;
  readonly results?: Pick<ReturnType<typeof createResults>, "save" | "read">;
  publishOperatorResult?(scope: Scope, resultId: ResultId): void;
  /** Authorizes the caller against the original key, including ownership across sessions. */
  authorizeReplay(scope: Scope, key: ActionKey): boolean;
  /** Transport preflight for new work, after checking for an authorized replay. */
  checkNewAction?(scope: Scope, request: ActionRequest): ActionReply | undefined;
  /** Only final preparation, after a durable intent, may retain a local executor. */
  prepareAction(
    scope: Scope,
    request: ActionRequest,
    final?: boolean,
    expectedTransport?: string,
  ): Promise<PreparedAction>;
}
