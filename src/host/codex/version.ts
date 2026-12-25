import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const versionPattern =
  /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export class CodexVersionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CodexVersionError";
  }
}

export function isCodexVersion(value: string) {
  return (
    value.length <= 64 &&
    value.trim() === value &&
    versionPattern.test(value) &&
    !value
      .slice(value.indexOf("-") + 1)
      .split(".")
      .some((part) => /^0[0-9]+$/.test(part))
  );
}

export async function readCodexVersion(binary: string, path = "/usr/bin:/bin") {
  const { stdout } = await exec(binary, ["--version"], {
    cwd: "/",
    env: { PATH: path, HOME: "/nonexistent", CODEX_HOME: "/nonexistent" },
    encoding: "utf8",
    timeout: 3_000,
    killSignal: "SIGKILL",
    maxBuffer: 4096,
  });
  const output = stdout.trim();
  const version = output.slice("codex-cli ".length);
  if (!output.startsWith("codex-cli ") || !isCodexVersion(version))
    throw new Error("Unexpected response to codex --version");
  return version;
}

export async function selectCodexVersion(
  setting = process.env.CODEX_VERSION ?? "auto",
  detect = () => readCodexVersion("codex", process.env.PATH),
) {
  if (setting === "auto") {
    try {
      const version = await detect();
      if (!isCodexVersion(version)) throw new Error("Invalid release from codex --version");
      return version;
    } catch (cause) {
      const reason =
        cause instanceof Error && "code" in cause && cause.code === "ENOENT"
          ? "CLI not found on PATH"
          : "codex --version did not report a valid release";
      throw new CodexVersionError(
        `Cannot determine Codex version (${reason}). Set CODEX_VERSION explicitly.`,
        { cause },
      );
    }
  }
  if (!isCodexVersion(setting))
    throw new CodexVersionError("CODEX_VERSION must be auto or an exact version such as 0.179.0.");
  return setting;
}
