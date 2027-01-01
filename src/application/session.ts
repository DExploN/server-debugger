import type { Grants } from "../domain/access";
import type {
  ModelView,
  SelectedModel,
  ServerSettings,
  ServerSudo,
  ServerView,
  SudoGroup,
} from "../contracts/session";
import type { ActionGuard } from "./approval";
import { createTerminalJournal } from "./terminal";

export type ChatId = string;
const sudoGroups: readonly SudoGroup[] = ["system", "docker"];

declare function setTimeout(callback: () => void, delay: number): unknown;
declare function clearTimeout(timer: unknown): void;

export interface Target {
  readonly id: string;
  readonly alias: string;
}

export type TargetImport = Readonly<{ targets: readonly Target[]; revision: number }> &
  (
    | Readonly<{ status: "loading" | "ready" }>
    | Readonly<{ status: "unavailable"; reason: "unreadable" | "invalid-config" | "closed" }>
  );

export interface SudoEndpoint {
  readonly hostname: string;
  readonly port: number;
  readonly user: string;
}

export type SudoGrant = ServerSudo & SudoEndpoint;

interface SudoSettings {
  readonly grants: readonly SudoGrant[];
  save(grants: readonly SudoGrant[]): void;
  resolve(target: Target, snapshot: TargetImport): Promise<SudoEndpoint>;
  report(error: unknown): void;
}

function sameEndpoint(a: SudoEndpoint, b: SudoEndpoint) {
  return a.hostname === b.hostname && a.port === b.port && a.user === b.user;
}

export interface Scope {
  readonly sessionId: string;
  readonly chatId: ChatId;
  readonly generation: number;
  readonly signal: {
    readonly revoked: boolean;
    subscribe(callback: () => void): () => void;
  };
}

interface ContainerRequestDetails {
  readonly containerName: string;
  readonly reason: string;
}

interface ContainerRequest {
  readonly requestId: string;
  readonly serverId: string;
  readonly containerId: string;
  readonly containerName?: string;
  readonly reason?: string;
}

interface SessionSnapshot {
  sessionId: string;
  revision: number;
  targetImport?: {
    revision: number;
    status: TargetImport["status"];
    servers: ServerView[];
  };
  chats: {
    id: ChatId;
    title: string;
    model?: SelectedModel;
    serverIds: string[];
    containerRequests: ContainerRequest[];
  }[];
}

export interface ContainerRouteBinding {
  readonly fingerprint: string;
  readonly generation: number;
}

type Listener = () => void;
type Release = () => Promise<void>;

export interface Session {
  readonly terminal: ReturnType<typeof createTerminalJournal<Scope>>;
  openChat(title: string): ChatId;
  renameChat(id: ChatId, title: string, automatic?: boolean): void;
  updateModels(models: readonly ModelView[]): void;
  setModel(id: ChatId, modelId: string, effort: string): void;
  selectedModel(id: ChatId): SelectedModel | undefined;
  applyServers(this: void, settings: ServerSettings, authorized: () => boolean): Promise<void>;
  sudoEnabled(this: void, id: string, group: SudoGroup): boolean;
  sudoRevision(this: void, id: string, group: SudoGroup): number;
  verifySudoRoute(this: void, id: string, endpoint: SudoEndpoint): boolean;
  setServers(id: ChatId, ids: readonly string[], revision?: number): void;
  updateTargets(this: void, snapshot: TargetImport): void;
  selectedAliases(this: void, scope: Scope): readonly string[];
  contextScope(id: ChatId): Scope;
  actionScope(this: void, context: Scope, targets?: readonly string[]): Scope | undefined;
  authorizedTargets(scope: Scope): ReadonlySet<string>;
  scope(id: ChatId): Scope;
  current(this: void, scope: Scope): boolean;
  own(scope: Scope, release: Release): () => void;
  bindContainerRoute(
    scope: Scope,
    serverId: string,
    fingerprint: string,
  ): ContainerRouteBinding | undefined;
  containerDecisions(
    scope: Scope,
    serverId: string,
    route: string | ContainerRouteBinding,
  ): ReadonlyMap<string, boolean>;
  requestContainer(
    scope: Scope,
    serverId: string,
    containerId: string,
    details?: ContainerRequestDetails,
    binding?: ContainerRouteBinding,
    guard?: ActionGuard,
  ): Promise<boolean>;
  decideContainer(requestId: string, allow: boolean): void;
  cancelContainerRequests(): void;
  onCancelApproval(this: void, scope: Scope, cancel: Listener): () => void;
  cancelApprovals(id: ChatId): void;
  snapshot(): SessionSnapshot;
  onChange(this: void, callback: Listener): () => void;
  invalidate(): void;
  closeChat(id: ChatId): Promise<void>;
  close(): Promise<void>;
}

interface PendingRequest {
  readonly view: ContainerRequest;
  readonly scope: Scope;
  readonly grants: Grants;
  readonly binding: ContainerRouteBinding | undefined;
  readonly decision: PromiseWithResolvers<boolean>;
  readonly consumers: Set<() => boolean>;
  readonly expiresAt: number;
}

export function createContainerRequests(
  sessionId: string,
  currentGrants: (scope: Scope) => Grants | undefined,
  changed: () => void,
) {
  const pending = new Map<string, PendingRequest>();
  const routes = new WeakMap<Grants, Map<string, ContainerRouteBinding>>();
  const bindingFor = (grants: Grants, serverId: string) => routes.get(grants)?.get(serverId);
  let nextBindingGeneration = 0;

  function invalidateRoute(grants: Grants, serverId: string) {
    routes.get(grants)?.delete(serverId);
    grants.containerDecisions.delete(serverId);
    for (const [id, request] of pending) {
      if (request.grants !== grants || request.view.serverId !== serverId) continue;
      pending.delete(id);
      request.decision.resolve(false);
    }
  }

  function bindContainerRoute(scope: Scope, serverId: string, fingerprint: string) {
    const grants = currentGrants(scope);
    if (!fingerprint || !grants?.serverIds.has(serverId)) return undefined;
    const existing = bindingFor(grants, serverId);
    if (existing?.fingerprint === fingerprint) return existing;

    const binding = Object.freeze({ fingerprint, generation: ++nextBindingGeneration });
    invalidateRoute(grants, serverId);
    const bound = routes.get(grants) ?? new Map<string, ContainerRouteBinding>();
    bound.set(serverId, binding);
    routes.set(grants, bound);
    changed();
    if (currentGrants(scope) === grants && bindingFor(grants, serverId) === binding) return binding;
  }

  function containerDecisions(
    scope: Scope,
    serverId: string,
    route: string | ContainerRouteBinding,
  ) {
    const grants = currentGrants(scope);
    if (!grants) return new Map<string, boolean>();
    const binding = bindingFor(grants, serverId);
    const matches = typeof route === "string" ? binding?.fingerprint === route : binding === route;
    return new Map(matches ? grants.containerDecisions.get(serverId) : undefined);
  }
  let nextRequestId = 0;
  const requestLifetime = 120_000;

  function expire(request: PendingRequest) {
    if (!pending.delete(request.view.requestId)) return;
    request.decision.resolve(false);
    changed();
  }

  async function requestContainer(
    scope: Scope,
    serverId: string,
    containerId: string,
    details?: ContainerRequestDetails,
    binding?: ContainerRouteBinding,
    guard?: ActionGuard,
  ): Promise<boolean> {
    if (typeof containerId !== "string" || containerId.length > 256 || !containerId.trim()) {
      return false;
    }
    const grants = currentGrants(scope);
    const active = () => guard?.current() ?? true;
    if (!grants?.serverIds.has(serverId) || bindingFor(grants, serverId) !== binding || !active()) {
      return false;
    }

    const granted = () =>
      active() &&
      currentGrants(scope) === grants &&
      grants.serverIds.has(serverId) &&
      bindingFor(grants, serverId) === binding &&
      grants.containerDecisions.get(serverId)?.get(containerId) === true;
    const saved = grants.containerDecisions.get(serverId)?.get(containerId);
    if (saved !== undefined) return Promise.resolve(saved).then((allowed) => allowed && granted());
    const existing = Array.from(pending.values()).find(
      ({ grants: owner, view }) =>
        owner === grants && view.serverId === serverId && view.containerId === containerId,
    );
    if (!existing && pending.size >= 64) return false;
    const request = existing ?? {
      view: {
        requestId: `${sessionId}:container:${++nextRequestId}`,
        serverId,
        containerId,
        ...details,
      },
      scope,
      grants,
      binding,
      decision: Promise.withResolvers<boolean>(),
      consumers: new Set<() => boolean>(),
      expiresAt: Date.now() + requestLifetime,
    };
    const { requestId } = request.view;
    const cancelled = Promise.withResolvers<boolean>();
    function remove() {
      request.consumers.delete(active);
      if (request.consumers.size === 0 && pending.get(requestId) === request) {
        expire(request);
      }
    }

    request.consumers.add(active);
    if (!existing) {
      pending.set(requestId, request);
      const timer = setTimeout(() => expire(request), requestLifetime);
      void request.decision.promise.then(() => clearTimeout(timer));
    }
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = guard?.subscribe(() => {
        if (active()) return;
        remove();
        cancelled.resolve(false);
      });
      if (!active()) return false;
      if (!existing) changed();
      return (await Promise.race([request.decision.promise, cancelled.promise])) && granted();
    } finally {
      unsubscribe?.();
      remove();
    }
  }

  function decideContainer(requestId: string, allow: boolean): void {
    const request = pending.get(requestId);
    if (!request) throw new Error("Container request is no longer active");
    pending.delete(requestId);

    const { grants, scope, view, binding, decision, consumers } = request;
    const { serverId, containerId } = view;
    const current =
      Date.now() < request.expiresAt &&
      [...consumers].some((active) => active()) &&
      currentGrants(scope) === grants &&
      grants.serverIds.has(serverId) &&
      bindingFor(grants, serverId) === binding;
    if (current) {
      let decisions = grants.containerDecisions.get(serverId);
      if (!decisions) {
        decisions = new Map();
        grants.containerDecisions.set(serverId, decisions);
      }
      decisions.set(containerId, allow);
    }
    decision.resolve(current && allow);
    changed();
    if (!current) throw new Error("Container request is no longer active");
  }

  // Call before publishing a scope revocation, after updating the server selection.
  function revoke(grants: Grants): void {
    const bound = routes.get(grants);
    for (const serverId of bound?.keys() ?? []) {
      if (!grants.serverIds.has(serverId)) bound?.delete(serverId);
    }
    for (const serverId of grants.containerDecisions.keys()) {
      if (!grants.serverIds.has(serverId)) grants.containerDecisions.delete(serverId);
    }
    for (const [requestId, request] of pending) {
      if (request.grants === grants && request.scope.signal.revoked) {
        pending.delete(requestId);
        request.decision.resolve(false);
      }
    }
  }

  function snapshot(grants: Grants): ContainerRequest[] {
    return Array.from(pending.values())
      .filter((request) => request.grants === grants)
      .map(({ view }) => ({ ...view }));
  }

  return {
    requestContainer,
    decideContainer,
    cancelContainerRequests(this: void, chatId?: ChatId) {
      if (!pending.size) return;
      for (const [id, request] of pending) {
        if (chatId !== undefined && request.scope.chatId !== chatId) continue;
        pending.delete(id);
        request.decision.resolve(false);
      }
      changed();
    },
    bindContainerRoute,
    invalidateRoute,
    containerDecisions,
    revoke,
    snapshot,
  };
}

interface Chat {
  title: string;
  named: boolean;
  model?: SelectedModel;
  readonly grants: Grants;
  readonly approvals: Set<Listener>;
  readonly cleanup: Set<Promise<void>>;
  readonly failures: unknown[];
  scope: ScopeState;
  context: ScopeState;
  readonly operations: Map<string, ScopeState>;
  selectionRevision: number;
  finished: boolean;
}

interface ScopeState {
  readonly scope: Scope;
  readonly listeners: Set<Listener>;
  readonly resources: Set<Release>;
  readonly registered: WeakSet<Release>;
  revoked: boolean;
  readonly targets?: ReadonlySet<string>;
}

function subscribe(listeners: Set<Listener>, callback: Listener): () => void {
  const listener = () => callback();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notify(listeners: Set<Listener>): void {
  for (const listener of [...listeners]) {
    if (!listeners.has(listener)) continue;
    try {
      listener();
    } catch {
      // An observer cannot interrupt a committed transition or other observers.
    }
  }
}

let nextSessionId = 0;

export function createSession(
  targets: readonly Target[] | TargetImport,
  sessionId = `local:${++nextSessionId}`,
  preference?: string | { model?: string; model_reasoning_effort?: string },
  sudo?: SudoSettings,
): Session {
  let imported = "status" in targets ? targets : undefined;
  let registry = new Map(
    ("status" in targets ? targets.targets : targets).map((target) => [target.id, target]),
  );
  let registryRevision = 0;
  let sudoGrants = new Map(sudo?.grants.map((grant) => [grant.id, grant]));
  const sudoRevisions = new Map<string, number>();
  let sudoRevision = 0;
  let checkingRoutes = false;
  let sudoDirty = false;
  const chats = new Map<ChatId, Chat>();
  const preferredModel = typeof preference === "string" ? preference : preference?.model;
  const preferredEffort =
    typeof preference === "string" ? undefined : preference?.model_reasoning_effort;
  let models: Map<string, ModelView> | undefined;
  const scopes = new WeakMap<Scope, { chat: Chat; state: ScopeState }>();
  const listeners = new Set<Listener>();
  const closingChats = new Map<ChatId, Promise<void>>();
  const lateCleanup = new Set<Promise<void>>();
  let lateFailures: unknown[] | undefined = [];
  let closingSession: Promise<void> | undefined;
  let nextChatId = 0;
  let revision = 0;

  let cancelling = false;
  function changed(): void {
    if (cancelling) return;
    revision++;
    notify(listeners);
  }

  function currentGrants(scope: Scope): Grants | undefined {
    const owner = scopes.get(scope);
    if (
      owner &&
      (owner.chat.scope === owner.state || owner.state.targets) &&
      !owner.state.revoked &&
      (!imported || imported.status === "ready")
    ) {
      return owner.chat.grants;
    }
  }

  const requests = createContainerRequests(sessionId, currentGrants, changed);
  const terminal = createTerminalJournal<Scope>(
    sessionId,
    (id) => chats.get(id)?.title,
    (scope, serverId) => {
      const grants = currentGrants(scope);
      return (
        grants?.serverIds.has(serverId) === true &&
        (scopes.get(scope)?.state.targets?.has(serverId) ?? true)
      );
    },
  );

  function newScope(
    chatId: ChatId,
    generation: number,
    previous?: ScopeState,
    targets?: ReadonlySet<string>,
  ): ScopeState {
    const state: ScopeState = {
      scope: Object.freeze({
        sessionId,
        chatId,
        generation,
        signal: Object.freeze({
          get revoked() {
            return state.revoked;
          },
          subscribe(callback: Listener) {
            if (!state.revoked) return subscribe(state.listeners, callback);
            callback();
            return () => {};
          },
        }),
      }),
      revoked: false,
      listeners: new Set(),
      resources: previous?.resources ?? new Set(),
      registered: previous?.registered ?? new WeakSet(),
      ...(targets && { targets }),
    };
    return state;
  }

  function releaseResource(chat: Chat, release: Release): void {
    const pending = chat.finished ? lateCleanup : chat.cleanup;
    // Defer the callback until the transition and cleanup registration are complete.
    const cleanup = Promise.resolve()
      .then(release)
      .then(
        () => {
          pending.delete(cleanup);
        },
        (error: unknown) => {
          pending.delete(cleanup);
          if (chat.finished) lateFailures?.push(error);
          else chat.failures.push(error);
        },
      );
    pending.add(cleanup);
  }

  function retire(chat: Chat, state: ScopeState) {
    state.revoked = true;
    for (const release of state.resources) releaseResource(chat, release);
    state.resources.clear();
    return state;
  }

  function retireOperations(chat: Chat, keep: ReadonlySet<string>) {
    const revoked: ScopeState[] = [];
    for (const [key, state] of chat.operations) {
      if ([...state.targets!].every((id) => keep.has(id))) continue;
      chat.operations.delete(key);
      revoked.push(retire(chat, state));
    }
    return revoked;
  }

  function registerScope(chat: Chat, state: ScopeState) {
    scopes.set(state.scope, { chat, state });
    return state;
  }

  function replaceActionScope(id: ChatId, chat: Chat) {
    const old = chat.scope;
    old.revoked = true;
    requests.revoke(chat.grants);
    chat.scope = registerScope(chat, newScope(id, old.scope.generation + 1, old));
    return old;
  }

  function replaceSelection(id: ChatId, chat: Chat, serverIds: ReadonlySet<string>) {
    chat.grants.serverIds = serverIds;
    const old = retire(chat, chat.scope);
    const revoked = [old, ...retireOperations(chat, serverIds)];
    requests.revoke(chat.grants);
    chat.scope = registerScope(chat, newScope(id, old.scope.generation + 1));
    return revoked;
  }

  function actionScope(context: Scope, aliases?: readonly string[]): Scope | undefined {
    const owner = scopes.get(context);
    if (!owner || owner.state.revoked || owner.chat.context !== owner.state) return;
    const { chat } = owner;
    const grants = currentGrants(chat.scope.scope);
    if (!grants) return;
    if (!aliases?.length) return chat.scope.scope;
    const targets = new Set<string>();
    for (const alias of aliases) {
      const normalized = alias.toLowerCase();
      const target =
        registry.get(normalized) ??
        [...registry.values()].find((target) => target.alias.toLowerCase() === normalized);
      if (!target || !grants.serverIds.has(target.id)) return;
      targets.add(target.id);
    }
    const key = JSON.stringify([...targets].sort());
    let state = chat.operations.get(key);
    if (!state) {
      state = registerScope(
        chat,
        newScope(context.chatId, chat.scope.scope.generation, undefined, targets),
      );
      chat.operations.set(key, state);
    }
    return state.scope;
  }

  function notifyRevoked(state: ScopeState): void {
    notify(state.listeners);
    state.listeners.clear();
  }

  function beginClose(id: ChatId, chat: Chat) {
    chats.delete(id);
    const states = [
      retire(chat, chat.context),
      retire(chat, chat.scope),
      ...retireOperations(chat, new Set()),
    ];
    chat.grants.serverIds = new Set();
    requests.revoke(chat.grants);
    const closing = Promise.resolve().then(async () => {
      while (chat.cleanup.size) await Promise.all(chat.cleanup);
      chat.finished = true;
      closingChats.delete(id);
      const failures = chat.failures.splice(0);
      if (failures.length) throw new AggregateError(failures, "Chat cleanup failed");
    });
    closingChats.set(id, closing);
    terminal.closeChat(id);
    return { states, closing };
  }

  function requireModel(id: string) {
    const model = models?.get(id);
    if (!model) throw new Error("Unknown model");
    return model;
  }

  function validateSelection(id: ChatId, ids: readonly string[], seen?: number) {
    const chat = chats.get(id);
    if (!chat) throw new Error("Unknown chat");
    if (
      imported &&
      (seen === undefined ||
        !Number.isSafeInteger(seen) ||
        seen < Math.max(registryRevision, chat.selectionRevision) ||
        seen > revision)
    ) {
      throw new Error("Server selection is stale");
    }
    const previous = chat.grants.serverIds;
    const serverIds = new Set(ids);
    if (
      [...serverIds].some(
        (id) => !registry.has(id) || (imported && imported.status !== "ready" && !previous.has(id)),
      )
    ) {
      throw new Error("Unknown or unavailable target");
    }
    return { chat, serverIds };
  }

  function applySelection(id: ChatId, chat: Chat, serverIds: ReadonlySet<string>) {
    const previous = chat.grants.serverIds;
    if (serverIds.size === previous.size && [...serverIds].every((id) => previous.has(id)))
      return [];
    chat.selectionRevision = revision + 1;
    const revoked = replaceSelection(id, chat, serverIds);
    terminal.retireInvalid(id);
    return revoked;
  }

  function commitSudo(next: Map<string, SudoGrant>, revoke = false) {
    try {
      sudo?.save([...next.values()]);
      sudoDirty = false;
    } catch (error) {
      if (!revoke) throw error;
      // An invalidated route stays revoked in this session even if storage fails.
      sudoDirty = true;
      sudo?.report(error);
    }
    for (const id of new Set([...sudoGrants.keys(), ...next.keys()])) {
      for (const group of sudoGroups) {
        if ((sudoGrants.get(id)?.[group] ?? false) === (next.get(id)?.[group] ?? false)) continue;
        sudoRevisions.set(`${id}:${group}`, revision + 1);
        sudoRevision = revision + 1;
        if (group === "docker") {
          for (const chat of chats.values()) requests.invalidateRoute(chat.grants, id);
        }
      }
    }
    sudoGrants = next;
  }

  function verifySudoRoute(id: string, endpoint: SudoEndpoint) {
    const grant = sudoGrants.get(id);
    if (!grant || sameEndpoint(grant, endpoint)) return true;
    const next = new Map(sudoGrants);
    next.delete(id);
    commitSudo(next, true);
    changed();
    return false;
  }

  async function checkSudoRoutes() {
    if (!sudo || checkingRoutes) return;
    checkingRoutes = true;
    try {
      let snapshot: TargetImport | undefined;
      do {
        snapshot = imported;
        if (snapshot?.status !== "ready" || closingSession) return;
        for (const id of sudoGrants.keys()) {
          if (imported !== snapshot || closingSession) break;
          const target = registry.get(id);
          if (!target) continue;
          const route = await sudo.resolve(target, snapshot).catch(() => undefined);
          if (route && imported === snapshot && !closingSession) verifySudoRoute(id, route);
        }
      } while (snapshot !== imported);
    } finally {
      checkingRoutes = false;
    }
  }

  return {
    terminal,
    updateModels(catalog) {
      models = new Map(catalog.map((model) => [model.id, { ...model, levels: [...model.levels] }]));
    },
    setModel(id, modelId, effort) {
      const chat = chats.get(id);
      if (!chat) throw new Error("Unknown chat");
      const model = requireModel(modelId);
      if (!model.levels.includes(effort)) throw new Error("Unsupported effort");
      if (chat.model?.id !== modelId || chat.model.effort !== effort) {
        chat.model = { ...model, effort };
        changed();
      }
    },
    selectedModel(id) {
      return chats.get(id)?.model;
    },
    openChat(title) {
      if (closingSession) throw new Error("Session is closed");
      const initial = models?.get(preferredModel ?? "") ?? models?.values().next().value;
      if (models && !initial) throw new Error("Empty model catalog");
      const model = initial && {
        ...initial,
        effort:
          preferredEffort && initial.levels.includes(preferredEffort)
            ? preferredEffort
            : initial.levels.includes("medium")
              ? "medium"
              : initial.recommended,
      };
      const id = `${sessionId}:chat:${++nextChatId}`;
      const state = newScope(id, 0);
      const chat: Chat = {
        title,
        named: title !== "Новый чат",
        ...(model && { model }),
        grants: { serverIds: new Set(), containerDecisions: new Map() },
        scope: newScope(id, 0),
        context: state,
        operations: new Map(),
        selectionRevision: revision + 1,
        approvals: new Set(),
        cleanup: new Set(),
        failures: [],
        finished: false,
      };
      registerScope(chat, state);
      registerScope(chat, chat.scope);
      chats.set(id, chat);
      changed();
      return id;
    },
    renameChat(id, title, automatic = false) {
      const chat = chats.get(id);
      if (!chat) throw new Error("Chat unavailable");
      if (automatic && chat.named) return;
      chat.title = automatic
        ? Array.from(title.trim().replace(/\s+/gu, " ")).slice(0, 50).join("")
        : title.trim();
      chat.named = true;
      changed();
    },
    sudoEnabled: (id, group) => sudoGrants.get(id)?.[group] ?? false,
    sudoRevision(id, group) {
      return sudoRevisions.get(`${id}:${group}`) ?? 0;
    },
    verifySudoRoute,
    async applyServers(settings, authorized) {
      const { chatId, serverIds: ids, revision: seen, importRevision } = settings;
      const snapshot = imported;
      function validate() {
        if (
          !authorized() ||
          !snapshot ||
          imported !== snapshot ||
          importRevision !== snapshot.revision ||
          seen < sudoRevision
        )
          throw new Error("Server settings are stale");
        return validateSelection(chatId, ids, seen);
      }

      validate();
      const next = new Map(sudoGrants);
      let edited = false;
      for (const { id, system, docker } of settings.sudo) {
        const target = registry.get(id);
        const grant = sudoGrants.get(id);
        if (!target && !(snapshot?.status === "unavailable" && grant))
          throw new Error("Unknown target");
        if (system === (grant?.system ?? false) && docker === (grant?.docker ?? false)) continue;
        if (!sudo) throw new Error("Server settings are unavailable");
        edited = true;
        if (!system && !docker) {
          next.delete(id);
          continue;
        }
        let route = grant;
        if ((system && !grant?.system) || (docker && !grant?.docker)) {
          if (snapshot?.status !== "ready" || !target) throw new Error("SSH import is unavailable");
          const endpoint = await sudo.resolve(target, snapshot);
          validate();
          if (!verifySudoRoute(id, endpoint)) throw new Error("SSH endpoint changed");
          route = { id, ...endpoint, system, docker };
        }
        if (!route) throw new Error("Missing SSH endpoint");
        next.set(id, { ...route, system, docker });
      }

      const { chat, serverIds } = validate();
      if (edited) commitSudo(next);
      else if (sudoDirty) commitSudo(next, true);
      const revoked = applySelection(chatId, chat, serverIds);
      if (edited || revoked.length) changed();
      for (const state of revoked) notifyRevoked(state);
    },
    setServers(id, ids, seen) {
      const { chat, serverIds } = validateSelection(id, ids, seen);
      const revoked = applySelection(id, chat, serverIds);
      if (revoked.length) changed();
      for (const state of revoked) notifyRevoked(state);
    },
    updateTargets(snapshot) {
      if (closingSession || !imported || snapshot.revision <= imported.revision) return;
      const availabilityChanged = (imported.status === "ready") !== (snapshot.status === "ready");
      imported = snapshot;
      if (snapshot.status === "ready") {
        registry = new Map(snapshot.targets.map((target) => [target.id, target]));
        const next = new Map([...sudoGrants].filter(([id]) => registry.has(id)));
        if (next.size !== sudoGrants.size || sudoDirty) commitSudo(next, true);
      }
      registryRevision = revision + 1;
      const revoked: ScopeState[] = [];
      for (const [id, chat] of chats) {
        const previous = chat.grants.serverIds;
        const selected = new Set([...previous].filter((serverId) => registry.has(serverId)));
        if (selected.size !== previous.size) {
          revoked.push(...replaceSelection(id, chat, selected));
        } else if (availabilityChanged) {
          revoked.push(replaceActionScope(id, chat), ...retireOperations(chat, new Set()));
        }
        if (selected.size !== previous.size || availabilityChanged) terminal.retireInvalid(id);
      }
      changed();
      for (const state of revoked) notifyRevoked(state);
      void checkSudoRoutes().catch((error: unknown) => sudo?.report(error));
    },
    selectedAliases(scope) {
      const action = actionScope(scope) ?? scope;
      const selected = currentGrants(action)?.serverIds;
      return [...registry.values()].filter(({ id }) => selected?.has(id)).map(({ alias }) => alias);
    },
    actionScope,
    authorizedTargets(scope) {
      const grants = currentGrants(scope);
      return new Set(grants && (scopes.get(scope)?.state.targets ?? grants.serverIds));
    },
    contextScope(id) {
      const chat = chats.get(id);
      if (!chat) throw new Error("Unknown chat");
      return chat.context.scope;
    },
    scope(id) {
      const chat = chats.get(id);
      if (!chat) throw new Error("Unknown chat");
      return chat.scope.scope;
    },
    current(scope) {
      return currentGrants(scope) !== undefined;
    },
    own(scope, release) {
      const owner = scopes.get(scope);
      if (!owner || owner.state.registered.has(release)) return () => {};
      owner.state.registered.add(release);
      if (owner.state.revoked) releaseResource(owner.chat, release);
      else owner.state.resources.add(release);
      return () => {
        owner.state.resources.delete(release);
      };
    },
    bindContainerRoute: requests.bindContainerRoute,
    containerDecisions: requests.containerDecisions,
    requestContainer: requests.requestContainer,
    decideContainer: requests.decideContainer,
    cancelContainerRequests: requests.cancelContainerRequests,
    onCancelApproval(scope, cancel) {
      const owner = scopes.get(scope);
      if (!owner || scope.signal.revoked) throw new Error("Approval unavailable");
      return subscribe(owner.chat.approvals, cancel);
    },
    cancelApprovals(id) {
      const chat = chats.get(id);
      if (!chat) return;
      // Publish only after every waiter has lost authority.
      cancelling = true;
      try {
        notify(chat.approvals);
        requests.cancelContainerRequests(id);
      } finally {
        cancelling = false;
        changed();
      }
    },
    snapshot() {
      const targets = [...registry.values()];
      if (imported?.status === "unavailable") {
        for (const id of sudoGrants.keys()) {
          if (!registry.has(id)) targets.push({ id, alias: id });
        }
      }
      return {
        sessionId,
        revision,
        ...(imported && {
          targetImport: {
            revision: imported.revision,
            status: imported.status,
            servers: targets.map(({ id, alias }) => ({
              id,
              label: alias,
              system: sudoGrants.get(id)?.system ?? false,
              docker: sudoGrants.get(id)?.docker ?? false,
            })),
          },
        }),
        chats: Array.from(chats, ([id, chat]) => ({
          id,
          title: chat.title,
          ...(chat.model && { model: chat.model }),
          serverIds: [...chat.grants.serverIds],
          containerRequests: requests.snapshot(chat.grants),
        })),
      };
    },
    onChange(callback) {
      if (closingSession) return () => {};
      return subscribe(listeners, callback);
    },
    invalidate: changed,
    closeChat(id) {
      const chat = chats.get(id);
      if (!chat) return closingChats.get(id) ?? Promise.resolve();
      const { states, closing } = beginClose(id, chat);
      changed();
      for (const state of states) notifyRevoked(state);
      return closing;
    },
    close() {
      if (closingSession) return closingSession;
      const closed = Promise.withResolvers<void>();
      closingSession = closed.promise;
      const revoked = Array.from(chats, ([id, chat]) => beginClose(id, chat).states).flat();
      closed.resolve(
        Promise.allSettled(closingChats.values()).then(async (results) => {
          while (lateCleanup.size) await Promise.all(lateCleanup);
          const failures = results
            .flatMap((result) =>
              result.status === "rejected" && result.reason instanceof AggregateError
                ? (result.reason.errors as unknown[])
                : result.status === "rejected"
                  ? [result.reason as unknown]
                  : [],
            )
            .concat(lateFailures ?? []);
          lateFailures = undefined;
          if (failures.length) throw new AggregateError(failures, "Session cleanup failed");
        }),
      );
      if (revoked.length) changed();
      listeners.clear();
      for (const state of revoked) notifyRevoked(state);
      return closingSession;
    },
  };
}
