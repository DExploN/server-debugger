import type { AgentMessage, AgentTurn } from "../../contracts/agent.js";
import type { PublishResult } from "../../contracts/development.js";
import type { Draft, DraftSource } from "../plugins/drafts.js";
import type { AgentConnection } from "./session.js";

export interface DevelopmentFiles {
  list(current: () => boolean): Promise<readonly string[]>;
  read(path: string, current: () => boolean): Promise<string>;
  write(path: string, text: string | null, current: () => boolean): Promise<string | null>;
}

interface Workspace {
  openDraft(source: DraftSource, current?: () => boolean): Promise<Draft>;
  readDraft(id: string): Promise<
    | {
        readonly draft: Draft;
        readonly base: string | null;
        readonly files: Readonly<Record<string, string>>;
      }
    | undefined
  >;
  editDevelopmentFile(
    id: string,
    base: string | null,
    path: string,
    text: string | null,
    current: () => boolean,
  ): Promise<string | null>;
  saveDraft(
    id: string,
    base: string | null,
    current?: () => boolean,
    revision?: string,
  ): Promise<PublishResult>;
}

type Link = {
  port: AgentConnection;
  draft: Draft;
  base: string | null;
  turns: AgentTurn[];
  stopTurn?: () => void;
};

const maxAgentTurns: typeof import("../../contracts/agent.js").maxAgentTurns = 32;
const maxMessageLength: typeof import("../../contracts/agent.js").maxMessageLength = 32_768;
const maxTurnMessages: typeof import("../../contracts/agent.js").maxTurnMessages = 32;

export function createDevelopment(
  workspace: Workspace,
  open: (files: DevelopmentFiles, current: () => boolean) => Promise<AgentConnection>,
  schedule: (callback: () => void, milliseconds: number) => () => void,
) {
  const links = new Map<string, Promise<Link>>();
  const busy = new Set<string>();

  async function startDevelopment(draftId: string, authorized = () => true) {
    if (!authorized() || busy.has(draftId)) throw new Error("DENIED");
    let opening = links.get(draftId);
    if (!opening) {
      if (links.size >= 8) throw new Error("UNAVAILABLE");
      opening = connect(draftId, authorized);
      links.set(draftId, opening);
      const owned = opening;
      const release = () => {
        if (links.get(draftId) === owned) links.delete(draftId);
      };
      void opening.then((link) => {
        const disconnect = () => {
          release();
          link.stopTurn?.();
        };
        return link.port.closed.then(disconnect, disconnect);
      }, release);
    }
    const { port, base, turns } = await opening;
    if (!authorized()) throw new Error("DENIED");
    return { draftId, threadId: port.threadId, base, turns: turns.slice() };
  }

  async function connect(id: string, authorized: () => boolean): Promise<Link> {
    await workspace.openDraft({ id }, authorized);
    if (!authorized()) throw new Error("DENIED");
    const copy = await workspace.readDraft(id);
    if (!copy || !authorized()) throw new Error("DENIED");
    const { base, draft } = copy;
    async function readCopy(current: () => boolean) {
      if (!current()) throw new Error("DENIED");
      const latest = await workspace.readDraft(id);
      if (!current() || !latest || latest.base !== base) throw new Error("DENIED");
      return latest.files;
    }
    const port = await open(
      {
        async list(current) {
          return Object.keys(await readCopy(current));
        },
        async read(path, current) {
          const files = await readCopy(current);
          const text = files[path];
          if (!Object.hasOwn(files, path) || text === undefined) throw new Error("DENIED");
          return text;
        },
        async write(path, text, current) {
          if (!current()) throw new Error("DENIED");
          return workspace.editDevelopmentFile(id, base, path, text, current);
        },
      },
      authorized,
    );
    if (!authorized()) {
      await port.close();
      throw new Error("DENIED");
    }
    return { port, base, draft, turns: [] };
  }

  async function requestChange(draftId: string, text: string, authorized = () => true) {
    const opening = links.get(draftId);
    if (
      !opening ||
      typeof text !== "string" ||
      text.length > maxMessageLength ||
      !text.trim() ||
      !authorized() ||
      busy.has(draftId)
    )
      throw new Error("DENIED");
    busy.add(draftId);
    try {
      const link = await opening;
      const { draft, turns } = link;
      if (!authorized() || links.get(draftId) !== opening) throw new Error("DENIED");
      const current = () => authorized() && links.get(draftId) === opening;
      const input = JSON.stringify({
        task: text,
        pluginId: draftId,
        ...(turns.length === 0 && draft.source !== undefined && { approvedSource: draft.source }),
      });
      const turn = await finishTurn(link, input, text, current, schedule);
      if (!current()) throw new Error("DENIED");
      if (turns.length === maxAgentTurns) turns.shift();
      turns.push(turn);
      if (turn.status !== "completed") throw new Error("TURN_FAILED");
    } finally {
      busy.delete(draftId);
    }
  }

  async function publishDraft(
    draftId: string,
    base: string | null,
    authorized = () => true,
    revision?: string,
  ) {
    if (!authorized()) throw new Error("DENIED");
    if (busy.has(draftId)) return { code: "CONFLICT" } as const;
    busy.add(draftId);
    try {
      const opening = links.get(draftId);
      const link = await opening?.catch(() => undefined);
      if (!authorized()) throw new Error("DENIED");
      const result = await workspace.saveDraft(draftId, base, authorized, revision);
      if ((result === "published" || result === "unchanged") && link) {
        links.delete(draftId);
        await link.port.close().catch(() => {});
      }
      return result;
    } finally {
      busy.delete(draftId);
    }
  }

  async function history(draftId: string) {
    const link = await links.get(draftId)?.catch(() => undefined);
    return link?.turns.slice() ?? [];
  }

  return { startDevelopment, requestChange, publishDraft, history };
}

async function finishTurn(
  link: Link,
  input: string,
  task: string,
  current: () => boolean,
  schedule: (callback: () => void, milliseconds: number) => () => void,
) {
  const { port } = link;
  const finished = Promise.withResolvers<AgentTurn | undefined>();
  type TurnItems = { items: Map<string, AgentMessage>; final?: AgentTurn };
  const pending = new Map<string, TurnItems>();
  let id: string | undefined;
  function turnItems(turnId: string): TurnItems | undefined {
    const existing = pending.get(turnId);
    if (existing) return existing;
    if (pending.size >= 8) {
      finished.resolve(undefined);
      return;
    }
    const fresh = { items: new Map<string, AgentMessage>() };
    pending.set(turnId, fresh);
    return fresh;
  }
  function merge(items: Map<string, AgentMessage>, item: AgentMessage) {
    if (items.has(item.id) || items.size < maxTurnMessages) items.set(item.id, item);
  }
  const detach = port.onEvent((event) => {
    if (event.threadId !== port.threadId || event.kind === "delta") return;
    const turnId = event.kind === "turn" ? event.turn.id : event.turnId;
    if (id !== undefined && id !== turnId) return;
    const record = turnItems(turnId);
    if (!record || record.final) return;
    if (event.kind === "item") {
      if (event.item.complete) merge(record.items, event.item);
    } else if (event.turn.status !== "inProgress") {
      record.final = event.turn;
      if (id === turnId) finished.resolve(event.turn);
    }
  });
  const stop = () => finished.resolve(undefined);
  link.stopTurn = stop;
  const cancelTimeout = schedule(stop, 120_000);
  try {
    const started = await port.startTurn(input, current);
    id = started.id;
    const record = turnItems(id);
    if (!record) throw new Error("TURN_FAILED");
    const turn =
      record.final ??
      (started.status === "inProgress"
        ? await finished.promise
        : { id, status: started.status, messages: started.messages });
    if (!turn) throw new Error("TURN_FAILED");
    const { items } = record;
    for (const item of [...started.messages, ...turn.messages]) {
      if (item.complete) merge(items, item);
    }
    const operator = [...items.values()].find(({ role }) => role === "user");
    const messages = [
      { id: operator?.id ?? turn.id, role: "user" as const, text: task, complete: true },
      ...[...items.values()]
        .filter(({ role }) => role === "assistant")
        .slice(0, maxTurnMessages - 1),
    ];
    return { ...turn, messages };
  } catch {
    await port.close().catch(() => {});
    throw new Error("TURN_FAILED");
  } finally {
    delete link.stopTurn;
    cancelTimeout();
    detach();
  }
}
