import { probeSource } from "./self-check.js";
export type RpcId = string | number;

export type RpcError = { code: number; message: string; data?: unknown };
export type RpcReply = { id: RpcId; result: unknown } | { id: RpcId; error: RpcError };
export type ServerRequest = { id: RpcId; method: string; params?: unknown };
export type ServerNotification = { method: string; params?: unknown };
export type IncomingFrame = RpcReply | ServerRequest | ServerNotification;

type ApprovalPolicy =
  | "never"
  | "on-request"
  | "untrusted"
  | {
      granular: {
        sandbox_approval: boolean;
        rules: boolean;
        skill_approval: boolean;
        request_permissions: boolean;
        mcp_elicitations: boolean;
      };
    };

type ThreadOptions = {
  cwd?: string | null;
  approvalPolicy?: ApprovalPolicy | null;
  sandbox?: "read-only" | "workspace-write" | "danger-full-access" | null;
};

export type DynamicToolSpec = {
  type: "function";
  name: string;
  description: string;
  inputSchema: unknown;
  deferLoading?: boolean;
};

type TextInput = {
  type: "text";
  text: string;
  text_elements: readonly {
    byteRange: { start: number; end: number };
    placeholder: string | null;
  }[];
};

type RequestParams = {
  initialize: {
    clientInfo: { name: string; title: string | null; version: string };
    capabilities: { experimentalApi: true; requestAttestation: boolean };
  };
  "config/read": { includeLayers?: boolean; cwd?: string | null };
  "configRequirements/read": Record<string, never>;
  "account/read": { refreshToken?: boolean };
  "command/exec": { command: string[]; cwd: string; permissionProfile: "diagnostic" };
  "skills/list": { cwds: string[] };
  "model/list": { cursor?: string | null; includeHidden?: boolean | null };
  "thread/start":
    | ProjectThread
    | (ThreadOptions & {
        model?: string | null;
        approvalsReviewer?: "user";
        ephemeral?: boolean | null;
        isolatedDynamicTools?: boolean;
        dynamicTools?: readonly DynamicToolSpec[] | null;
        baseInstructions?: string;
        developerInstructions?: string;
        environments?: readonly [];
      });
  "thread/resume": ThreadOptions & { threadId: string };
  "turn/start": {
    clientUserMessageId?: string;
    threadId: string;
    model?: string | null;
    effort?: string | null;
    input: readonly TextInput[];
    cwd?: string;
    approvalPolicy?: "never";
    approvalsReviewer?: "user";
    sandboxPolicy?: { type: "readOnly"; networkAccess: false };
    environments?: readonly [];
  };
  "turn/steer": {
    threadId: string;
    clientUserMessageId?: string;
    expectedTurnId: string;
    input: readonly TextInput[];
  };
  "turn/interrupt": { threadId: string; turnId: string };
};

export type ClientMethod = keyof RequestParams;
export type ClientRequest = {
  [Method in ClientMethod]: { id: RpcId; method: Method; params: RequestParams[Method] };
}[ClientMethod];

export class ProtocolError extends Error {
  readonly code: "FRAME" | "INVALID_ID";

  constructor(code: "FRAME" | "INVALID_ID") {
    super(code === "INVALID_ID" ? "Invalid Codex RPC ID" : "Invalid Codex protocol frame");
    this.code = code;
  }
}

function check(valid: boolean): asserts valid {
  if (!valid) throw new ProtocolError("FRAME");
}

function object(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function string(value: unknown): value is string {
  return typeof value === "string";
}

function boolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

function integer(value: unknown): value is number {
  return Number.isSafeInteger(value);
}

function nullableString(value: unknown): boolean {
  return value === null || string(value);
}

function fields(value: Record<string, unknown>, ...keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function readId(value: unknown): RpcId {
  if (string(value) || integer(value)) return value;
  throw new ProtocolError("INVALID_ID");
}

// JSON.parse owns grammar validation. Scan raw tokens first to retain key multiplicity and ID spelling.
function checkWireTokens(line: string) {
  const token = /("(?:[^"\\]|\\[\s\S])*")([\t\r\n ]*:)?|[{}[\]]/g;
  const numberToken = /[\t\r\n ]*(-?\d[^\t\r\n ,}\]]*)/y;
  const scopes: Array<Set<string> | null> = [];
  let paramsStart = -1;
  let paramsIdToken: string | undefined;
  for (const match of line.matchAll(token)) {
    const [raw, quoted, colon] = match;
    if (raw === "{" || raw === "[") {
      scopes.push(raw === "{" ? new Set() : null);
    } else if (raw === "}" || raw === "]") {
      scopes.pop();
      if (scopes.length === 1) paramsStart = -1;
    } else if (quoted !== undefined && colon !== undefined) {
      const scope = scopes.at(-1);
      check(scope != null);
      const key: unknown = JSON.parse(quoted);
      check(string(key) && key !== "__proto__" && key !== "constructor" && key !== "prototype");
      check(!scope.has(key));
      scope.add(key);

      const valueStart = match.index + raw.length;
      if (scopes.length === 1 && key === "params") paramsStart = valueStart;
      const envelopeId = scopes.length === 1 && key === "id";
      const paramsId = scopes.length === 2 && paramsStart >= 0 && key === "requestId";
      if (envelopeId || paramsId) {
        numberToken.lastIndex = valueStart;
        const source = numberToken.exec(line)?.[1];
        if (envelopeId) checkNumericId(source);
        else paramsIdToken = source;
      }
    }
  }
  return paramsIdToken;
}

function checkNumericId(source: string | undefined) {
  if (source === undefined) return;
  // Codex uses an integer token for numeric IDs, so fractions and exponents cannot alias an ID.
  if (!/^-?(?:0|[1-9]\d*)$/.test(source) || !integer(Number(source))) {
    throw new ProtocolError("INVALID_ID");
  }
}

export function decodeReply(frame: unknown): RpcReply {
  check(object(frame) && Object.hasOwn(frame, "id"));
  const id = readId(frame.id);
  if (Object.hasOwn(frame, "result")) {
    check(fields(frame, "id", "result") && frame.result !== undefined);
    return { id, result: frame.result };
  }
  const error = frame.error;
  check(fields(frame, "id", "error") && object(error));
  check(fields(error, "code", "message", "data") && integer(error.code) && string(error.message));
  return { id, error: { ...error, code: error.code, message: error.message } };
}

export function decodeFrame(line: string): IncomingFrame {
  let frame: unknown;
  let paramsIdToken;
  try {
    paramsIdToken = checkWireTokens(line);
    frame = JSON.parse(line);
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    throw new ProtocolError("FRAME");
  }
  check(object(frame));
  if (Object.hasOwn(frame, "id")) readId(frame.id);
  if (!Object.hasOwn(frame, "method")) return decodeReply(frame);
  const request = Object.hasOwn(frame, "id");
  check(
    (request
      ? fields(frame, "id", "method", "params")
      : fields(frame, "method", "params", "emittedAtMs")) &&
      optional(frame, "emittedAtMs", integer) &&
      string(frame.method) &&
      frame.method.length > 0,
  );

  const { method, params } = frame;
  if (request) {
    if (method === "item/tool/call") {
      check(
        object(params) &&
          hasTurnIds(params) &&
          string(params.callId) &&
          nullableString(params.namespace) &&
          string(params.tool) &&
          Object.hasOwn(params, "arguments") &&
          (!Object.hasOwn(params, "supportedResultFormat") ||
            params.supportedResultFormat === "structuredContent"),
      );
    }
    return { ...frame, id: readId(frame.id), method };
  }

  switch (method) {
    case "item/agentMessage/delta":
      check(object(params) && hasTurnIds(params) && string(params.itemId) && string(params.delta));
      break;
    case "item/started":
    case "item/completed":
      check(object(params) && hasTurnIds(params) && object(params.item));
      break;
    case "turn/started":
    case "turn/completed":
      check(object(params) && string(params.threadId) && isTurn(params.turn));
      break;
    case "serverRequest/resolved":
      check(object(params) && string(params.threadId));
      checkNumericId(paramsIdToken);
      readId(params.requestId);
      break;
  }
  return { ...frame, method };
}

function hasTurnIds(value: Record<string, unknown>): boolean {
  return string(value.threadId) && string(value.turnId);
}

function isTurn(value: unknown): boolean {
  return (
    object(value) &&
    string(value.id) &&
    nullableString(value.clientTurnId) &&
    nullableString(value.rootTurnId) &&
    Array.isArray(value.items) &&
    value.items.every(object) &&
    (value.itemsView === "notLoaded" ||
      value.itemsView === "summary" ||
      value.itemsView === "full") &&
    (value.status === "completed" ||
      value.status === "interrupted" ||
      value.status === "failed" ||
      value.status === "inProgress") &&
    (value.error === null || (object(value.error) && string(value.error.message))) &&
    (value.startedAt === null || integer(value.startedAt)) &&
    (value.completedAt === null || integer(value.completedAt)) &&
    (value.durationMs === null || integer(value.durationMs))
  );
}

export function decodeResult(method: ClientMethod, result: unknown): unknown {
  check(object(result));
  switch (method) {
    case "command/exec":
      check(
        integer(result.exitCode) &&
          typeof result.stdout === "string" &&
          typeof result.stderr === "string",
      );
      break;
    case "initialize":
      check(
        string(result.userAgent) &&
          string(result.codexHome) &&
          string(result.platformFamily) &&
          string(result.platformOs),
      );
      break;
    case "config/read":
      check(
        object(result.config) &&
          object(result.config.mcp_servers) &&
          object(result.config.plugins) &&
          optional(
            result.config,
            "approval_policy",
            (value) => value === null || isApprovalPolicy(value),
          ) &&
          optional(result.config, "sandbox_mode", isSandboxMode) &&
          object(result.origins) &&
          optional(
            result,
            "layers",
            (value) => value === null || (Array.isArray(value) && value.every(object)),
          ),
      );
      break;
    case "account/read":
      check(
        isAccount(result.account) &&
          nullableString(result.userId) &&
          boolean(result.requiresOpenaiAuth) &&
          (result.workspaceRouting === null ||
            (object(result.workspaceRouting) &&
              string(result.workspaceRouting.chatgptAccountId) &&
              string(result.workspaceRouting.backendOrigin) &&
              (result.workspaceRouting.accountRoutingOverride === "NO_CONSTRAINT" ||
                result.workspaceRouting.accountRoutingOverride === "us" ||
                result.workspaceRouting.accountRoutingOverride === "us_cr"))),
      );
      break;
    case "configRequirements/read":
      check(
        (result.requirements === null || object(result.requirements)) &&
          boolean(result.supportsIndependentSpeedModes),
      );
      break;
    case "skills/list":
      check(Array.isArray(result.data) && result.data.every(object));
      break;
    case "model/list":
      check(
        optional(result, "nextCursor", nullableString) &&
          Array.isArray(result.data) &&
          result.data.every(
            (model: unknown) =>
              object(model) &&
              string(model.id) &&
              string(model.model) &&
              string(model.displayName) &&
              boolean(model.hidden) &&
              boolean(model.isDefault) &&
              string(model.defaultReasoningEffort) &&
              Array.isArray(model.supportedReasoningEfforts) &&
              model.supportedReasoningEfforts.every(
                (option: unknown) => object(option) && string(option.reasoningEffort),
              ),
          ),
      );
      break;
    case "thread/start":
    case "thread/resume":
      check(
        object(result.thread) &&
          string(result.thread.id) &&
          boolean(result.thread.ephemeral) &&
          string(result.cwd) &&
          isApprovalPolicy(result.approvalPolicy) &&
          (result.approvalsReviewer === "user" ||
            result.approvalsReviewer === "auto_review" ||
            result.approvalsReviewer === "guardian_subagent") &&
          isSandbox(result.sandbox),
      );
      if (method === "thread/start") {
        check(
          optional(result, "isolatedDynamicTools", boolean) &&
            Array.isArray(result.instructionSources) &&
            result.instructionSources.every(string) &&
            Array.isArray(result.runtimeWorkspaceRoots) &&
            result.runtimeWorkspaceRoots.every(string),
        );
      }
      break;
    case "turn/start":
      check(isTurn(result.turn));
      break;
    case "turn/steer":
      check(string(result.turnId) && result.turnId.length > 0);
      break;
    case "turn/interrupt":
      check(fields(result));
      break;
    default:
      throw new ProtocolError("FRAME");
  }
  return result;
}

function isAccount(value: unknown): boolean {
  if (value === null) return true;
  if (!object(value)) return false;
  switch (value.type) {
    case "apiKey":
    case "gcp":
      return true;
    case "chatgpt":
      return (
        nullableString(value.email) && string(value.planType) && nullableString(value.workspaceName)
      );
    case "amazonBedrock":
      return boolean(value.usesCodexManagedCredentials);
    default:
      return false;
  }
}

function isApprovalPolicy(value: unknown): boolean {
  return (
    value === "never" ||
    value === "on-request" ||
    value === "untrusted" ||
    (object(value) &&
      object(value.granular) &&
      boolean(value.granular.sandbox_approval) &&
      boolean(value.granular.rules) &&
      boolean(value.granular.skill_approval) &&
      boolean(value.granular.request_permissions) &&
      boolean(value.granular.mcp_elicitations))
  );
}

function isSandbox(value: unknown): boolean {
  if (!object(value)) return false;
  switch (value.type) {
    case "dangerFullAccess":
      return true;
    case "readOnly":
      return boolean(value.networkAccess);
    case "externalSandbox":
      return value.networkAccess === "restricted" || value.networkAccess === "enabled";
    case "workspaceWrite":
      return (
        Array.isArray(value.writableRoots) &&
        value.writableRoots.every(string) &&
        boolean(value.networkAccess) &&
        boolean(value.excludeTmpdirEnvVar) &&
        boolean(value.excludeSlashTmp)
      );
    default:
      return false;
  }
}

function optional(value: Record<string, unknown>, key: string, guard: (input: unknown) => boolean) {
  return !Object.hasOwn(value, key) || guard(value[key]);
}

function isSandboxMode(value: unknown): boolean {
  return (
    value === null ||
    value === "read-only" ||
    value === "workspace-write" ||
    value === "danger-full-access"
  );
}

function isThreadOptions(params: Record<string, unknown>): boolean {
  return (
    optional(params, "cwd", nullableString) &&
    optional(params, "approvalPolicy", (value) => value === null || isApprovalPolicy(value)) &&
    optional(params, "sandbox", isSandboxMode)
  );
}

function isDynamicTool(value: unknown): boolean {
  return (
    object(value) &&
    fields(value, "type", "name", "description", "inputSchema", "deferLoading") &&
    value.type === "function" &&
    string(value.name) &&
    string(value.description) &&
    Object.hasOwn(value, "inputSchema") &&
    value.inputSchema !== undefined &&
    optional(value, "deferLoading", boolean)
  );
}

function isTextInput(value: unknown): boolean {
  return (
    object(value) &&
    fields(value, "type", "text", "text_elements") &&
    value.type === "text" &&
    string(value.text) &&
    Array.isArray(value.text_elements) &&
    value.text_elements.every(
      (element: unknown) =>
        object(element) &&
        object(element.byteRange) &&
        integer(element.byteRange.start) &&
        integer(element.byteRange.end) &&
        element.byteRange.start >= 0 &&
        element.byteRange.end >= element.byteRange.start &&
        nullableString(element.placeholder),
    )
  );
}

export function decodeRequest(frame: unknown, project = false, node?: string): ClientRequest {
  check(object(frame) && fields(frame, "id", "method", "params") && Object.hasOwn(frame, "id"));
  readId(frame.id);
  const { params } = frame;
  check(object(params));
  switch (frame.method) {
    case "command/exec":
      const argv = params.command;
      check(
        project &&
          fields(params, "command", "cwd", "permissionProfile") &&
          params.permissionProfile === "diagnostic" &&
          string(params.cwd) &&
          Array.isArray(argv) &&
          argv.length === 7 &&
          string(node) &&
          argv[0] === node &&
          argv[1] === "--openssl-config=/dev/null" &&
          argv[2] === "-e" &&
          argv[3] === probeSource &&
          string(argv[4]) &&
          argv[4].startsWith(params.cwd + "/.sd-check-") &&
          /^\.sd-check-[a-zA-Z0-9]{6}\/control$/.test(argv[4].slice(params.cwd.length + 1)) &&
          string(argv[5]) &&
          /^\d{1,5}$/.test(argv[5]) &&
          string(argv[6]) &&
          /^\/tmp\/sd-check-[a-zA-Z0-9]{6}$/.test(argv[6]),
      );
      break;
    case "initialize": {
      const { clientInfo, capabilities } = params;
      check(
        fields(params, "clientInfo", "capabilities") &&
          object(clientInfo) &&
          object(capabilities) &&
          fields(clientInfo, "name", "title", "version") &&
          string(clientInfo.name) &&
          nullableString(clientInfo.title) &&
          string(clientInfo.version) &&
          fields(capabilities, "experimentalApi", "requestAttestation") &&
          capabilities.experimentalApi === true &&
          boolean(capabilities.requestAttestation),
      );
      break;
    }
    case "config/read":
      check(
        fields(params, "includeLayers", "cwd") &&
          optional(params, "includeLayers", boolean) &&
          optional(params, "cwd", nullableString),
      );
      break;
    case "configRequirements/read":
      check(fields(params));
      break;
    case "account/read":
      check(fields(params, "refreshToken") && optional(params, "refreshToken", boolean));
      break;
    case "skills/list":
      check(
        project &&
          fields(params, "cwds") &&
          Array.isArray(params.cwds) &&
          params.cwds.length === 1 &&
          string(params.cwds[0]),
      );
      break;
    case "model/list":
      check(
        fields(params, "cursor", "includeHidden") &&
          optional(params, "cursor", nullableString) &&
          optional(params, "includeHidden", (value) => value === null || boolean(value)),
      );
      break;
    case "thread/start":
      if (project) {
        decodeProjectThread(params);
        break;
      }
      check(
        fields(
          params,
          "model",
          "cwd",
          "approvalPolicy",
          "approvalsReviewer",
          "sandbox",
          "ephemeral",
          "isolatedDynamicTools",
          "dynamicTools",
          "baseInstructions",
          "developerInstructions",
          "environments",
        ) &&
          isThreadOptions(params) &&
          optional(params, "model", nullableString) &&
          optional(params, "approvalsReviewer", (value) => value === "user") &&
          optional(params, "ephemeral", (value) => value === null || boolean(value)) &&
          optional(params, "isolatedDynamicTools", boolean) &&
          optional(params, "baseInstructions", string) &&
          optional(params, "developerInstructions", string) &&
          optional(params, "environments", (value) => Array.isArray(value) && value.length === 0) &&
          optional(
            params,
            "dynamicTools",
            (value) => value === null || (Array.isArray(value) && value.every(isDynamicTool)),
          ),
      );
      break;
    case "thread/resume":
      check(
        fields(params, "threadId", "cwd", "approvalPolicy", "sandbox") &&
          string(params.threadId) &&
          isThreadOptions(params),
      );
      break;
    case "turn/start":
      check(
        fields(
          params,
          "threadId",
          "model",
          "effort",
          "input",
          "clientUserMessageId",
          "cwd",
          "approvalPolicy",
          "approvalsReviewer",
          "sandboxPolicy",
          "environments",
        ) &&
          string(params.threadId) &&
          optional(params, "model", nullableString) &&
          optional(params, "effort", nullableString) &&
          optional(params, "clientUserMessageId", string) &&
          Array.isArray(params.input) &&
          params.input.every(isTextInput) &&
          optional(params, "cwd", string) &&
          optional(params, "environments", (value) => Array.isArray(value) && value.length === 0) &&
          optional(params, "approvalPolicy", (value) => value === "never") &&
          optional(params, "approvalsReviewer", (value) => value === "user") &&
          optional(
            params,
            "sandboxPolicy",
            (value) =>
              object(value) &&
              fields(value, "type", "networkAccess") &&
              value.type === "readOnly" &&
              value.networkAccess === false,
          ),
      );
      break;
    case "turn/steer":
      check(
        fields(params, "threadId", "expectedTurnId", "input", "clientUserMessageId") &&
          string(params.threadId) &&
          params.threadId.length > 0 &&
          string(params.expectedTurnId) &&
          params.expectedTurnId.length > 0 &&
          optional(params, "clientUserMessageId", string) &&
          Array.isArray(params.input) &&
          params.input.length > 0 &&
          params.input.every(isTextInput),
      );
      break;
    case "turn/interrupt":
      check(fields(params, "threadId", "turnId") && hasTurnIds(params));
      break;
    default:
      throw new ProtocolError("FRAME");
  }
  return frame as ClientRequest;
}

export function decodeToolResult(result: unknown): unknown {
  check(
    object(result) &&
      fields(result, "contentItems", "success") &&
      boolean(result.success) &&
      Array.isArray(result.contentItems) &&
      result.contentItems.every(
        (item: unknown) =>
          object(item) &&
          ((item.type === "inputText" && fields(item, "type", "text") && string(item.text)) ||
            (item.type === "inputImage" &&
              fields(item, "type", "imageUrl") &&
              string(item.imageUrl)) ||
            (item.type === "inputAudio" &&
              fields(item, "type", "audioUrl") &&
              string(item.audioUrl))),
      ),
  );
  return result;
}

// Only the project transport admits this variant.
export type ProjectThread = {
  cwd: string;
  permissions: "diagnostic";
  approvalPolicy: "never";
  approvalsReviewer: "user";
  ephemeral: true;
  model?: string;
  developerInstructions: string;
  config: {
    model?: string;
    model_reasoning_effort?: string;
    mcp_servers?: Record<string, unknown>;
  };
  dynamicTools: readonly DynamicToolSpec[];
};

export function decodeProjectThread(params: unknown): ProjectThread {
  check(
    object(params) &&
      fields(
        params,
        "cwd",
        "permissions",
        "model",
        "developerInstructions",
        "approvalPolicy",
        "approvalsReviewer",
        "ephemeral",
        "config",
        "dynamicTools",
      ) &&
      string(params.cwd) &&
      params.cwd.startsWith("/") &&
      params.permissions === "diagnostic" &&
      params.approvalPolicy === "never" &&
      params.approvalsReviewer === "user" &&
      params.ephemeral === true &&
      object(params.config) &&
      optional(params, "model", string) &&
      string(params.developerInstructions) &&
      fields(params.config, "model", "model_reasoning_effort", "mcp_servers") &&
      optional(params.config, "mcp_servers", object) &&
      optional(params.config, "model", string) &&
      optional(params.config, "model_reasoning_effort", string) &&
      Array.isArray(params.dynamicTools) &&
      params.dynamicTools.every(isDynamicTool),
  );
  return params as ProjectThread;
}

export function projectThreadId(result: unknown, cwd: string, sources: readonly string[]) {
  decodeResult("thread/start", result);
  check(
    object(result) &&
      object(result.thread) &&
      string(result.thread.id) &&
      result.thread.id.length > 0 &&
      result.thread.ephemeral === true &&
      result.thread.cwd === cwd &&
      object(result.sandbox) &&
      result.sandbox.type === "readOnly" &&
      result.sandbox.networkAccess === false &&
      result.cwd === cwd &&
      result.approvalPolicy === "never" &&
      result.approvalsReviewer === "user" &&
      result.isolatedDynamicTools !== true &&
      object(result.activePermissionProfile) &&
      result.activePermissionProfile.id === "diagnostic" &&
      result.activePermissionProfile.extends === null &&
      Array.isArray(result.runtimeWorkspaceRoots) &&
      result.runtimeWorkspaceRoots.length === 1 &&
      result.runtimeWorkspaceRoots[0] === cwd &&
      Array.isArray(result.instructionSources) &&
      result.instructionSources.length === sources.length &&
      result.instructionSources.every((source, i) => source === sources[i]),
  );
  return result.thread.id;
}
