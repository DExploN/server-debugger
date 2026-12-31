import { expect } from "vitest";
import { emitTool, cwd, policyPeer, sandbox, turn } from "./policy-peer";

export function scriptedThread(threadId: string) {
  const overrides: Record<string, unknown> = {
    "thread/start": {
      cwd,
      thread: { cwd, id: threadId, ephemeral: true },
      sandbox,
      approvalPolicy: "never",
      approvalsReviewer: "user",
      modelProvider: "openai",
      activePermissionProfile: { id: "diagnostic", extends: null },
      instructionSources: [],
      runtimeWorkspaceRoots: [cwd],
    },
  };
  const peer = policyPeer(overrides);
  let next = 0;
  function nextTurn(beforeReply?: (turnId: string) => void) {
    const active = { ...turn, id: `turn-${++next}` };
    overrides["turn/start"] = { turn: active };
    const started = Promise.withResolvers<void>();
    peer.beforeTurnReply(() => {
      peer.emit({ method: "turn/started", params: { threadId, turn: active } });
      beforeReply?.(active.id);
      started.resolve();
    });
    return {
      started: started.promise,
      call: (id: string, tool: string, args: unknown) =>
        scriptedTool(peer, threadId, active.id, id, tool, args),
      complete(items: unknown[] = []) {
        peer.emit({
          method: "turn/completed",
          params: {
            threadId,
            turn: { ...active, items, itemsView: "summary", status: "completed" },
          },
        });
      },
    };
  }
  return { ...peer, nextTurn };
}

export async function scriptedTool(
  peer: ReturnType<typeof policyPeer>,
  threadId: string,
  turnId: string,
  id: string,
  tool: string,
  args: unknown,
) {
  emitTool(peer, threadId, turnId, id, tool, args);
  await expect.poll(() => peer.replies.find((reply) => reply.id === id)).toBeDefined();
  const response = peer.replies.find((reply) => reply.id === id);
  if (!response || !("result" in response)) throw new Error("Expected a tool result");
  return response.result;
}
