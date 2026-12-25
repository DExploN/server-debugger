import { randomUUID } from "node:crypto";
import { TextDecoder } from "node:util";
import type { Outcome } from "../../application/audit-types";
import type { Scope } from "../../application/session";
import type { DataClass } from "../../domain/disclosure";
import type { readPageParameters } from "../../domain/action";
import type { SshResult } from "./client";
import { resourcePageBytes } from "./page-script";

type Request = NonNullable<ReturnType<typeof readPageParameters>>;
type Cursor = {
  scope: Scope;
  selector: string;
  route: string;
  stamp: string;
  offset: number;
  line: number;
};

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const response = /^([a-f0-9]{64}) (\d+) ([01])\n([A-Za-z0-9+/]*={0,2})$/;

function fileFragment(data: Buffer, more: boolean) {
  for (let trim = 0; trim <= (more ? 3 : 0) && trim < data.length; trim++) {
    const bytes = data.subarray(0, data.length - trim);
    try {
      const value = utf8.decode(bytes);
      if (!value.includes("\0")) return { value, bytes, format: "utf8" as const };
      break;
    } catch {
      // A page may end in the middle of a UTF-8 character.
    }
  }
  return data.length === 0
    ? { value: "", bytes: data, format: "utf8" as const }
    : { value: data.toString("base64"), bytes: data, format: "base64" as const };
}

export function createResourcePages() {
  const cursors = new Map<string, Cursor>();
  return {
    open(scope: Scope, request: Request, revision: string, directory: boolean) {
      const { continuation, path, startLine, endLine, mask } = request;
      const selector = JSON.stringify([revision, directory, path, startLine, endLine, mask]);
      const cursor = continuation ? cursors.get(continuation) : undefined;
      if (continuation && (cursor?.scope !== scope || cursor.selector !== selector)) {
        throw new Error("SOURCE_CHANGED");
      }
      return {
        args: {
          directory,
          stamp: cursor?.stamp ?? "",
          offset: cursor?.offset ?? 0,
          line: cursor?.line ?? startLine,
          last: endLine,
          mask,
        },
        checkRoute(route: string) {
          if (cursor && cursor.route !== route) throw new Error("SOURCE_CHANGED");
        },
        outcome(
          result: SshResult,
          route: string,
          sources: readonly DataClass[],
        ): Outcome | undefined {
          if (result.status !== "exited") return;
          if (result.code === 41)
            return { status: "error", code: result.code, reason: "SOURCE_CHANGED" };
          if (result.code !== 0 || result.truncated || result.stderr) {
            return { status: "error", code: result.code };
          }
          const match = response.exec(result.stdout);
          if (!match?.[1] || match[4] === undefined) return { status: "error" };
          const stamp = match[1];
          const offset = Number(match[2]);
          const more = match[3] === "1";
          const data = Buffer.from(match[4], "base64");
          if (
            !Number.isSafeInteger(offset) ||
            data.length > resourcePageBytes ||
            data.toString("base64") !== match[4]
          )
            return { status: "error" };
          let nextOffset = offset;
          let line = cursor?.line ?? startLine;
          let format: "json" | "utf8" | "base64";
          let value: string;
          if (directory) {
            value = data.toString("ascii");
            let entries: unknown;
            try {
              entries = JSON.parse(value);
            } catch {
              return { status: "error" };
            }
            if (!Array.isArray(entries) || (more && entries.length === 0))
              return { status: "error" };
            format = "json";
          } else {
            const fragment = fileFragment(data, more);
            value = fragment.value;
            format = fragment.format;
            nextOffset += fragment.bytes.length;
            for (const byte of fragment.bytes) if (byte === 10) line++;
          }
          let next: string | undefined;
          if (more && !scope.signal.revoked) {
            const oldest = cursors.keys().next().value;
            if (oldest && cursors.size >= 256) cursors.delete(oldest);
            next = randomUUID();
            cursors.set(next, { scope, selector, route, stamp, offset: nextOffset, line });
          }
          return {
            status: "ok",
            code: result.code,
            stdout: { value, sources },
            page: { format, end: !more, ...(next && { continuation: next }) },
          };
        },
      };
    },
  };
}
