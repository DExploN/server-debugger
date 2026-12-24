import { createTransport } from "../../../src/host/codex/transport";
import { createPeer, initialize, initializeReply } from "./peer";

export const threadId = "thread";
export const turnId = "turn";

export async function toolPeer(timeout = 10_000) {
  const peer = createPeer();
  const transport = createTransport(peer.io, {
    maxFrameBytes: 65_536,
    maxIncomingFrames: 16,
    maxOutgoingFrames: 16,
    requestTimeoutMs: timeout,
  });
  const ready = transport.request(initialize);
  peer.send(initializeReply);
  await ready;

  const send = (frame: object) => peer.sendFrame(frame);
  return {
    transport,
    send,
    close: () => peer.dispose(),
    holdWrites: () => peer.holdWrites(),
    releaseWrites: () => peer.releaseWrites(),
    replies: () => peer.frames().slice(2),
    call(id: string | number, tool: string, args: unknown, extra = {}) {
      send({
        id,
        method: "item/tool/call",
        params: {
          threadId,
          turnId,
          callId: "call",
          namespace: null,
          tool,
          arguments: args,
          ...extra,
        },
      });
    },
    item(tool: string, args: unknown, extra = {}) {
      send({
        method: "item/started",
        params: {
          threadId,
          turnId,
          item: {
            type: "dynamicToolCall",
            id: "call",
            namespace: null,
            tool,
            arguments: args,
            status: "inProgress",
            ...extra,
          },
        },
      });
    },
    withdraw(requestId: string | number) {
      send({ method: "serverRequest/resolved", params: { threadId, requestId } });
    },
  };
}
