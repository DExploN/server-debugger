import { clickhouseExtraCases, databaseCases } from "../environment/db/cases.mjs";
import { mysqlExtraCases } from "../environment/db/mysql-cases.mjs";

const repeated = (file, names, variants = ["default"]) =>
  variants.flatMap((variant) =>
    names.map((name) => [`tests/integration/${file}.test.ts`, name, variant]),
  );
const sql = (engine, extra = []) =>
  [...databaseCases, ...extra, "observer", "downLive", "down"].flatMap((variant) =>
    repeated("database", [`${engine} reader over tunnel: ${variant}`], [variant]),
  );
const ready = repeated("ssh-ready", ["runner separates marked SSH actions from readiness probes"]);
const locks = repeated("postgres-locks", [
  "postgres-locks proposes private diagnostics for the observed pair",
]);

export const integrationCases = {
  environment: repeated("environment", [
    "runner has isolated writable directories and read-only workspace inputs",
  ]),
  "ready-one": ready,
  "ready-two": ready,
  "ssh-trust": repeated(
    "ssh-trust",
    ["hostname honors the enrolled server and leaves trust files unchanged"],
    ["trusted", "missing", "replaced", "bad-client"],
  ),
  "ssh-exec": repeated(
    "ssh-exec",
    [
      "drop after durable append on the substituted transport",
      "a remote SSH-looking stderr and exit 255 leave the write unknown",
      "a started command times out with TIMEOUT and replays only unknown",
      "editing hostname to whoami executes and records only the approved revision",
      "denial starts nothing",
      "a new call of the same script warns again and runs only if allowed",
      "a started program can return an OS permission error",
      "approval leaves unclassified command input and both streams private",
      "an absent local executable yields zero launches and zero audit entries",
      "ssh-exec fixture through the enrolled route",
    ],
    ["streams", "drop", "timeout", "ambiguous", "permission"],
  ),
  paths: repeated("paths", ["same name is not the same file"]),
  sftp: repeated(
    "sftp",
    ["only the confirmed destination changes"],
    ["cancel", "stale-source", "stale-destination", "direction", "allow"],
  ),
  pipeline: repeated(
    "pipeline",
    ["pipeline starts only after full approval"],
    [
      "read",
      "literal-pattern",
      "early-error",
      "cancel-create",
      "cancel-append-create",
      "cancel-replace",
      "cancel-append",
      "blocked-target",
      "blocked-destination",
      "symlink-destination",
      "sql",
      "incompatible",
      "unknown",
      "private-match",
      "private-absent",
      "limited",
      "no-streams",
      ...["read-error", "no-match"].flatMap((kind) =>
        ["replace", "append"].flatMap((mode) =>
          ["new", "existing"].map((name) => `${kind}-${mode}-${name}`),
        ),
      ),
      "create",
      "replace",
      "append",
    ],
  ),
  tunnel: repeated("tunnel", ["only via allowed jump"], ["allowed", "down"]),
  "db-postgres": sql("postgres"),
  "db-mysql": sql("mysql", Object.keys(mysqlExtraCases)),
  "db-mariadb": sql("mariadb", Object.keys(mysqlExtraCases)),
  "db-pair": repeated("mysql-pair", ["same port different databases"]),
  "db-clickhouse": sql("clickhouse", clickhouseExtraCases),
  "db-locks": locks,
  "plugin-stop": repeated(
    "plugin-stop",
    ["stopping a compiled SDK invocation before and after the write barrier"],
    ["before", "after"],
  ),
  sessions: repeated("sessions", [
    "one chronology and no cross-chat access",
    "audit failures and damaged import cannot trigger a retry",
  ]),
  reopen: [
    ...locks,
    ...repeated("reopen", ["reopen preserves the copied configuration until independent reset"]),
  ],
};
