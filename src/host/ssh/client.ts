import {
  execFile,
  spawn as spawnProcess,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { constants, readSync } from "node:fs";
import { mkdtemp, open, rm, type FileHandle } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { promisify } from "node:util";
import type { Scope } from "../../application/session";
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
const exec = promisify(execFile);
const statusLost = { status: "unknown", reason: "STATUS_LOST" } as const;
const changedKeyWarning = (target: PinnedTarget) => [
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

/** Close the handle if the prepared command is abandoned before openSsh takes ownership. */
export async function prepareSshDiagnostics(): Promise<FileHandle> {
  const directory = await mkdtemp("/tmp/server-debugger-ssh-log-");
  let channel: FileHandle;
  try {
    const path = join(directory, "diagnostics");
    await exec("/usr/bin/mkfifo", ["-m", "600", "--", path], {
      env: { LANG: "C", LC_ALL: "C" },
      timeout: 5_000,
      killSignal: "SIGKILL",
      maxBuffer: 4096,
    });
    channel = await open(path, constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  try {
    await rm(directory, { recursive: true, force: true });
    return channel;
  } catch (error) {
    await channel.close();
    throw error;
  }
}

function spawnFailure(error: unknown) {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return {
    status: "notStarted",
    code: code === "EACCES" || code === "EPERM" ? "PERMISSION" : "SPAWN",
  } as const;
}

function refusal(diagnostics: Buffer, target: PinnedTarget): SshResult {
  const lines = diagnostics.toString("utf8").split(/\r?\n/);
  if (lines.pop() !== "") return statusLost;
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
  return statusLost;
}

/** Start a host-authorized command with optional approved input. Keep target pinned until settled. */
export function openSsh(
  { target, command, stdin }: SshRequest,
  diagnostics: FileHandle,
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
    (stdin !== undefined && (typeof stdin !== "string" || Buffer.byteLength(stdin) > maxInput))
  ) {
    diagnostics.close().catch(() => {});
    throw new Error("Invalid SSH launch");
  }
  let child: ChildProcess;
  try {
    // OpenSSH reopens the unlinked FIFO through procfs. Remote stderr stays on its own pipe.
    child = spawn(
      target.sshPath,
      [
        ...target.args,
        "-o",
        "ClearAllForwardings=yes",
        "-o",
        "LogLevel=ERROR",
        "-E",
        `/proc/${process.pid}/fd/${diagnostics.fd}`,
        "--",
        target.alias,
        command,
      ],
      {
        shell: false,
        env: target.env,
        stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      },
    );
  } catch (error) {
    return diagnostics.close().then(() => spawnFailure(error));
  }

  let unsubscribe: (() => void) | undefined;
  return new Promise<SshResult>((resolve) => {
    const log = Buffer.alloc(maxDiagnostics + 1);
    let logBytes = 0;
    const outputBudget = { bytes: outputLimit, text: outputLimit };
    let sawStdout = false;
    let exited = false;
    let interrupted: StopReason | undefined;
    let failedLaunch: ReturnType<typeof spawnFailure> | undefined;

    function interrupt(reason: StopReason = "STATUS_LOST") {
      if (interrupted) return;
      interrupted = reason;
      if (!exited) child.kill("SIGKILL");
    }

    function readDiagnostics() {
      try {
        while (logBytes < log.length) {
          const count = readSync(diagnostics.fd, log, logBytes, log.length - logBytes, null);
          if (!count) break;
          logBytes += count;
        }
        if (logBytes > maxDiagnostics) interrupt();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EAGAIN") interrupt();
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
    const timer = setTimeout(() => interrupt("TIMEOUT"), timeoutMs);
    const poll = setInterval(readDiagnostics, 25);
    function onExit() {
      exited = true;
      clearTimeout(timer);
    }

    child.once("exit", onExit);
    child.stdout
      ?.on("data", (chunk: Buffer) => {
        sawStdout ||= chunk.length > 0;
        stdout.collect(chunk);
      })
      .on("error", () => interrupt());
    child.stderr?.on("data", stderr.collect).on("error", () => interrupt());
    child.on("error", (error) => {
      if (child.pid === undefined) failedLaunch ??= spawnFailure(error);
      interrupt();
    });
    child.once("close", (code, signal) => {
      child.off("exit", onExit);
      clearInterval(poll);
      clearTimeout(timer);
      readDiagnostics();
      if (failedLaunch) resolve(failedLaunch);
      else if (interrupted || signal || code === null) {
        resolve(interrupted ? { status: "unknown", reason: interrupted } : statusLost);
      } else if (code === 255) {
        resolve(sawStdout ? statusLost : refusal(log.subarray(0, logBytes), target));
      } else {
        resolve({
          status: "exited",
          code,
          stdout: stdout.finish(),
          stderr: stderr.finish(),
          truncated: stdout.truncated || stderr.truncated,
        });
      }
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
        child.stdin.end(stdin, "utf8");
      }
    }
  }).finally(() => {
    unsubscribe?.();
    return diagnostics.close();
  });
}
