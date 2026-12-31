import { constants } from "node:fs";
import { open, access, realpath, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createConnection, createServer, type Server } from "node:net";
import { once } from "node:events";
import { randomUUID } from "node:crypto";

const clients = ["/usr/bin/ssh", "/usr/bin/scp", "/usr/bin/sftp"];
// The host provides only control addresses and a disposable file. No model input.
export const probeSource = String.raw`
const fs=require("node:fs"),net=require("node:net"),cp=require("node:child_process");
const [file,port,dir,child]=process.argv.slice(1);
async function denied(target){
  return new Promise(resolve=>{
    const socket=net.createConnection(target);
    socket.on("error",error=>resolve(error.code==="EPERM"));
    socket.on("connect",()=>{socket.destroy();resolve(false)});
  });
}
(async()=>{
 const token=fs.readFileSync(file,"utf8");
 try{fs.appendFileSync(file,"x");process.exit(1)}catch(e){if(e.code!=="EROFS")throw e}
 for(const name of ["ssh","scp","sftp"]){
   const result=cp.spawnSync("/usr/bin/"+name,name==="ssh"?["-V"]:[],{stdio:"ignore",timeout:1000});
   if(result.error?.code!=="EACCES")process.exit(2);
 }
 for(const target of [{host:"127.0.0.1",port:Number(port)},dir+"/agent",dir+"/master"])
   if(!await denied(target))process.exit(3);
 console.log(token);
 if(!child)cp.execFileSync(process.execPath,[...process.execArgv,file,port,dir,"child"],{stdio:"inherit"});
})().catch(()=>process.exit(4));
`;

export async function selfCheck(
  cwd: string,
  node: string,
  run: (command: string[]) => Promise<Record<string, unknown>>,
) {
  const servers: Server[] = [];
  const counts = [0, 0, 0];
  await using workspace = await open(cwd, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const root = await mkdtemp("/proc/self/fd/" + workspace.fd + "/.sd-check-");
  let sockets: string | undefined;
  try {
    for (const path of clients) {
      await access(path, constants.X_OK);
      if ((await realpath(path)) !== path) throw new Error("Unexpected OpenSSH installation");
      for (const dir of ["/bin", "/usr/local/bin"]) {
        const other = await realpath(join(dir, basename(path))).catch(
          (error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
          },
        );
        if (other && other !== path) throw new Error("Additional OpenSSH installation");
      }
    }
    sockets = await mkdtemp("/tmp/sd-check-");
    const file = join(root, "control");
    const token = randomUUID();
    await writeFile(file, token, { flag: "wx", mode: 0o600 });
    for (const [index, target] of [
      { host: "127.0.0.1", port: 0 },
      { path: join(sockets, "agent") },
      { path: join(sockets, "master") },
    ].entries()) {
      const server = createServer((socket) => {
        counts[index] = counts[index]! + 1;
        socket.destroy();
      });
      servers.push(server);
      server.listen(target);
      await once(server, "listening", { signal: AbortSignal.timeout(3000) });
      const address = server.address();
      if (!address) throw new Error("Missing control address");
      const connection = createConnection(
        typeof address === "string" ? { path: address } : { host: "127.0.0.1", port: address.port },
      );
      try {
        await once(connection, "close", { signal: AbortSignal.timeout(3000) });
      } finally {
        connection.destroy();
      }
    }
    const tcp = servers[0]!.address();
    if (!tcp || typeof tcp === "string") throw new Error("Missing TCP control");
    const result = await run([
      node,
      "--openssl-config=/dev/null",
      "-e",
      probeSource,
      join(cwd, basename(root), "control"),
      String(tcp.port),
      sockets,
    ]);
    if (
      result.exitCode !== 0 ||
      result.stdout !== token + "\n" + token + "\n" ||
      result.stderr !== "" ||
      (await readFile(file, "utf8")) !== token ||
      counts.some((n) => n !== 1)
    )
      throw new Error("Sandbox self-check failed");
  } finally {
    await Promise.all(
      servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    );
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      sockets && rm(sockets, { recursive: true, force: true }),
    ]);
  }
}
