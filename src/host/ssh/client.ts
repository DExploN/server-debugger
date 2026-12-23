import {
  execFile,
  spawn as spawnProcess,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { constants, readSync } from "node:fs";
import { mkdtemp, open, rm, type FileHandle } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { Scope } from "../../application/session";
import type { PinnedTarget } from "./target";

type Spawn = (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export type SshResult =
  | { status: "exited"; code: number; stdout: string; stderr: string }
  | { status: "refused"; code: "HOST_KEY" | "AUTH" }
  | { status: "notStarted" }
  | { status: "unknown" };

const timeoutMs = 30_000;
const maxOutput = 128 * 1024;
const maxDiagnostics = 16 * 1024;
const exec = promisify(execFile);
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

function refusal(diagnostics: Buffer, target: PinnedTarget): SshResult {
  const lines = diagnostics.toString("utf8").split(/\r?\n/);
  if (lines.pop() !== "") return { status: "unknown" };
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
  return { status: "unknown" };
}

/** Start a fixed host-owned command. The caller holds target until the promise settles. */
export function openSsh(
  target: PinnedTarget,
  command: string,
  diagnostics: FileHandle,
  spawn: Spawn = spawnProcess,
  cancellation?: Scope["signal"],
): Promise<SshResult> {
  let child: ChildProcess;
  try {
    if (cancellation?.revoked || !isAbsolute(target.sshPath) || diagnostics.fd < 0) {
      throw new Error("Invalid SSH launch");
    }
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
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (error) {
    diagnostics.close().catch(() => {});
    throw error;
  }

  let unsubscribe: (() => void) | undefined;
  return new Promise<SshResult>((resolve) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const log = Buffer.alloc(maxDiagnostics + 1);
    let logBytes = 0;
    let outputBytes = 0;
    let interrupted = false;
    let spawnFailed = false;

    function interrupt() {
      if (interrupted) return;
      interrupted = true;
      child.kill("SIGKILL");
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

    function collect(chunks: Buffer[], chunk: Buffer) {
      if (interrupted) return;
      outputBytes += chunk.length;
      if (outputBytes > maxOutput) interrupt();
      else chunks.push(chunk);
    }

    const timer = setTimeout(interrupt, timeoutMs);
    const poll = setInterval(readDiagnostics, 25);
    child.stdout?.on("data", (chunk: Buffer) => collect(stdout, chunk)).on("error", interrupt);
    child.stderr?.on("data", (chunk: Buffer) => collect(stderr, chunk)).on("error", interrupt);
    child.on("error", () => {
      spawnFailed = child.pid === undefined;
      interrupt();
    });
    child.once("close", (code, signal) => {
      clearInterval(poll);
      clearTimeout(timer);
      readDiagnostics();
      if (spawnFailed) resolve({ status: "notStarted" });
      else if (interrupted || signal || code === null) resolve({ status: "unknown" });
      else if (code === 255) {
        resolve(
          stdout.length === 0 ? refusal(log.subarray(0, logBytes), target) : { status: "unknown" },
        );
      } else {
        resolve({
          status: "exited",
          code,
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8"),
        });
      }
    });
    unsubscribe = cancellation?.subscribe(interrupt);
  }).finally(() => {
    unsubscribe?.();
    return diagnostics.close();
  });
}
