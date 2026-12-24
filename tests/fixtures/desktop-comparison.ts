import { randomUUID } from "node:crypto";
import type { FileAccess } from "../../src/application/files";
import { compareId, type createCatalog } from "../../src/application/plugins/catalog";
import { createFileTools } from "../../src/application/plugins/invoke";
import type { Session } from "../../src/application/session";
import { createComparisons } from "../../src/main/comparisons";
import { prod, stage } from "./session";

const prodText = "proxy_read_timeout 30s;";
const stageText = "proxy_read_timeout 60s;";
const path = "/etc/nginx/nginx.conf";
const otherPath = "/etc/nginx/nginx  \t\u202e.conf";

export function desktopComparison(
  session: Session,
  catalog: ReturnType<typeof createCatalog>,
  ports: Omit<Parameters<typeof createFileTools>[2], "open" | "id" | "session">,
) {
  const encoder = new TextEncoder();
  const disk = new Map<string, Uint8Array>([
    [prod.id, encoder.encode(prodText)],
    [stage.id, encoder.encode(stageText)],
  ]);
  const reads: string[] = [];
  const writes: string[] = [];
  let failRead: string | undefined;
  let failAudit = false;
  let configured = true;
  const open: FileAccess = async (_scope, refs) => {
    if (refs.some((ref) => ![path, otherPath].includes(ref.path) || !disk.has(ref.serverId)))
      throw new Error("Unexpected fixture path");
    return {
      fingerprint: "fixture-pair",
      release: () => Promise.resolve(),
      async transfer({ action }, operation) {
        if (action.kind !== "sftp" || !operation.current()) return { status: "notSent" };
        const { source, destination } = action;
        const bytes = disk.get(source.targetId);
        if (!bytes) throw new Error("Missing fixture file");
        if (operation.kind === "read") {
          if (source.targetId === failRead) return { status: "error", reason: "PERMISSION" };
          reads.push(source.targetId);
          operation.receive(bytes);
        } else {
          if (!destination) throw new Error("Missing fixture destination");
          const previous = disk.get(destination.targetId);
          if (!previous || !operation.matches(bytes, previous)) return { status: "notSent" };
          writes.push(destination.targetId);
          disk.set(destination.targetId, operation.bytes);
        }
        return { status: "ok" };
      },
    };
  };
  const files = createFileTools(
    catalog,
    () => Promise.resolve({ status: "denied" }),
    {
      ...ports,
      open,
      id: randomUUID,
      session,
      audit: {
        ...ports.audit,
        finish(intent, outcome) {
          if (failAudit && intent.fields.type === "SFTP" && intent.fields.action === "copy")
            return Promise.reject(new Error("Fixture audit error"));
          return ports.audit.finish(intent, outcome);
        },
      },
    },
    () => {},
    (scope, pair, request, tool) => comparisons.offer(scope, pair, request, tool),
  );
  const comparisons: ReturnType<typeof createComparisons> = createComparisons(
    session,
    files,
    randomUUID,
    () => configured,
  );
  return {
    comparisons,
    controls: {
      offer(chatId: string, callId: string, distinctPaths = false) {
        const scope = session.scope(chatId);
        const tool = catalog.describe(scope, compareId);
        if (!tool) throw new Error("Missing compare tool");
        return files.invoke(scope, {
          key: {
            chatId,
            callId,
            sessionId: scope.sessionId,
            profileId: "fixture",
            dialogId: "a",
            turnId: "1",
          },
          toolId: tool.id,
          revision: tool.revision,
          args: {
            from_server_id: prod.id,
            from_path: path,
            to_server_id: stage.id,
            to_path: distinctPaths ? otherPath : path,
          },
        });
      },
      change(server: string, text: string) {
        disk.set(server, encoder.encode(text));
      },
      failRead(server: string) {
        failRead = server;
      },
      removeTool() {
        catalog.remove(compareId);
      },
      failCopyAudit() {
        failAudit = true;
      },
      removeTrustedRoots() {
        configured = false;
      },
      report() {
        const decode = new TextDecoder();
        return {
          reads: [...reads],
          writes: [...writes],
          files: Object.fromEntries(
            [...disk].map(([server, bytes]) => [server, decode.decode(bytes)]),
          ),
        };
      },
    },
  };
}
