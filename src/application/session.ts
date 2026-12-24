import type { Grants } from "../domain/access";
import type { ActionGuard } from "./approval";

export type ChatId = string;

declare function setTimeout(callback: () => void, delay: number): unknown;
declare function clearTimeout(timer: unknown): void;

export interface Target {
  readonly id: string;
  readonly alias: string;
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
  chats: {
    id: ChatId;
    title: string;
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
  openChat(title: string): ChatId;
  setServers(id: ChatId, ids: readonly string[]): void;
  scope(id: ChatId): Scope;
  current(scope: Scope): boolean;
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
  snapshot(): SessionSnapshot;
  onChange(callback: Listener): () => void;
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

  function bindContainerRoute(scope: Scope, serverId: string, fingerprint: string) {
    const grants = currentGrants(scope);
    if (!fingerprint || !grants?.serverIds.has(serverId)) return undefined;
    const existing = bindingFor(grants, serverId);
    if (existing?.fingerprint === fingerprint) return existing;

    const binding = Object.freeze({ fingerprint, generation: ++nextBindingGeneration });
    const bound = routes.get(grants) ?? new Map<string, ContainerRouteBinding>();
    bound.set(serverId, binding);
    routes.set(grants, bound);
    grants.containerDecisions.delete(serverId);
    for (const [id, request] of pending) {
      if (request.grants !== grants || request.view.serverId !== serverId) continue;
      pending.delete(id);
      request.decision.resolve(false);
    }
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
      if (request.grants === grants) {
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
    cancelContainerRequests(this: void) {
      if (!pending.size) return;
      const requests = [...pending.values()];
      pending.clear();
      for (const request of requests) request.decision.resolve(false);
      changed();
    },
    bindContainerRoute,
    containerDecisions,
    revoke,
    snapshot,
  };
}

interface Chat {
  readonly title: string;
  readonly grants: Grants;
  readonly cleanup: Set<Promise<void>>;
  readonly failures: unknown[];
  scope: ScopeState;
  finished: boolean;
}

interface ScopeState {
  readonly scope: Scope;
  readonly listeners: Set<Listener>;
  readonly resources: Set<Release>;
  readonly registered: WeakSet<Release>;
  revoked: boolean;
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
  targets: readonly Target[],
  sessionId = `local:${++nextSessionId}`,
): Session {
  const targetIds = new Set(targets.map(({ id }) => id));
  const chats = new Map<ChatId, Chat>();
  const scopes = new WeakMap<Scope, { chat: Chat; state: ScopeState }>();
  const listeners = new Set<Listener>();
  const closingChats = new Map<ChatId, Promise<void>>();
  const lateCleanup = new Set<Promise<void>>();
  let lateFailures: unknown[] | undefined = [];
  let closingSession: Promise<void> | undefined;
  let nextChatId = 0;
  let revision = 0;

  function changed(): void {
    revision++;
    notify(listeners);
  }

  function currentGrants(scope: Scope): Grants | undefined {
    const owner = scopes.get(scope);
    if (owner && !owner.state.revoked) return owner.chat.grants;
  }

  const requests = createContainerRequests(sessionId, currentGrants, changed);

  function newScope(chatId: ChatId, generation: number): ScopeState {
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
      resources: new Set(),
      registered: new WeakSet(),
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

  function revoke(chat: Chat, serverIds: ReadonlySet<string>): ScopeState {
    const state = chat.scope;
    state.revoked = true;
    chat.grants.serverIds = serverIds;
    requests.revoke(chat.grants);
    for (const release of state.resources) releaseResource(chat, release);
    state.resources.clear();
    return state;
  }

  function notifyRevoked(state: ScopeState): void {
    notify(state.listeners);
    state.listeners.clear();
  }

  function beginClose(id: ChatId, chat: Chat) {
    chats.delete(id);
    const state = revoke(chat, new Set());
    const closing = Promise.resolve().then(async () => {
      while (chat.cleanup.size) await Promise.all(chat.cleanup);
      chat.finished = true;
      closingChats.delete(id);
      const failures = chat.failures.splice(0);
      if (failures.length) throw new AggregateError(failures, "Chat cleanup failed");
    });
    closingChats.set(id, closing);
    return { state, closing };
  }

  return {
    openChat(title) {
      if (closingSession) throw new Error("Session is closed");
      const id = `${sessionId}:chat:${++nextChatId}`;
      const state = newScope(id, 0);
      const chat: Chat = {
        title,
        grants: { serverIds: new Set(), containerDecisions: new Map() },
        scope: state,
        cleanup: new Set(),
        failures: [],
        finished: false,
      };
      scopes.set(state.scope, { chat, state });
      chats.set(id, chat);
      changed();
      return id;
    },
    setServers(id, ids) {
      const chat = chats.get(id);
      if (!chat) throw new Error("Unknown chat");
      const serverIds = new Set(ids);
      if ([...serverIds].some((serverId) => !targetIds.has(serverId))) {
        throw new Error("Unknown target");
      }
      const previous = chat.grants.serverIds;
      if (serverIds.size === previous.size && [...serverIds].every((id) => previous.has(id))) {
        return;
      }

      const revoked = revoke(chat, serverIds);
      const state = newScope(id, revoked.scope.generation + 1);
      chat.scope = state;
      scopes.set(state.scope, { chat, state });
      changed();
      notifyRevoked(revoked);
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
    snapshot() {
      return {
        sessionId,
        revision,
        chats: Array.from(chats, ([id, chat]) => ({
          id,
          title: chat.title,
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
      const { state, closing } = beginClose(id, chat);
      changed();
      notifyRevoked(state);
      return closing;
    },
    close() {
      if (closingSession) return closingSession;
      const closed = Promise.withResolvers<void>();
      closingSession = closed.promise;
      const revoked = Array.from(chats, ([id, chat]) => beginClose(id, chat).state);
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
