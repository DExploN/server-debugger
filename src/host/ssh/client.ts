import { spawn as spawnProcess, type ChildProcess, type SpawnOptions } from "node:child_process";
import { readSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Scope } from "../../application/session";
import type { BeginTerminal } from "../../application/terminal";
import type { TerminalOutcome, TerminalStream } from "../../contracts/terminal";
import { sshDiagnosticPipe } from "./anonymous";
import type { SshEndpoint } from "./system";
import type { PinnedTarget } from "./target";

export type SshSpawn = (
  file: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;
type StopReason = "TIMEOUT" | "CANCELLED" | "STATUS_LOST";

export interface SshRequest {
  readonly target: PinnedTarget;
  readonly command: string;
  readonly stdin?: string;
  readonly terminal?: BeginTerminal;
}

export type SshResult =
  | { status: "exited"; code: number; stdout: string; stderr: string; truncated: boolean }
  | { status: "refused"; code: "HOST_KEY" | "AUTH" }
  | { status: "notStarted"; code: "SPAWN" | "PERMISSION" | "CANCELLED" }
  | { status: "unknown"; reason: StopReason };

const timeoutMs = 30_000;
const maxInput = 64 * 1024;
const maxOutput = 128 * 1024;
const maxDiagnostics = 16 * 1024;
const statusLost = { status: "unknown", reason: "STATUS_LOST" } as const;
const changedKeyWarning = (target: SshEndpoint) => [
  "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
  "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @",
  "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
  "IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!",
  "Someone could be eavesdropping on you right now (man-in-the-middle attack)!",
  "It is also possible that a host key has just been changed.",
  /^The fingerprint for the [A-Z0-9-]+ key sent by the remote host is$/,
  /^SHA256:[A-Za-z0-9+/]+\.$/,
  "Please contact your system administrator.",
  /^Add correct host key in .+ to get rid of this message\.$/,
  /^Offending [A-Z0-9-]+ key in .+:\d+$/,
  "  remove with:",
  `  ssh-keygen -f "${target.knownHostsFile}" -R "${target.hostKeyAlias}"`,
  /^Host key for \S+ has changed and you have requested strict checking\.$/,
];

/** Close the channels if the prepared command is abandoned before openSsh takes ownership. */
export async function prepareSshDiagnostics(target?: Pick<PinnedTarget, "proxyCommand">) {
  const log = sshDiagnosticPipe();
  let proxy: ReturnType<typeof sshDiagnosticPipe> | undefined;
  let closed = false;
  try {
    if (target?.proxyCommand) proxy = sshDiagnosticPipe();
    if (!statSync(log.path).isFIFO() || (proxy && !statSync(proxy.path).isFIFO()))
      throw new Error("Separate SSH diagnostics are unavailable");
  } catch (error) {
    log.close();
    proxy?.close();
    throw error;
  }
  return {
    get fd() {
      return closed ? -1 : log.reader;
    },
    path: log.path,
    proxy,
    async close() {
      if (closed) return;
      closed = true;
      log.close();
      proxy?.close();
    },
  };
}

function spawnFailure(error: unknown) {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return {
    status: "notStarted",
    code: code === "EACCES" || code === "EPERM" ? "PERMISSION" : "SPAWN",
  } as const;
}

function refusal(diagnostics: string, target: SshEndpoint): SshResult | undefined {
  const lines = diagnostics.split(/\r?\n/);
  if (lines.pop() !== "") return;
  const first = lines[0];
  const last = lines.at(-1);
  const warning = changedKeyWarning(target);
  if (
    last === "Host key verification failed." &&
    (lines.length === 1 ||
      (first !== undefined &&
        lines.length === 2 &&
        /^No [A-Z0-9-]+ host key is known for \S+ and you have requested strict checking\.$/.test(
          first,
        )) ||
      (lines.length === warning.length + 1 &&
        warning.every((expected, index) => {
          const line = lines[index]!;
          return typeof expected === "string" ? expected === line : expected.test(line);
        })))
  ) {
    return { status: "refused", code: "HOST_KEY" };
  }
  const prefix = `${target.user}@${target.hostname}: Permission denied (`;
  if (
    lines.length === 1 &&
    first?.startsWith(prefix) &&
    /^[a-z0-9@._,-]+\)\.$/i.test(first.slice(prefix.length))
  ) {
    return { status: "refused", code: "AUTH" };
  }
}

function observeStream(operation: NonNullable<ReturnType<BeginTerminal>>, stream: TerminalStream) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let bytes = 0;
  let binary = false;
  return (chunk?: Buffer) => {
    if (!chunk && binary) return;
    bytes += chunk?.length ?? 0;
    if (!binary) {
      try {
        if (!chunk?.includes(0)) {
          operation.output(stream, decoder.decode(chunk, { stream: chunk !== undefined }));
          return;
        }
      } catch {
        // Invalid UTF-8 is binary, including an incomplete character at normal EOF.
      }
      binary = true;
    }
    operation.binary(stream, bytes);
  };
}

function terminalOutcome(
  result: SshResult,
  sent: boolean,
  connectionFailed: boolean,
  durationMs: number,
): TerminalOutcome {
  if (result.status === "exited" && sent)
    return {
      status: result.code === 0 ? "ok" : "error",
      delivery: "sent",
      reason: null,
      exitCode: result.code,
      durationMs,
    };
  if (result.status === "refused" || connectionFailed)
    return {
      status: "error",
      delivery: "not-sent",
      reason:
        result.status !== "refused"
          ? "connection"
          : result.code === "AUTH"
            ? "authentication"
            : "host-key",
      exitCode: null,
      durationMs,
    };
  return {
    status: "unknown",
    delivery: sent ? "sent" : "unknown",
    reason:
      result.status !== "unknown"
        ? "io"
        : result.reason === "CANCELLED"
          ? "cancelled"
          : result.reason === "TIMEOUT"
            ? "timeout"
            : "status-lost",
    exitCode: null,
    durationMs,
  };
}

/** Start a host-authorized command with optional approved input. Keep target pinned until settled. */
export function openSsh(
  { target, command, stdin, terminal = target.terminal }: SshRequest,
  diagnostics: Awaited<ReturnType<typeof prepareSshDiagnostics>>,
  spawn: SshSpawn = spawnProcess,
  cancellation?: Scope["signal"],
  outputLimit = maxOutput,
  stderrLimit?: number,
): Promise<SshResult> {
  if (cancellation?.revoked || target.current?.() === false) {
    const code = cancellation?.revoked ? "CANCELLED" : "PERMISSION";
    return diagnostics.close().then(() => ({ status: "notStarted", code }));
  }
  if (
    !isAbsolute(target.sshPath) ||
    diagnostics.fd < 0 ||
    (target.proxyCommand && (diagnostics.proxy?.reader ?? -1) < 0) ||
    (stdin !== undefined && (typeof stdin !== "string" || Buffer.byteLength(stdin) > maxInput))
  ) {
    diagnostics.close().catch(() => {});
    throw new Error("Invalid SSH launch");
  }
  let child: ChildProcess;
  const { proxy } = diagnostics;
  const startedAt = Date.now();
  const began = performance.now();
  try {
    // Request a channel acknowledgement in the private log without enabling general debug output.
    child = spawn(
      target.sshPath,
      [
        ...(terminal ? ["-o", "LogVerbose=clientloop.c:client_status_confirm():*"] : []),
        // OpenSSH prepends exec. Redirect the proxy shell before running its configured command.
        ...(proxy && target.proxyCommand
          ? ["-o", `ProxyCommand=2>${proxy.path} && exec ${target.proxyCommand}`]
          : []),
        ...target.args,
        "-o",
        "ClearAllForwardings=yes",
        "-o",
        "LogLevel=ERROR",
        "-E",
        diagnostics.path,
        "--",
        target.alias,
        command,
      ],
      {
        shell: false,
        // BatchMode does not suppress every OpenSSH prompt, such as a security key PIN.
        detached: true,
        env: { ...target.env, SSH_ASKPASS_REQUIRE: "never" },
        stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      },
    );
  } catch (error) {
    return diagnostics.close().then(() => spawnFailure(error));
  }

  const operation = child.pid === undefined ? undefined : terminal?.("ssh", startedAt);
  let unsubscribe: (() => void) | undefined;
  return new Promise<SshResult>((resolve) => {
    const log = Buffer.alloc(maxDiagnostics + 1);
    let logBytes = 0;
    const outputBudget = { bytes: outputLimit, text: outputLimit };
    let sawStdout = false;
    let exited = false;
    let interrupted: StopReason | undefined;
    let failedLaunch: ReturnType<typeof spawnFailure> | undefined;
    let sent = false;
    let stdinWritten = false;
    let inspected = 0;
    const execAccepted = new RegExp(
      `^debug2: clientloop\\.c:client_status_confirm\\(\\):\\d+ \\(pid=${child.pid}\\): exec request accepted on channel \\d+\\r?$`,
    );

    function recordStdin() {
      if (sent && stdinWritten && stdin !== undefined)
        operation?.stdin(Buffer.from(stdin).toString());
    }

    function recordSent() {
      if (!operation || sent) return;
      sent = true;
      operation.sent({ kind: "ssh", command });
      recordStdin();
    }

    function interrupt(reason: StopReason = "STATUS_LOST") {
      if (interrupted) return;
      interrupted = reason;
      if (!exited) child.kill("SIGKILL");
    }

    function readLog(fd: number, buffer: Buffer, length: number) {
      try {
        while (length < buffer.length) {
          const count = readSync(fd, buffer, length, buffer.length - length, null);
          if (!count) break;
          length += count;
        }
        if (length > maxDiagnostics) interrupt();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EAGAIN") interrupt();
      }
      return length;
    }

    function readDiagnostics() {
      logBytes = readLog(diagnostics.fd, log, logBytes);
      if (operation && !sent) {
        while (inspected < logBytes) {
          const newline = log.subarray(inspected, logBytes).indexOf(10);
          if (newline === -1) break;
          const end = inspected + newline;
          if (execAccepted.test(log.toString("utf8", inspected, end))) recordSent();
          inspected = end + 1;
        }
      }
    }

    function capture(budget: typeof outputBudget) {
      const decoder = new StringDecoder("utf8");
      let text = "";
      let truncated = false;
      return {
        collect: (chunk: Buffer) => {
          if (interrupted) return;
          const retained = Math.min(chunk.length, budget.bytes);
          budget.bytes -= retained;
          if (retained > 0) text += decoder.write(chunk.subarray(0, retained));
          truncated ||= retained < chunk.length;
        },
        get truncated() {
          return truncated;
        },
        finish() {
          // The decoder may be holding the start of a character at the byte limit.
          if (!truncated) text += decoder.end();
          // Replacement characters for malformed input can expand the decoded output.
          if (Buffer.byteLength(text) > budget.text) {
            text = new StringDecoder("utf8").write(Buffer.from(text).subarray(0, budget.text));
            truncated = true;
          }
          budget.text -= Buffer.byteLength(text);
          return text;
        },
      };
    }

    const stdout = capture(outputBudget);
    const stderr = capture(
      stderrLimit === undefined ? outputBudget : { bytes: stderrLimit, text: stderrLimit },
    );
    const journalStdout = operation && observeStream(operation, "stdout");
    const journalStderr = operation && observeStream(operation, "stderr");
    const proxyLog = proxy && Buffer.alloc(maxDiagnostics + 1);
    let proxyBytes = 0;
    function drainProxy() {
      if (proxy && proxyLog) proxyBytes = readLog(proxy.reader, proxyLog, proxyBytes);
    }
    function diagnosedRefusal() {
      const direct = refusal(log.toString("utf8", 0, logBytes), target);
      if (direct || !proxyLog || !proxyBytes) return direct;
      // A failed jump closes the stream seen by every downstream client.
      const text = proxyLog
        .toString("utf8", 0, proxyBytes)
        .replace(
          /^(?:kex_exchange_identification: Connection closed by remote host|Connection closed by UNKNOWN port 65535)\r?\n/gm,
          "",
        );
      for (const hop of target.proxyHops ?? []) {
        const result = refusal(text, hop);
        if (result) return result;
      }
    }

    const timer = setTimeout(() => interrupt("TIMEOUT"), timeoutMs);
    const poll = setInterval(() => {
      readDiagnostics();
      drainProxy();
    }, 25);
    function onExit() {
      exited = true;
      clearTimeout(timer);
    }

    child.once("exit", onExit);
    child.stdout
      ?.on("data", (chunk: Buffer) => {
        sawStdout ||= chunk.length > 0;
        if (operation && chunk.length) {
          recordSent();
          journalStdout?.(chunk);
        }
        drainProxy();
        stdout.collect(chunk);
      })
      .on("error", () => interrupt());
    child.stderr
      ?.on("data", (chunk: Buffer) => {
        if (operation && !sent) readDiagnostics();
        if (sent) journalStderr?.(chunk);
        drainProxy();
        stderr.collect(chunk);
      })
      .on("error", () => interrupt());
    child.on("error", (error) => {
      if (child.pid === undefined) failedLaunch ??= spawnFailure(error);
      interrupt();
    });
    child.once("close", (code, signal) => {
      child.off("exit", onExit);
      clearInterval(poll);
      clearTimeout(timer);
      readDiagnostics();
      drainProxy();
      let result: SshResult;
      if (failedLaunch) result = failedLaunch;
      else if (interrupted || signal || code === null)
        result = interrupted ? { status: "unknown", reason: interrupted } : statusLost;
      else if (code === 255)
        result = sawStdout || sent ? statusLost : (diagnosedRefusal() ?? statusLost);
      else {
        result = {
          status: "exited",
          code,
          stdout: stdout.finish(),
          stderr: stderr.finish(),
          truncated: stdout.truncated || stderr.truncated,
        };
      }
      if (operation) {
        if (sent && !interrupted && !signal) {
          journalStdout?.();
          journalStderr?.();
        }
        const connectionFailed =
          !sent &&
          !interrupted &&
          code === 255 &&
          /^ssh: (?:connect to host \S+ port \d+: [^\r\n]+|Could not resolve hostname \S+: [^\r\n]+)\r?\n$/.test(
            log.toString("utf8", 0, logBytes),
          );
        operation.finish(
          terminalOutcome(result, sent, connectionFailed, Math.floor(performance.now() - began)),
        );
      }
      resolve(result);
    });
    unsubscribe = cancellation?.subscribe(() => {
      if (!exited) interrupt("CANCELLED");
    });
    if (stdin !== undefined && !interrupted) {
      if (!child.stdin) interrupt();
      else {
        child.stdin.on("error", (error: NodeJS.ErrnoException) => {
          if (error.code !== "EPIPE") interrupt();
        });
        child.stdin.end(stdin, "utf8", (error?: Error | null) => {
          stdinWritten = !error && child.stdin?.writableFinished === true;
          recordStdin();
        });
      }
    }
  }).finally(() => {
    unsubscribe?.();
    return diagnostics.close();
  });
}
