import { isAbsolute, normalize } from "node:path";
import { isCodexVersion } from "./version.js";

export type ProjectCli = Readonly<{
  binary: string;
  version: string;
}>;

export type ProjectSettings = Readonly<{
  cwd: string;
  revision: string;
  model?: string;
  model_reasoning_effort?: string;
}>;

export function projectLaunch(cli: ProjectCli, settings: ProjectSettings) {
  const { binary, version } = cli;
  const { cwd, revision } = settings;
  if (
    process.platform !== "linux" ||
    process.arch !== "x64" ||
    !isCodexVersion(version) ||
    !isAbsolute(binary) ||
    normalize(cwd) !== cwd ||
    !cwd.startsWith("/") ||
    !cwd.endsWith("/workspace") ||
    !revision
  ) {
    throw new Error("Unverified Codex project launch");
  }
  return { binary, cwd, args: ["-c", "project_root_markers=[]", "app-server"] };
}
