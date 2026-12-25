import { randomUUID } from "node:crypto";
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
};

const response = /^([a-f0-9]{64}) (\d+) ([01])\n([A-Za-z0-9+/]*={0,2})$/;

export function createResourcePages() {
  const cursors = new Map<string, Cursor>();
  return {
    open(scope: Scope, request: Request, revision: string, targetId: string) {
      const { continuation, path, mask } = request;
      const selector = JSON.stringify([targetId, revision, path, mask]);
      const cursor = continuation ? cursors.get(continuation) : undefined;
      if (continuation && (cursor?.scope !== scope || cursor.selector !== selector)) {
        throw new Error("SOURCE_CHANGED");
      }
      return {
        args: {
          path,
          stamp: cursor?.stamp ?? "",
          offset: cursor?.offset ?? 0,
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
          const value = data.toString("ascii");
          let entries: unknown;
          try {
            entries = JSON.parse(value);
          } catch {
            return { status: "error" };
          }
          if (!Array.isArray(entries) || (more && entries.length === 0)) return { status: "error" };
          let next: string | undefined;
          if (more && !scope.signal.revoked) {
            const oldest = cursors.keys().next().value;
            if (oldest && cursors.size >= 256) cursors.delete(oldest);
            next = randomUUID();
            cursors.set(next, { scope, selector, route, stamp, offset });
          }
          return {
            status: "ok",
            code: result.code,
            stdout: { value, sources },
            page: { format: "json", end: !more, ...(next && { continuation: next }) },
          };
        },
      };
    },
  };
}
