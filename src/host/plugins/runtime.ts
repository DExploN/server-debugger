import { spawn } from "node:child_process";
import { dirname, isAbsolute, join } from "node:path";
import {
  sdkMessageBytes,
  wasmPageBytes,
  wasmInitialPages,
  type PluginInvocation,
  type PluginInput,
  type PluginLimits,
  type PluginOutput,
  type PluginRunReply,
} from "../../contracts/plugin-runtime";
import type { PluginFailure } from "../../contracts/sdk";
import type { Bundle } from "./build";

interface Artifacts {
  readonly node: string;
  readonly worker: string;
  readonly sandbox: string;
}

const maxima: PluginLimits = {
  bundleBytes: 512 * 1024,
  responseBytes: 64 * 1024,
  memoryBytes: 32 * 1024 * 1024,
  cpuMs: 1000,
  calls: 256,
  parallel: 16,
};

const workerFailures = new Set<string>([
  "RESPONSE_LIMIT",
  "COMPUTE_LIMIT",
  "MEMORY_LIMIT",
  "BUDGET",
  "FAILED",
] satisfies PluginFailure[]);

function validReply(value: unknown): value is PluginRunReply {
  if (typeof value !== "object" || value === null || !("ok" in value)) return false;
  if (value.ok === true) return "stdout" in value && typeof value.stdout === "string";
  return (
    value.ok === false &&
    "code" in value &&
    typeof value.code === "string" &&
    workerFailures.has(value.code)
  );
}

function unavailable(ctx: PluginInvocation): Promise<PluginRunReply> {
  ctx.revoke();
  return Promise.resolve({ ok: false, code: "ISOLATION_UNAVAILABLE" });
}

export function createPluginRuntime({ node, worker, sandbox }: Artifacts) {
  if (![node, worker, sandbox].every(isAbsolute))
    throw new TypeError("Expected absolute paths to trusted runtime artifacts");
  const live = new Map<() => void, Promise<PluginRunReply>>();
  let closed = false;
  return {
    get liveWorkers() {
      return live.size;
    },
    async close() {
      closed = true;
      const workers = [...live];
      for (const [stop] of workers) stop();
      await Promise.all(workers.map(([, done]) => done));
    },
    runPlugin(
      this: void,
      bundle: Bundle,
      ctx: PluginInvocation,
      limits: PluginLimits,
    ): Promise<PluginRunReply> {
      if (closed) return unavailable(ctx);
      const limitKeys = Object.keys(maxima) as (keyof PluginLimits)[];
      const { bundleBytes, responseBytes, memoryBytes, cpuMs, calls, parallel } = limits;
      const profile = Object.freeze({
        bundleBytes,
        responseBytes,
        memoryBytes,
        cpuMs,
        calls,
        parallel,
      });
      const args = Object.freeze({ ...ctx.args });
      const snapshot = { entry: bundle.entry, modules: { ...bundle.modules } };
      if (
        !limitKeys.every(
          (key) =>
            Number.isSafeInteger(profile[key]) && profile[key] > 0 && profile[key] <= maxima[key],
        ) ||
        profile.parallel > profile.calls
      )
        throw new RangeError("Invalid plugin limits");
      if (
        !Object.values(args).every(
          (value) =>
            typeof value === "string" || typeof value === "boolean" || Number.isFinite(value),
        )
      )
        throw new TypeError("Invalid plugin invocation arguments");
      const input = JSON.stringify({ ...snapshot, args, limits: profile });
      const current = ctx.current();
      if (
        !current ||
        Buffer.byteLength(JSON.stringify(snapshot)) > profile.bundleBytes ||
        Buffer.byteLength(JSON.stringify(args)) > sdkMessageBytes
      ) {
        ctx.revoke();
        return Promise.resolve({
          ok: false,
          code: current ? "BUNDLE_LIMIT" : "STOPPED",
        });
      }

      const child = spawn(
        join(dirname(worker), "plugin-launcher"),
        [
          node,
          "--disable-wasm-trap-handler",
          "--max-old-space-size=32",
          `--wasm-max-mem-pages=${wasmInitialPages + Math.ceil(profile.memoryBytes / wasmPageBytes)}`,
          worker,
          sandbox,
          String(profile.memoryBytes),
        ],
        { cwd: dirname(worker), env: {}, stdio: ["pipe", "pipe", "ignore"] },
      );
      let answer: PluginRunReply | undefined;
      let guard: NodeJS.Timeout;
      let usedCalls = 0;
      let pending = 0;
      let started = false;
      let sequence = 0;
      const done = Promise.withResolvers<PluginRunReply>();
      live.set(stop, done.promise);
      arm(5000, "ISOLATION_UNAVAILABLE");
      let unsubscribe: (() => void) | undefined;

      function arm(ms: number, code: Exclude<PluginRunReply, { ok: true }>["code"]) {
        clearTimeout(guard);
        guard = setTimeout(() => finish({ ok: false, code }), ms);
      }

      function stop() {
        finish({ ok: false, code: "STOPPED" });
      }

      function finish(reply: PluginRunReply) {
        if (answer) return;
        answer = reply;
        clearTimeout(guard);
        try {
          try {
            unsubscribe?.();
          } finally {
            ctx.revoke();
          }
        } catch {
          answer = { ok: false, code: "FAILED" };
        } finally {
          child.kill("SIGKILL");
        }
      }

      function send(message: string) {
        child.stdin.write(message + "\n");
      }

      child.stdin.on("error", () => finish({ ok: false, code: "FAILED" }));
      child.stdout.on("error", () => finish({ ok: false, code: "FAILED" }));
      child.on("error", () => finish({ ok: false, code: "ISOLATION_UNAVAILABLE" }));
      child.once("close", () => {
        live.delete(stop);
        finish({ ok: false, code: started ? "FAILED" : "ISOLATION_UNAVAILABLE" });
        done.resolve(answer ?? { ok: false, code: "FAILED" });
      });
      let buffer = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        if (answer) return;
        buffer += chunk;
        // JSON escaping can expand one byte to six bytes.
        if (Buffer.byteLength(buffer) > (sdkMessageBytes + 256) * 6) {
          finish({ ok: false, code: "FAILED" });
          return;
        }
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          try {
            receive(JSON.parse(line) as PluginOutput);
          } catch {
            finish({ ok: false, code: "FAILED" });
          }
        }
      });

      function receive(message: PluginOutput) {
        if (answer) return;
        if (!started && message.kind !== "ready") {
          finish({ ok: false, code: "ISOLATION_UNAVAILABLE" });
          return;
        }
        switch (message.kind) {
          case "ready":
            if (started || message.policy !== "linux-x64-v1") {
              finish({ ok: false, code: started ? "FAILED" : "ISOLATION_UNAVAILABLE" });
              return;
            }
            started = true;
            arm(profile.cpuMs + 1000, "COMPUTE_LIMIT");
            send(input);
            return;
          case "waiting":
            if (pending && message.sequence === sequence) clearTimeout(guard);
            return;
          case "done":
            if (!validReply(message.reply)) {
              finish({ ok: false, code: "FAILED" });
              return;
            }
            if (!message.reply.ok) finish({ ok: false, code: message.reply.code });
            else if (Buffer.byteLength(message.reply.stdout) > profile.responseBytes)
              finish({ ok: false, code: "RESPONSE_LIMIT" });
            else finish({ ok: true, stdout: message.reply.stdout });
            return;
          case "request":
            if (
              typeof message.json !== "string" ||
              message.id !== ++usedCalls ||
              usedCalls > profile.calls ||
              pending >= profile.parallel ||
              Buffer.byteLength(message.json) > sdkMessageBytes
            ) {
              finish({ ok: false, code: "BUDGET" });
              return;
            }
            pending++;
            ctx
              .handleSdk(JSON.parse(message.json) as unknown)
              .then((reply) => {
                pending--;
                if (answer || !reply) return;
                if (Buffer.byteLength(JSON.stringify(reply)) > profile.responseBytes) {
                  finish({ ok: false, code: "RESPONSE_LIMIT" });
                  return;
                }
                arm(profile.cpuMs + 100, "COMPUTE_LIMIT");
                send(
                  JSON.stringify({
                    id: message.id,
                    sequence: ++sequence,
                    reply,
                  } satisfies PluginInput),
                );
              })
              .catch(() => finish({ ok: false, code: "FAILED" }));
            return;
          default:
            finish({ ok: false, code: "FAILED" });
        }
      }
      try {
        unsubscribe = ctx.subscribe(stop);
        if (answer) unsubscribe();
        else if (!ctx.current()) stop();
      } catch {
        finish({ ok: false, code: "FAILED" });
      }
      return done.promise;
    },
  };
}
