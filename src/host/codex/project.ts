import { isAbsolute, normalize } from "node:path";
import { isCodexVersion } from "./version.js";

export type ProjectCli = Readonly<{
  binary: string;
  version: string;
  admission?: { sha256: string; version: string; platform: "linux/amd64"; policy: "project-v1" };
}>;

export type ProjectSettings = Readonly<{
  cwd: string;
  revision: string;
  model?: string;
  model_reasoning_effort?: string;
}>;

export function projectLaunch(cli: ProjectCli, settings: ProjectSettings) {
  const { admission, binary, version } = cli;
  const { cwd, revision } = settings;
  if (
    admission?.policy !== "project-v1" ||
    !/^[a-f0-9]{64}$/.test(admission.sha256) ||
    admission.platform !== "linux/amd64" ||
    process.platform !== "linux" ||
    process.arch !== "x64" ||
    admission.version !== version ||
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
