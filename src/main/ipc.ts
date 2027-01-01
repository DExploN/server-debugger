import { isQueueCommand, isQueueReply } from "../contracts/queue";
import { isFieldsReply, isPromptDecision } from "../contracts/approval";
import type { createWorkbenchApproval } from "./approval";
import { randomUUID } from "node:crypto";
import { dialog, ipcMain } from "electron";
import type {
  BrowserWindow,
  Event,
  IpcMainInvokeEvent,
  WebContents,
  WebContentsDidStartNavigationEventParams,
  WebFrameMain,
} from "electron";
import { CodexError } from "../host/codex/isolation";
import {
  isDiagnosticRefusal,
  isAgentInput,
  isAgentSessionView,
  isChatList,
} from "../contracts/agent";
import type { createAgentSessions } from "../application/agent/session";
import type { Session } from "../application/session";
import {
  hasFields,
  isChatTitle,
  isModelCatalog,
  isServerSelection,
  isServerSettings,
  isSessionIdentifier,
  isSessionRevision,
  isSessionView,
  sessionChannels,
  sessionVersion,
} from "../contracts/session";
import type { CloseRequest, ModelView, SessionView } from "../contracts/session";
import { isTerminalAddress, isTerminalChat, isTerminalRead } from "../contracts/terminal";
import { createTerminalExport } from "./terminal-export";

type Agent = ReturnType<typeof createAgentSessions>;

interface Services {
  webContents: WebContents;
  closing?: {
    current(): CloseRequest | undefined;
    decide(id: string, confirm: boolean): boolean;
    bind(active: boolean): void;
  };
  readSession(this: void): SessionView | Promise<SessionView>;
  onSessionChange(this: void, callback: () => void): () => void;
  listModels?(this: void, signal: AbortSignal): Promise<readonly ModelView[]>;
  agent?: Pick<Agent, "checkChat" | "sendMessage" | "interrupt" | "resume" | "listChats"> &
    Partial<Pick<Agent, "queueCommand" | "revokeDocument">>;
  approval?: ReturnType<typeof createWorkbenchApproval>;
  terminal?: Pick<Session["terminal"], "servers" | "read" | "subscribe">;
  exportTerminal?: ReturnType<typeof createTerminalExport>;
  actions: Pick<
    Session,
    | "openChat"
    | "renameChat"
    | "updateModels"
    | "setModel"
    | "setServers"
    | "decideContainer"
    | "closeChat"
  > &
    Partial<Pick<Session, "cancelContainerRequests" | "applyServers">>;
}

interface Binding {
  frame: WebFrameMain;
  attemptId: string;
  pageToken: string;
  confirmed: boolean;
}

interface Subscription {
  release?: () => void;
}

interface TerminalSubscription {
  id: string;
  chatId: string;
  sessionId: string;
  pending: boolean;
  release?: () => void;
}

const ideUrl = "app://ide/index.html";
const denied = { ok: false, code: "DENIED" } as const;
const accepted = { ok: true } as const;

function isIdeUrl(url: string) {
  return url === ideUrl || url.startsWith(ideUrl + "#");
}

export function registerIpc({
  webContents,
  closing,
  readSession,
  onSessionChange,
  listModels,
  actions,
  agent,
  approval,
  terminal,
  exportTerminal,
}: Services): () => void {
  let disposed = false;
  let navigation: { frame: WebFrameMain; url?: string } | null | undefined;
  let routeRevoked = false;
  let binding: Binding | undefined;
  let subscription: Subscription | undefined;
  let terminalSubscription: TerminalSubscription | undefined;
  let openingChat: AbortController | undefined;
  let applyingServers = false;
  let catalogRequest: { id: string; controller: AbortController } | undefined;
  let exportRequest: AbortController | undefined;

  function isCurrentFrame(frame: WebFrameMain | null | undefined): frame is WebFrameMain {
    return (
      !disposed &&
      !webContents.isDestroyed() &&
      !!frame &&
      !frame.isDestroyed() &&
      !frame.detached &&
      frame === webContents.mainFrame &&
      frame.parent === null
    );
  }

  function trustedFrame(frame: WebFrameMain | null | undefined): frame is WebFrameMain {
    return isCurrentFrame(frame) && isIdeUrl(frame.url) && webContents.getURL() === frame.url;
  }

  function unsubscribe() {
    const previous = subscription;
    subscription = undefined;
    previous?.release?.();
  }

  function unsubscribeTerminal() {
    const previous = terminalSubscription;
    terminalSubscription = undefined;
    previous?.release?.();
  }

  function terminalReadAcknowledged(sessionId: string, chatId: string) {
    const watch = terminalSubscription;
    if (watch?.sessionId === sessionId && watch.chatId === chatId) watch.pending = false;
  }

  function revoke() {
    const previous = binding;
    binding = undefined;
    catalogRequest?.controller.abort();
    openingChat?.abort();
    exportRequest?.abort();
    if (previous?.confirmed) {
      closing?.bind(false);
      approval?.bind(false);
      actions.cancelContainerRequests?.();
      agent?.revokeDocument?.(previous);
    }
    unsubscribe();
    unsubscribeTerminal();
  }

  function onNavigationStart(details: Event<WebContentsDidStartNavigationEventParams>) {
    if (!details.isMainFrame) return;
    if (details.isSameDocument) {
      if (!isIdeUrl(details.url)) {
        routeRevoked = true;
        revoke();
      }
      return;
    }

    const frame = webContents.mainFrame;
    // Overlapping starts cannot be matched to an abort by URL and frame alone.
    if (navigation === undefined) {
      navigation =
        trustedFrame(frame) || (routeRevoked && isCurrentFrame(frame))
          ? { frame, url: details.url }
          : null;
    } else if (navigation) {
      navigation = { frame: navigation.frame };
    }
    revoke();
  }

  function onNavigationCommit(
    _event: Event,
    url: string,
    _status: number,
    _statusText: string,
    isMainFrame: boolean,
  ) {
    if (!isMainFrame) return;
    navigation = isIdeUrl(url) ? undefined : null;
    routeRevoked = false;
    revoke();
  }

  function requestRebind(frame: WebFrameMain) {
    routeRevoked = false;
    frame.send(sessionChannels.rebind, { version: sessionVersion });
  }

  function rebindRemainingDocument() {
    if (!navigation || !isCurrentFrame(navigation.frame)) return;
    const { frame } = navigation;
    navigation = undefined;
    if (trustedFrame(frame)) requestRebind(frame);
  }

  function onInPageNavigation(_event: Event, url: string, isMainFrame: boolean) {
    if (!isMainFrame) return;
    if (!isIdeUrl(url)) {
      routeRevoked = true;
      revoke();
      return;
    }
    const frame = webContents.mainFrame;
    if (navigation === undefined && routeRevoked && trustedFrame(frame) && frame.url === url) {
      requestRebind(frame);
    }
  }

  function onProvisionalFailure(
    _event: Event,
    errorCode: number,
    _description: string,
    url: string,
    isMainFrame: boolean,
    processId: number,
    routingId: number,
  ) {
    if (
      isMainFrame &&
      errorCode === -3 &&
      navigation?.url === url &&
      trustedFrame(navigation.frame) &&
      navigation.frame.processId === processId &&
      navigation.frame.routingId === routingId
    ) {
      rebindRemainingDocument();
    }
  }

  function onStopLoading() {
    // Electron can stop a navigation before commit without emitting a provisional failure.
    if (navigation && !webContents.isLoadingMainFrame()) rebindRemainingDocument();
  }

  function onNavigationPolicy(event: Event<{ isMainFrame: boolean }>) {
    const pending = navigation;
    if (!event.isMainFrame || pending?.url === undefined) return;
    queueMicrotask(() => {
      if (navigation === pending && event.defaultPrevented) rebindRemainingDocument();
    });
  }

  function onRendererGone() {
    navigation = null;
    routeRevoked = false;
    revoke();
  }

  function authorize(grant: Binding, frame: WebFrameMain) {
    return (
      navigation === undefined && binding === grant && grant.frame === frame && trustedFrame(frame)
    );
  }

  function serviceAction<S, K extends string, T>(
    service: S | undefined,
    run: (service: S, value: Record<K, unknown>, current: () => boolean, grant: Binding) => T,
    ...fields: K[]
  ) {
    return withBinding(
      async (frame, grant, value) => {
        if (!service) return denied;
        const current = () => authorize(grant, frame);
        try {
          const pending = run(service, value, current, grant);
          const result = pending instanceof Promise ? await pending : pending;
          return current() ? result : denied;
        } catch (error) {
          if (current() && error instanceof CodexError && isDiagnosticRefusal(error.refusal))
            return { ok: false, refusal: error.refusal };
          return denied;
        }
      },
      ...fields,
    );
  }

  const handlers = {
    [sessionChannels.bind](frame: WebFrameMain, value: unknown) {
      if (
        !hasFields(value, "version", "attemptId") ||
        value.version !== sessionVersion ||
        !isSessionIdentifier(value.attemptId)
      ) {
        return denied;
      }
      revoke();
      if (navigation !== undefined || !trustedFrame(frame)) return denied;
      const pageToken = randomUUID();
      binding = { frame, attemptId: value.attemptId, pageToken, confirmed: false };
      return { ok: true, pageToken } as const;
    },
    [sessionChannels.confirm](frame: WebFrameMain, value: unknown) {
      if (
        !hasFields(value, "version", "attemptId", "pageToken") ||
        value.version !== sessionVersion ||
        !binding ||
        binding.confirmed ||
        !authorize(binding, frame) ||
        value.attemptId !== binding.attemptId ||
        value.pageToken !== binding.pageToken
      ) {
        return denied;
      }
      binding.confirmed = true;
      closing?.bind(true);
      approval?.bind(true);
      return accepted;
    },
    [sessionChannels.snapshot]: withBinding(async (frame, grant) => {
      try {
        const closeRequest = closing?.current();
        const snapshot = await readSession();
        const chats = approval?.snapshot(snapshot.chats) ?? snapshot.chats;
        const value = { ...snapshot, chats, ...(closeRequest && { closeRequest }) };
        if (!authorize(grant, frame) || !isSessionView(value)) return denied;
        return { ok: true, value } as const;
      } catch {
        if (!authorize(grant, frame)) return denied;
        throw new Error("Unable to read the session");
      }
    }),
    [sessionChannels.subscribe]: withBinding((frame, grant) => {
      if (subscription) return accepted;
      const current: Subscription = {};
      subscription = current;
      try {
        const release = onSessionChange(() => {
          if (subscription === current && authorize(grant, frame)) {
            frame.send(sessionChannels.change, {
              version: sessionVersion,
              pageToken: grant.pageToken,
            });
          }
        });
        if (subscription === current) current.release = release;
        else release();
      } catch (error) {
        if (subscription === current) subscription = undefined;
        throw error;
      }
      return authorize(grant, frame) ? accepted : denied;
    }),
    [sessionChannels.unsubscribe]: withBinding(() => {
      unsubscribe();
      return accepted;
    }),
    [sessionChannels.listModels]: serviceAction(
      listModels,
      async (list, { requestId }, current) => {
        if (
          !isSessionIdentifier(requestId) ||
          (catalogRequest && !catalogRequest.controller.signal.aborted)
        )
          return denied;
        const controller = new AbortController();
        catalogRequest = { id: requestId, controller };
        try {
          const models = await list(controller.signal);
          if (!current() || controller.signal.aborted || !isModelCatalog(models)) return denied;
          actions.updateModels(models);
          return { ok: true, value: models };
        } finally {
          if (catalogRequest?.controller === controller) catalogRequest = undefined;
        }
      },
      "requestId",
    ),
    [sessionChannels.cancelModels]: withAction(({ requestId }) => {
      if (!isSessionIdentifier(requestId)) return denied;
      if (catalogRequest?.id === requestId) catalogRequest.controller.abort();
      return accepted;
    }, "requestId"),
    [sessionChannels.openChat]: serviceAction(
      listModels,
      async (list, { title }, current) => {
        if (
          closing?.current() ||
          !isSessionIdentifier(title) ||
          (openingChat && !openingChat.signal.aborted)
        )
          return denied;
        const controller = new AbortController();
        openingChat = controller;
        try {
          const models = await list(controller.signal);
          if (
            closing?.current() ||
            !current() ||
            controller.signal.aborted ||
            !isModelCatalog(models) ||
            !models.length
          )
            return denied;
          actions.updateModels(models);
          const id = actions.openChat(title);
          if (isSessionIdentifier(id) && agent?.checkChat) agent.checkChat(id).catch(() => {});
          return isSessionIdentifier(id) ? { ok: true, value: id } : denied;
        } finally {
          if (openingChat === controller) openingChat = undefined;
        }
      },
      "title",
    ),
    [sessionChannels.setModel]: withAction(
      ({ chatId, modelId, effort }) => {
        if (
          !isSessionIdentifier(chatId) ||
          !isSessionIdentifier(modelId) ||
          !isSessionIdentifier(effort)
        )
          return denied;
        return complete(actions.setModel(chatId, modelId, effort));
      },
      "chatId",
      "modelId",
      "effort",
    ),
    [sessionChannels.applyServers]: serviceAction(
      actions.applyServers,
      async (apply, { settings }, current) => {
        if (applyingServers || !isServerSettings(settings)) return denied;
        applyingServers = true;
        try {
          return await complete(apply(settings, current));
        } finally {
          applyingServers = false;
        }
      },
      "settings",
    ),
    [sessionChannels.setServers]: withAction(
      (value) => {
        if (
          !isSessionIdentifier(value.chatId) ||
          !isServerSelection(value.serverIds) ||
          (value.revision !== null && !isSessionRevision(value.revision))
        ) {
          return denied;
        }
        return complete(
          actions.setServers(value.chatId, value.serverIds, value.revision ?? undefined),
        );
      },
      "chatId",
      "serverIds",
      "revision",
    ),
    [sessionChannels.decideContainer]: withAction(
      (value) => {
        if (!isSessionIdentifier(value.requestId) || typeof value.allow !== "boolean")
          return denied;
        return complete(actions.decideContainer(value.requestId, value.allow));
      },
      "requestId",
      "allow",
    ),
    [sessionChannels.replyPrompt]: serviceAction(
      approval,
      async (service, { id, decision }) => {
        if (!isSessionIdentifier(id) || !isPromptDecision(decision)) return denied;
        return complete(service.replyPrompt(id, decision));
      },
      "id",
      "decision",
    ),
    [sessionChannels.replyFields]: serviceAction(
      approval,
      async (service, { id, values }) => {
        if (!isSessionIdentifier(id) || !isFieldsReply(values)) return denied;
        return complete(service.replyFields(id, values));
      },
      "id",
      "values",
    ),
    [sessionChannels.decideTemplate]: serviceAction(
      approval,
      async (service, { id, allow }) => {
        if (!isSessionIdentifier(id) || typeof allow !== "boolean") return denied;
        return complete(service.decideTemplate(id, allow));
      },
      "id",
      "allow",
    ),
    [sessionChannels.renameChat]: withAction(
      ({ chatId, title }) => {
        if (!isSessionIdentifier(chatId) || !isChatTitle(title)) return denied;
        return complete(actions.renameChat(chatId, title));
      },
      "chatId",
      "title",
    ),
    [sessionChannels.decideClose]: withAction(
      ({ id, confirm }) => {
        if (!isSessionIdentifier(id) || typeof confirm !== "boolean") return denied;
        return closing?.decide(id, confirm) ? accepted : denied;
      },
      "id",
      "confirm",
    ),
    [sessionChannels.closeChat]: withAction((value) => {
      if (!isSessionIdentifier(value.chatId)) return denied;
      return complete(actions.closeChat(value.chatId));
    }, "chatId"),
    [sessionChannels.terminalServers]: withBinding(
      (_frame, _grant, { chat, after }) => {
        if (!isTerminalChat(chat) || !isSessionRevision(after)) return denied;
        const value = terminal?.servers(chat, after);
        if (!value) return denied;
        terminalReadAcknowledged(chat.sessionId, chat.chatId);
        return { ok: true, value } as const;
      },
      "chat",
      "after",
    ),
    [sessionChannels.readTerminal]: withBinding((_frame, _grant, { request }) => {
      if (!isTerminalRead(request)) return denied;
      const value = terminal?.read(request);
      if (!value) return denied;
      terminalReadAcknowledged(request.sessionId, request.chatId);
      return { ok: true, value } as const;
    }, "request"),
    [sessionChannels.exportTerminal]: serviceAction(
      exportTerminal,
      async (save, { address }, current) => {
        if (!isTerminalAddress(address) || exportRequest) return denied;
        const request = new AbortController();
        exportRequest = request;
        try {
          return (await save(address, request.signal, current)) ? accepted : denied;
        } finally {
          exportRequest = undefined;
        }
      },
      "address",
    ),
    [sessionChannels.subscribeTerminal]: withBinding(
      (frame, grant, { chat, id }) => {
        if (!terminal || !isTerminalChat(chat) || !isSessionIdentifier(id)) return denied;
        const watch: TerminalSubscription = { id, ...chat, pending: false };
        function publish(closed: boolean) {
          if (terminalSubscription !== watch || !authorize(grant, frame)) return;
          if (closed) unsubscribeTerminal();
          else if (watch.pending) return;
          watch.pending = true;
          frame.send(sessionChannels.terminalChange, {
            version: sessionVersion,
            pageToken: grant.pageToken,
            id: watch.id,
            closed,
          });
        }
        const release = terminal.subscribe(chat, publish);
        if (!release) return denied;
        unsubscribeTerminal();
        watch.release = release;
        terminalSubscription = watch;
        try {
          publish(false);
        } catch (error) {
          unsubscribeTerminal();
          throw error;
        }
        return accepted;
      },
      "chat",
      "id",
    ),
    [sessionChannels.unsubscribeTerminal]: withBinding((_frame, _grant, { id }) => {
      if (!isSessionIdentifier(id)) return denied;
      if (terminalSubscription?.id === id) unsubscribeTerminal();
      return accepted;
    }, "id"),
    [sessionChannels.checkChat]: serviceAction(
      agent,
      async (service, { chatId }, current) => {
        if (!current() || !service.checkChat || !isSessionIdentifier(chatId)) return denied;
        await service.checkChat(chatId);
        return accepted;
      },
      "chatId",
    ),
    [sessionChannels.queueCommand]: serviceAction(
      agent,
      (service, { chatId, command }, _current, grant) => {
        if (!isSessionIdentifier(chatId) || !isQueueCommand(command)) return denied;
        const value = service.queueCommand?.(chatId, command, grant);
        return isQueueReply(value, command) ? { ok: true, value } : denied;
      },
      "chatId",
      "command",
    ),
    [sessionChannels.sendMessage]: serviceAction(
      agent,
      async (service, { chatId, text }, current) => {
        if (!isSessionIdentifier(chatId) || !isAgentInput(text)) return denied;
        const id = await service.sendMessage(chatId, text, current);
        return isSessionIdentifier(id) ? { ok: true, value: id } : denied;
      },
      "chatId",
      "text",
    ),
    [sessionChannels.interrupt]: serviceAction(
      agent,
      async (service, { chatId, turnId }, current) => {
        if (!isSessionIdentifier(chatId) || !isSessionIdentifier(turnId)) return denied;
        await service.interrupt(chatId, turnId, current);
        return accepted;
      },
      "chatId",
      "turnId",
    ),
    [sessionChannels.resume]: serviceAction(
      agent,
      async (service, { chatId }, current) => {
        if (!isSessionIdentifier(chatId)) return denied;
        const value = await service.resume(chatId, current);
        return isAgentSessionView(value) && value.chatId === chatId ? { ok: true, value } : denied;
      },
      "chatId",
    ),
    [sessionChannels.listChats]: serviceAction(agent, async (service) => {
      const value = await service.listChats();
      return isChatList(value) ? { ok: true, value } : denied;
    }),
  };

  async function complete(result: unknown) {
    return (await result) === undefined ? accepted : denied;
  }

  function withAction<K extends string, T>(run: (value: Record<K, unknown>) => T, ...fields: K[]) {
    return withBinding(
      async (frame, grant, value) => {
        try {
          const reply = await run(value);
          return authorize(grant, frame) ? reply : denied;
        } catch {
          if (!authorize(grant, frame)) return denied;
          throw new Error("Unable to handle the session command");
        }
      },
      ...fields,
    );
  }

  function withBinding<K extends string, T>(
    run: (frame: WebFrameMain, grant: Binding, value: Record<K, unknown>) => T,
    ...fields: K[]
  ) {
    return (frame: WebFrameMain, value: unknown) => {
      if (
        !hasFields<K | "version" | "pageToken">(value, "version", "pageToken", ...fields) ||
        value.version !== sessionVersion ||
        !binding?.confirmed ||
        !authorize(binding, frame) ||
        value.pageToken !== binding.pageToken
      ) {
        return denied;
      }
      return run(frame, binding, value);
    };
  }

  const registered: string[] = [];
  function dispose() {
    if (disposed) return;
    disposed = true;
    navigation = undefined;
    for (const channel of registered) ipcMain.removeHandler(channel);
    webContents.off("did-start-navigation", onNavigationStart);
    webContents.off("did-frame-navigate", onNavigationCommit);
    webContents.off("did-navigate-in-page", onInPageNavigation);
    webContents.off("did-fail-provisional-load", onProvisionalFailure);
    webContents.off("did-stop-loading", onStopLoading);
    webContents.off("will-frame-navigate", onNavigationPolicy);
    webContents.off("will-navigate", onNavigationPolicy);
    webContents.off("will-redirect", onNavigationPolicy);
    webContents.off("render-process-gone", onRendererGone);
    webContents.off("destroyed", dispose);
    revoke();
  }

  try {
    for (const [channel, handle] of Object.entries(handlers)) {
      ipcMain.handle(channel, (event: IpcMainInvokeEvent, value: unknown, ...extra: unknown[]) => {
        if (event.sender !== webContents || navigation !== undefined || extra.length !== 0) {
          return denied;
        }
        const frame = event.senderFrame;
        if (!trustedFrame(frame)) return denied;
        try {
          return handle(frame, value);
        } catch {
          throw new Error("Unable to handle the session request");
        }
      });
      registered.push(channel);
    }
    webContents.on("did-start-navigation", onNavigationStart);
    webContents.on("did-frame-navigate", onNavigationCommit);
    webContents.on("did-navigate-in-page", onInPageNavigation);
    webContents.on("did-fail-provisional-load", onProvisionalFailure);
    webContents.on("did-stop-loading", onStopLoading);
    webContents.on("will-frame-navigate", onNavigationPolicy);
    webContents.on("will-navigate", onNavigationPolicy);
    webContents.on("will-redirect", onNavigationPolicy);
    webContents.on("render-process-gone", onRendererGone);
    webContents.once("destroyed", dispose);
  } catch (error) {
    dispose();
    throw error;
  }
  return dispose;
}

export function attachSession(
  win: BrowserWindow,
  session: Session,
  overrides: Partial<
    Pick<Services, "readSession" | "onSessionChange" | "listModels" | "approval">
  > & {
    agent: Agent;
  },
): Promise<void> {
  let bound = false;
  let nativePrompt: AbortController | undefined;
  let pending: { request: CloseRequest; done: PromiseWithResolvers<void> } | undefined;

  function requestClose(chatId: string | null) {
    if (pending || (!bound && chatId !== null)) throw new Error("Close unavailable");
    const chats = session.snapshot().chats.filter((chat) => chatId === null || chat.id === chatId);
    if (chatId !== null && !chats.length) throw new Error("Unknown chat");
    let agents = 0;
    let messages = 0;
    for (const chat of chats) {
      const state = overrides.agent.queue(chat.id).setClosing(true);
      if (state.active) agents++;
      messages += state.messages;
    }
    const done = Promise.withResolvers<void>();
    pending = { request: { id: randomUUID(), chatId, agents, messages }, done };
    if (bound) session.invalidate();
    else
      confirmExit(pending.request).catch((error: unknown) =>
        console.error("Unable to close window", error),
      );
    return done.promise;
  }

  async function confirmExit({ id, agents, messages }: CloseRequest) {
    const controller = new AbortController();
    nativePrompt = controller;
    let confirm = false;
    try {
      const { response } = await dialog.showMessageBox(win, {
        type: "warning",
        message: "Окно диагностики недоступно. Закрыть приложение?",
        detail: [
          "Не удаётся проверить черновики. Несохранённый текст может быть потерян.",
          agents &&
            `Активные агенты будут остановлены (${agents}). Уже отправленные SSH-команды могут продолжить работу.`,
          messages && `Будут удалены сообщения из очереди (${messages}).`,
        ]
          .filter(Boolean)
          .join("\n"),
        buttons: ["Отмена", "Закрыть приложение"],
        defaultId: 0,
        cancelId: 0,
        signal: controller.signal,
      });
      confirm = response === 1;
    } catch {
      // A failed prompt must leave the window open for another attempt.
    }
    if (nativePrompt !== controller || win.isDestroyed()) return;
    nativePrompt = undefined;
    decide(id, confirm);
  }

  function decide(id: string, confirm: boolean) {
    if (!pending || pending.request.id !== id) return false;
    const {
      request: { chatId },
      done,
    } = pending;
    pending = undefined;
    if (!confirm) {
      for (const chat of session.snapshot().chats) {
        if (chatId === null || chat.id === chatId) overrides.agent.queue(chat.id).setClosing(false);
      }
      session.invalidate();
      done.resolve();
    } else if (chatId !== null) {
      done.resolve(session.closeChat(chatId));
    } else {
      done.resolve();
      win.destroy();
    }
    return true;
  }

  win.on("close", (event) => {
    if (!session.snapshot().chats.length && !pending) return;
    event.preventDefault();
    if (!pending) void requestClose(null);
  });

  const dispose = registerIpc({
    closing: {
      current: () => pending?.request,
      decide,
      bind(active) {
        bound = active;
        nativePrompt?.abort();
        nativePrompt = undefined;
        if (pending) decide(pending.request.id, false);
      },
    },
    webContents: win.webContents,
    readSession: overrides.readSession ?? (() => session.snapshot()),
    onSessionChange: overrides.onSessionChange ?? ((callback) => session.onChange(callback)),
    actions: { ...session, closeChat: requestClose },
    terminal: session.terminal,
    exportTerminal: createTerminalExport(win, session.terminal),
    agent: overrides.agent,
    ...(overrides.listModels && { listModels: overrides.listModels }),
    ...(overrides.approval && { approval: overrides.approval }),
  });
  const closed = Promise.withResolvers<void>();
  win.once("closed", () => {
    try {
      dispose();
    } catch (error) {
      console.error("Unable to dispose session IPC", error);
    }
    try {
      closed.resolve(session.close());
    } catch (error) {
      closed.reject(error);
    }
  });
  void closed.promise.catch((error: unknown) =>
    console.error("Unable to close the session", error),
  );
  return closed.promise;
}
