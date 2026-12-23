const service = "postgres";
const data = "/tmp/sd-postgres-data";
const port = 5432;

export async function checkPostgres(run) {
  const value = await run.exec(service, [
    "psql",
    "-XAt",
    "-v",
    "ON_ERROR_STOP=1",
    "-h",
    "/tmp",
    "-d",
    "postgres",
    "-c",
    "SELECT 1",
  ]);
  if (value.trim() !== "1") throw new Error("PostgreSQL control query failed");
}

async function reachable(run, source, host, port) {
  const output = await run.exec(source, [
    "/bin/bash",
    "-ec",
    'if timeout 2 /bin/bash -c \'exec 3<>"/dev/tcp/$1/$2"\' sh "$1" "$2"; then echo yes; else echo no; fi',
    "sh",
    host,
    String(port),
  ]);
  return output.trim() === "yes";
}

export async function preparePostgres(run, ip) {
  await run.exec(service, [
    "initdb",
    "-D",
    data,
    "--no-sync",
    "--auth-local=trust",
    "--auth-host=scram-sha-256",
  ]);
  await run.exec(service, [
    "pg_ctl",
    "-D",
    data,
    "-w",
    "-t",
    "10",
    "-l",
    "/tmp/sd-postgres.log",
    "-o",
    "-h 0.0.0.0 -k /tmp -p 5432",
    "start",
  ]);
  await checkPostgres(run);
  const directFromServer = await reachable(run, "server-1", ip, port);
  const runnerControl = await reachable(run, "test-runner", "server-1", 2222);
  const directFromRunner = await reachable(run, "test-runner", ip, port);
  const canReachControlFromServer = await reachable(run, "server-1", "127.0.0.1", 2222);
  if (!directFromServer || !runnerControl || directFromRunner || !canReachControlFromServer) {
    throw new Error("Unexpected PostgreSQL or control route");
  }
}

export async function stopPostgres(run, ip) {
  await checkPostgres(run);
  await run.exec(service, ["pg_ctl", "-D", data, "-w", "-t", "10", "-m", "fast", "stop"]);
  if (await reachable(run, "server-1", ip, port)) {
    throw new Error("Stopped PostgreSQL still accepts TCP connections");
  }
}
