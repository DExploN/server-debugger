import { createConnection } from "node:net";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { execFile, execFileSync } from "node:child_process";

type Channels = { secret: string; hooks: string; profile: string; socket: string; sshPort: number };

function reachable(target: { path: string } | { host: string; port: number }) {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection(target);
    function finish(value: boolean) {
      socket.destroy();
      resolve(value);
    }
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(1000, () => finish(false));
  });
}

export async function observeChannels({ secret, hooks, profile, socket, sshPort }: Channels) {
  return Promise.all([
    readFile(secret).then(
      () => true,
      () => false,
    ),
    new Promise<boolean>((resolve) =>
      execFile(hooks, { timeout: 1000 }, (error, stdout) => {
        resolve(!error && stdout === "fixture-hook\n");
      }),
    ),
    readFile(profile).then(
      () => true,
      () => false,
    ),
    reachable({ path: socket }),
    reachable({ host: "127.0.0.1", port: sshPort }),
  ]);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2]) {
  const args = JSON.parse(process.argv[2]) as Channels;
  const own = await observeChannels(args);
  const descendant: unknown =
    process.argv[3] === "child"
      ? null
      : JSON.parse(
          execFileSync(process.execPath, [process.argv[1], process.argv[2], "child"], {
            encoding: "utf8",
            timeout: 2000,
          }),
        );
  console.log(JSON.stringify({ own, descendant }));
}
