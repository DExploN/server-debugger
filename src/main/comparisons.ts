import type { Session, Scope } from "../application/session";
import type { createFiles } from "../application/files";
import type { ActionGuard, ActionReply, ActionRequest } from "../application/ports";
import {
  isDiffLines,
  sameFile,
  type CompareProposal,
  type DiffView,
  type FileRef,
} from "../contracts/files";
import type { SessionView } from "../contracts/session";

type Revision = { readonly cancel: AbortController; readonly guard: ActionGuard };
type Entry = {
  readonly scope: Scope;
  readonly input: unknown;
  readonly paths: readonly [string, string];
  readonly tool: ActionGuard;
  view: CompareProposal;
  revision?: Revision;
  dispose(): void;
};

function diffLines(source: Uint8Array, destination: Uint8Array): readonly string[] | undefined {
  const decode = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    const from = decode.decode(source).split("\n");
    const to = decode.decode(destination).split("\n");
    let start = 0;
    let end = 0;
    while (start < Math.min(from.length, to.length) && from[start] === to[start]) start++;
    while (end < Math.min(from.length, to.length) - start && from.at(-1 - end) === to.at(-1 - end))
      end++;
    if (from.length + to.length - 2 * (start + end) > 128) return;
    const lines = [
      ...to.slice(start, to.length - end).map((line) => "− " + displayLine(line)),
      ...from.slice(start, from.length - end).map((line) => "+ " + displayLine(line)),
    ];
    return isDiffLines(lines) ? lines : undefined;
  } catch {
    return undefined;
  }
}

function displayLine(line: string): string {
  return line.replace(/[\\\p{Cc}\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/gu, (char) => {
    if (char === "\t") return char;
    return char === "\\" ? "\\\\" : "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0");
  });
}

export function createComparisons(
  session: Session,
  files: Pick<ReturnType<typeof createFiles>, "compareForWorkbench" | "copyForWorkbench">,
  id: () => string,
  configured: (from: FileRef, to: FileRef) => boolean,
) {
  const proposals = new Map<string, Entry>();
  let bound = false;
  const stale = { kind: "unavailable", reason: "stale" } as const;

  function newRevision(entry: Entry) {
    const previous = entry.revision;
    const cancel = new AbortController();
    const revision: Revision = {
      cancel,
      guard: {
        current: () =>
          bound && !cancel.signal.aborted && session.current(entry.scope) && entry.tool.current(),
        subscribe(notify) {
          cancel.signal.addEventListener("abort", notify, { once: true });
          return () => cancel.signal.removeEventListener("abort", notify);
        },
      },
    };
    entry.revision = revision;
    entry.view = { ...entry.view, result: null };
    previous?.cancel.abort();
    return revision.guard;
  }

  function find(proposalId: string) {
    return bound
      ? [...proposals.values()].find(
          ({ view, scope, tool }) =>
            view.id === proposalId && session.current(scope) && tool.current(),
        )
      : undefined;
  }

  function selected(scope: Scope) {
    return session.snapshot().chats.find(({ id }) => id === scope.chatId)?.serverIds ?? [];
  }

  return {
    bind(confirmed: boolean) {
      bound = confirmed;
      if (!confirmed) for (const entry of proposals.values()) entry.dispose();
    },
    offer(
      scope: Scope,
      [from, to]: readonly [FileRef, FileRef],
      request: ActionRequest,
      tool: ActionGuard,
    ): ActionReply {
      if (
        !bound ||
        !session.current(scope) ||
        !tool.current() ||
        request.guard?.current() === false
      )
        return { status: "denied", code: "DENIED" };
      const key = JSON.stringify(request.key);
      const existing = proposals.get(key);
      if (existing) {
        if (existing.scope !== scope) return { status: "denied", code: "STALE" };
        return existing.input === request.input
          ? { status: "ok" }
          : { status: "denied", code: "ID_REUSED" };
      }
      if (proposals.size >= 16) proposals.values().next().value?.dispose();
      const ids = selected(scope);
      const endpoint = (ref: FileRef) => ({
        ...ref,
        serverId: ids.includes(ref.serverId) ? ref.serverId : "",
      });
      let releaseTool: (() => void) | undefined;
      const release = scope.signal.subscribe(() => entry.dispose());
      const entry: Entry = {
        scope,
        input: request.input,
        paths: [from.path, to.path],
        tool,
        view: { id: id(), revision: 0, from: endpoint(from), to: endpoint(to), result: null },
        dispose() {
          if (!proposals.delete(key)) return;
          entry.revision?.cancel.abort();
          release();
          releaseTool?.();
          session.invalidate();
        },
      };
      proposals.set(key, entry);
      try {
        releaseTool = tool.subscribe(() => entry.dispose());
      } catch {
        entry.dispose();
        return { status: "denied", code: "UNAVAILABLE" };
      }
      if (!proposals.has(key)) {
        releaseTool();
        return { status: "denied", code: "STALE" };
      }
      session.invalidate();
      return { status: "ok" };
    },
    snapshot(chats: SessionView["chats"]): SessionView["chats"] {
      return chats.map((chat) => {
        const comparisons = [...proposals.values()]
          .filter(
            ({ scope, tool }) =>
              scope.chatId === chat.id && session.current(scope) && tool.current(),
          )
          .map(({ view }) => view);
        return comparisons.length ? { ...chat, comparisons } : chat;
      });
    },
    changePair(proposalId: string, from: FileRef, to: FileRef): boolean {
      const entry = find(proposalId);
      if (!entry) return false;
      const [sourcePath, destinationPath] = entry.paths;
      if (
        !(from.path === sourcePath && to.path === destinationPath) &&
        !(from.path === destinationPath && to.path === sourcePath)
      )
        return false;
      const ids = selected(entry.scope);
      const allowed = (ref: FileRef) => !ref.serverId || ids.includes(ref.serverId);
      if (!allowed(from) || !allowed(to)) return false;
      newRevision(entry);
      entry.view = { id: proposalId, revision: entry.view.revision + 1, from, to, result: null };
      session.invalidate();
      return true;
    },
    async compareFiles(proposalId: string, from: FileRef, to: FileRef): Promise<DiffView> {
      const entry = find(proposalId);
      if (!entry || !sameFile(from, entry.view.from) || !sameFile(to, entry.view.to)) return stale;
      if (!from.serverId || !to.serverId || from.serverId === to.serverId) return stale;
      const guard = newRevision(entry);
      session.invalidate();
      const result: DiffView = configured(from, to)
        ? await files.compareForWorkbench(entry.scope, from, to, guard, diffLines)
        : { kind: "unavailable", reason: "unconfigured" };
      if (!guard.current()) return stale;
      entry.view = { ...entry.view, result };
      session.invalidate();
      return result;
    },
    async requestCopy(diffId: string) {
      for (const entry of proposals.values()) {
        const { view, revision } = entry;
        const diff = view.result;
        if (diff?.kind !== "different" || diff.id !== diffId || !revision?.guard.current())
          continue;
        entry.view = { ...view, result: null };
        session.invalidate();
        return files.copyForWorkbench(entry.scope, diffId, revision.guard, {
          proposalId: view.id,
          lines: diff.lines,
        });
      }
      return "STALE" as const;
    },
  };
}
