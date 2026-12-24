import { isAuditFilter, isLogSource } from "../contracts/audit";
import type { createArchiveActions } from "./archive";
import type { createPluginWorkspace } from "../host/plugins/workspace";
import { isFieldsReply, isPromptDecision } from "../contracts/approval";
import type { createWorkbenchApproval } from "./approval";
import type { createComparisons } from "./comparisons";
import { isCopyResult, isDiffView, isFileRef } from "../contracts/files";
import { randomUUID } from "node:crypto";
import { ipcMain } from "electron";
import type {
  BrowserWindow,
  Event,
  IpcMainInvokeEvent,
  WebContents,
  WebContentsDidStartNavigationEventParams,
  WebFrameMain,
} from "electron";
import {
  isDbError,
  isDbLogin,
  isSqlSubmission,
  type ConnectionId,
  type DbLogin,
  type SqlSubmission,
} from "../contracts/database";
import { isAgentInput, isAgentSessionView, isChatList } from "../contracts/agent";
import {
  isDraftBase,
  isDraftId,
  isDevThread,
  isPublishResult,
  isDraft,
  isDraftFields,
  isDraftRevision,
  isDraftSource,
  isDraftUpdate,
  isPluginList,
} from "../contracts/development";
import type { createAgentSessions } from "../application/agent/session";
import type { createDevelopment } from "../application/agent/development";
import type { Session } from "../application/session";
import { isPageQuery, isResultId, isResultNote, isResultSelection } from "../contracts/results";
import type { createResultActions } from "./results";
import {
  hasFields,
  isServerSelection,
  isSessionIdentifier,
  isSessionView,
  sessionChannels,
  sessionVersion,
} from "../contracts/session";
import type { ContainerLogView, SessionView } from "../contracts/session";

interface Services {
  webContents: WebContents;
  readSession(this: void): SessionView | Promise<SessionView>;
  onSessionChange(this: void, callback: () => void): () => void;
  connectDb?(this: void, input: DbLogin, authorized: () => boolean): Promise<ConnectionId>;
  submitSql?(
    this: void,
    chatId: string,
    input: SqlSubmission,
    current: () => boolean,
  ): Promise<void>;
  agent?: Omit<ReturnType<typeof createAgentSessions>, "snapshot" | "sendSelection">;
  readContainerLog?(this: void, chatId: string, seq: number): ContainerLogView | undefined;
  archives?: ReturnType<typeof createArchiveActions>;
  results?: ReturnType<typeof createResultActions>;
  approval?: ReturnType<typeof createWorkbenchApproval>;
  comparisons?: ReturnType<typeof createComparisons>;
  studio?: Pick<
    ReturnType<typeof createPluginWorkspace>,
    "listPlugins" | "editPlugin" | "readView" | "updateDraft"
  >;
  development?: Omit<ReturnType<typeof createDevelopment>, "history"> &
    Partial<Pick<ReturnType<typeof createDevelopment>, "history">>;
  actions: Pick<Session, "openChat" | "setServers" | "decideContainer" | "closeChat"> &
    Partial<Pick<Session, "cancelContainerRequests">>;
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

const ideUrl = "app://ide/index.html";
const denied = { ok: false, code: "DENIED" } as const;
const accepted = { ok: true } as const;

function isIdeUrl(url: string) {
  return url === ideUrl || url.startsWith(ideUrl + "#");
}

export function registerIpc({
  webContents,
  readSession,
  onSessionChange,
  actions,
  connectDb,
  submitSql,
  agent,
  studio,
  archives,
  readContainerLog,
  results,
  development,
  approval,
  comparisons,
}: Services): () => void {
  let disposed = false;
  let navigation: { frame: WebFrameMain; url?: string } | null | undefined;
  let routeRevoked = false;
  let binding: Binding | undefined;
  let subscription: Subscription | undefined;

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

  function revoke() {
    const previous = binding;
    binding = undefined;
    if (previous?.confirmed) {
      archives?.release(previous);
      results?.discardPreviews(previous);
      comparisons?.bind(false);
      approval?.bind(false);
      actions.cancelContainerRequests?.();
    }
    unsubscribe();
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
        } catch {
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
      approval?.bind(true);
      comparisons?.bind(true);
      return accepted;
    },
    [sessionChannels.snapshot]: withBinding(async (frame, grant) => {
      try {
        const snapshot = await readSession();
        const chats = approval?.snapshot(snapshot.chats) ?? snapshot.chats;
        const value = { ...snapshot, chats: comparisons?.snapshot(chats) ?? chats };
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
    [sessionChannels.openChat]: withAction((value) => {
      if (!isSessionIdentifier(value.title)) return denied;
      const id = actions.openChat(value.title);
      return isSessionIdentifier(id) ? { ok: true, value: id } : denied;
    }, "title"),
    [sessionChannels.setServers]: withAction(
      (value) => {
        if (!isSessionIdentifier(value.chatId) || !isServerSelection(value.serverIds))
          return denied;
        return complete(actions.setServers(value.chatId, value.serverIds));
      },
      "chatId",
      "serverIds",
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
        if (
          !isSessionIdentifier(id) ||
          !isPromptDecision(decision) ||
          (studio && decision.kind === "develop")
        )
          return denied;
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
    [sessionChannels.connectDb]: withBinding(async (frame, grant, { login }) => {
      if (!connectDb || !isDbLogin(login)) return denied;
      const current = () => authorize(grant, frame);
      try {
        const id = await connectDb(login, current);
        return current() && isSessionIdentifier(id) ? { ok: true, value: id } : denied;
      } catch (error) {
        const code = error instanceof Error ? error.message : undefined;
        return current() && isDbError(code) ? { ok: false, code } : denied;
      }
    }, "login"),
    [sessionChannels.submitSql]: serviceAction(
      submitSql,
      async (submit, { chatId, input }, current) => {
        if (!isSessionIdentifier(chatId) || !isSqlSubmission(input)) return denied;
        return complete(submit(chatId, input, current));
      },
      "chatId",
      "input",
    ),
    [sessionChannels.closeChat]: withAction((value) => {
      if (!isSessionIdentifier(value.chatId)) return denied;
      return complete(actions.closeChat(value.chatId));
    }, "chatId"),
    [sessionChannels.readContainerLog]: serviceAction(
      readContainerLog,
      (read, { chatId, seq }) => {
        if (
          !isSessionIdentifier(chatId) ||
          typeof seq !== "number" ||
          !Number.isSafeInteger(seq) ||
          seq <= 0
        )
          return denied;
        const value = read(chatId, seq);
        return value ? { ok: true, value } : denied;
      },
      "chatId",
      "seq",
    ),
    [sessionChannels.auditEntries]: serviceAction(archives, async (service) => ({
      ok: true,
      value: await service.entries(),
    })),
    [sessionChannels.loadArchive]: serviceAction(
      archives,
      async (service, _value, current, grant) => ({
        ok: true,
        value: await service.load(grant, current),
      }),
    ),
    [sessionChannels.exportLog]: serviceAction(
      archives,
      async (service, { source, filter }, current, grant) =>
        isLogSource(source) && isAuditFilter(filter)
          ? { ok: true, value: await service.exportLog(grant, source, filter, current) }
          : denied,
      "source",
      "filter",
    ),
    [sessionChannels.listResults]: serviceAction(
      results,
      (service, { chatId }) =>
        isSessionIdentifier(chatId) ? { ok: true, value: service.listResults(chatId) } : denied,
      "chatId",
    ),
    [sessionChannels.readResultPage]: serviceAction(
      results,
      (service, { chatId, id, query }) => {
        if (!isSessionIdentifier(chatId) || !isResultId(id) || !isPageQuery(query)) return denied;
        const value = service.readResultPage(chatId, id, query);
        return value ? { ok: true, value } : denied;
      },
      "chatId",
      "id",
      "query",
    ),
    [sessionChannels.previewCells]: serviceAction(
      results,
      (service, { id, pick }, _current, grant) => {
        if (!isResultId(id) || !isResultSelection(pick)) return denied;
        const value = service.previewCells(id, pick, grant);
        return value ? { ok: true, value } : denied;
      },
      "id",
      "pick",
    ),
    [sessionChannels.discardPreview]: serviceAction(
      results,
      (service, { previewId }, _current, grant) => {
        if (!isResultId(previewId)) return denied;
        service.discardPreview(previewId, grant);
        return accepted;
      },
      "previewId",
    ),
    [sessionChannels.shareCells]: serviceAction(
      results,
      async (service, { previewId, note }, current, grant) => {
        if (!isResultId(previewId) || !isResultNote(note)) return denied;
        return (await service.shareCells(previewId, note, grant, current))
          ? accepted
          : { ok: false, code: "STALE" };
      },
      "previewId",
      "note",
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
    [sessionChannels.listPlugins]: serviceAction(studio, async (service) => {
      const value = await service.listPlugins();
      return isPluginList(value) ? { ok: true, value } : denied;
    }),
    [sessionChannels.editPlugin]: serviceAction(
      studio,
      async (service, { source }, current) => {
        if (!isDraftSource(source)) return denied;
        const id = source?.id ?? `draft-${randomUUID()}`;
        const value = await service.editPlugin({ id, requireInstalled: source !== null }, current);
        return isDraft(value) && value.id === id ? { ok: true, value } : denied;
      },
      "source",
    ),
    [sessionChannels.readDraft]: serviceAction(
      studio,
      async (service, { draftId }, current) => {
        if (!isDraftId(draftId)) return denied;
        const draft = await service.readView(draftId, current);
        const value = { ...draft, turns: (await development?.history?.(draftId)) ?? [] };
        return isDraft(value) && value.id === draftId ? { ok: true, value } : denied;
      },
      "draftId",
    ),
    [sessionChannels.updateDraft]: serviceAction(
      studio,
      async (service, { draftId, revision, fields }, current) => {
        if (!isDraftId(draftId) || !isDraftRevision(revision) || !isDraftFields(fields))
          return denied;
        const value = await service.updateDraft(draftId, revision, fields, current);
        return isDraftUpdate(value) && ("code" in value || value.id === draftId)
          ? { ok: true, value }
          : denied;
      },
      "draftId",
      "revision",
      "fields",
    ),
    [sessionChannels.developPrompt]: serviceAction(
      studio,
      async (service, { id }, current) => {
        if (!approval || !isSessionIdentifier(id) || !current()) return denied;
        const draftId = `draft-${randomUUID()}`;
        const value = await approval.develop(id, (resolution, canTransfer) =>
          service.editPlugin(
            { id: draftId, resolution, includeSource: true },
            () => current() && canTransfer(),
          ),
        );
        return isDraft(value) && value.id === draftId ? { ok: true, value } : denied;
      },
      "id",
    ),
    [sessionChannels.startDevelopment]: serviceAction(
      development,
      async (service, { draftId }, current) => {
        if (!isDraftId(draftId)) return denied;
        const value = await service.startDevelopment(draftId, current);
        return isDevThread(value) && value.draftId === draftId ? { ok: true, value } : denied;
      },
      "draftId",
    ),
    [sessionChannels.requestChange]: serviceAction(
      development,
      async (service, { draftId, text }, current) => {
        if (!isDraftId(draftId) || !isAgentInput(text)) return denied;
        await service.requestChange(draftId, text, current);
        return accepted;
      },
      "draftId",
      "text",
    ),
    [sessionChannels.publishDraftRevision]: serviceAction(
      development,
      async (service, { draftId, base, revision }, current) => {
        if (!isDraftId(draftId) || !isDraftBase(base) || !isDraftRevision(revision)) return denied;
        const value = await service.publishDraft(draftId, base, current, revision);
        return isPublishResult(value) ? { ok: true, value } : denied;
      },
      "draftId",
      "base",
      "revision",
    ),
    [sessionChannels.publishDraft]: serviceAction(
      development,
      async (service, { draftId, base }, current) => {
        if (studio || !isDraftId(draftId) || !isDraftBase(base)) return denied;
        const value = await service.publishDraft(draftId, base, current);
        return isPublishResult(value) ? { ok: true, value } : denied;
      },
      "draftId",
      "base",
    ),
    [sessionChannels.changePair]: serviceAction(
      comparisons,
      async (service, { id, from, to }) =>
        isSessionIdentifier(id) &&
        isFileRef(from) &&
        isFileRef(to) &&
        service.changePair(id, from, to)
          ? accepted
          : denied,
      "id",
      "from",
      "to",
    ),
    [sessionChannels.compareFiles]: serviceAction(
      comparisons,
      async (service, { id, from, to }) => {
        if (!isSessionIdentifier(id) || !isFileRef(from) || !isFileRef(to)) return denied;
        const value = await service.compareFiles(id, from, to);
        return isDiffView(value) ? { ok: true, value } : denied;
      },
      "id",
      "from",
      "to",
    ),
    [sessionChannels.requestCopy]: serviceAction(
      comparisons,
      async (service, { diffId }) => {
        if (!isSessionIdentifier(diffId)) return denied;
        const value = await service.requestCopy(diffId);
        return isCopyResult(value) ? { ok: true, value } : denied;
      },
      "diffId",
    ),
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
  overrides?: Partial<
    Pick<
      Services,
      | "readSession"
      | "onSessionChange"
      | "connectDb"
      | "submitSql"
      | "agent"
      | "readContainerLog"
      | "archives"
      | "results"
      | "development"
      | "studio"
      | "approval"
      | "comparisons"
    >
  >,
): Promise<void> {
  const dispose = registerIpc({
    webContents: win.webContents,
    readSession: overrides?.readSession ?? (() => session.snapshot()),
    onSessionChange: overrides?.onSessionChange ?? ((callback) => session.onChange(callback)),
    actions: session,
    ...(overrides?.connectDb && { connectDb: overrides.connectDb }),
    ...(overrides?.submitSql && { submitSql: overrides.submitSql }),
    ...(overrides?.agent && { agent: overrides.agent }),
    ...(overrides?.studio && { studio: overrides.studio }),
    ...(overrides?.readContainerLog && { readContainerLog: overrides.readContainerLog }),
    ...(overrides?.archives && { archives: overrides.archives }),
    ...(overrides?.results && { results: overrides.results }),
    ...(overrides?.development && { development: overrides.development }),
    ...(overrides?.approval && { approval: overrides.approval }),
    ...(overrides?.comparisons && { comparisons: overrides.comparisons }),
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
