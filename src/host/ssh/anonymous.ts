import { closeSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

interface NativeSsh {
  snapshot(bytes: Buffer): number;
  channel(): [reader: number, writer: number];
}

let native: NativeSsh | undefined;
function resources(): NativeSsh {
  if (native) return native;
  try {
    const directory =
      typeof __dirname !== "undefined" && __dirname.endsWith("/dist/main")
        ? resolve(__dirname, "../workers")
        : resolve(process.env.SD_OUT ?? ".", "dist/workers");
    return (native = createRequire(join(directory, "ssh-io.node"))(
      join(directory, "ssh-io.node"),
    ) as NativeSsh);
  } catch {
    throw new Error("Anonymous SSH resources are unavailable");
  }
}

export const sshFdPath = (fd: number) => `/proc/${process.pid}/fd/${fd}`;

export function pinSshInput(bytes: Buffer, handles: number[]): string {
  const fd = resources().snapshot(bytes);
  handles.push(fd);
  return sshFdPath(fd);
}

export function closeSshInputs(handles: number[]) {
  for (const fd of handles.splice(0)) closeSync(fd);
}

export function sshDiagnosticPipe() {
  const [reader, writer] = resources().channel();
  return { reader, path: sshFdPath(writer), close: () => closeSshInputs([reader, writer]) };
}
