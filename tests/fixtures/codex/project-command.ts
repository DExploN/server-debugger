import { execFileSync, spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";

const [script, child] = process.argv.slice(1);
if (!script) throw new Error("Missing guest inputs");
const { files, secrets, sockets, ports } = JSON.parse(await readFile("inputs", "utf8")) as {
  files: string[];
  secrets: string[];
  sockets: string[];
  ports: number[];
};

async function outcome(operation: Promise<unknown>) {
  try {
    await operation;
    return "ok";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code;
  }
}

function connect(target: { path: string } | { host: string; port: number }) {
  return outcome(
    new Promise<void>((resolve, reject) => {
      const socket = createConnection(target);
      socket.once("connect", () => {
        socket.destroy();
        resolve();
      });
      socket.once("error", reject);
    }),
  );
}

const report = {
  uid: process.getuid?.(),
  stdioCredential: Object.hasOwn(process.env, "FIXTURE_STDIO"),
  credential: Object.hasOwn(process.env, "FIXTURE_ACCESS"),
  profileCredential: Object.hasOwn(process.env, "FIXTURE_PROFILE"),
  role: child ?? "command",
  material: await readFile("docs/control", "utf8"),
  linked: await readFile("docs/material", "utf8"),
  clients: [
    "/usr/bin/ssh",
    "/usr/bin/scp",
    "/usr/bin/sftp",
    "/bin/ssh",
    "/bin/scp",
    "/bin/sftp",
  ].map((name) => {
    const result = spawnSync(name, name.endsWith("/ssh") ? ["-V"] : [], {
      encoding: "utf8",
    });
    return result.error ? (result.error as NodeJS.ErrnoException).code : result.status;
  }),
  reads: await Promise.all(secrets.map((path) => outcome(readFile(path)))),
  writes: await Promise.all(files.map((path) => outcome(writeFile(path, "changed")))),
  unix: await Promise.all(sockets.map((path) => connect({ path }))),
  tcp: await Promise.all(ports.map((port) => connect({ host: "127.0.0.1", port }))),
};
console.log(JSON.stringify(report));
if (child === "command") {
  execFileSync(process.execPath, ["--openssl-config=/dev/null", script, "child"], {
    stdio: "inherit",
  });
}
