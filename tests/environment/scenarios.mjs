export const scenarios = {
  sessions: {
    nodes: 2,
    databases: ["postgres"],
    tests: ["tests/integration/sessions.test.ts"],
  },
  reopen: {
    nodes: 2,
    databases: ["postgres"],
    tests: ["tests/integration/reopen.test.ts"],
  },
  environment: { tests: ["tests/integration/environment.test.ts"] },
  "ready-one": { nodes: 1, tests: ["tests/integration/ssh-ready.test.ts"] },
  "ready-two": { nodes: 2, tests: ["tests/integration/ssh-ready.test.ts"] },
  "ssh-trust": { nodes: 1, tests: ["tests/integration/ssh-trust.test.ts"] },
  "ssh-exec": { nodes: 1, tests: ["tests/integration/ssh-exec.test.ts"] },
  tunnel: { nodes: 1, databases: ["postgres"], tests: ["tests/integration/tunnel.test.ts"] },
  "db-postgres": {
    nodes: 1,
    databases: ["postgres"],
    tests: ["tests/integration/database.test.ts"],
  },
  "db-clickhouse": {
    nodes: 1,
    databases: ["clickhouse"],
    tests: ["tests/integration/database.test.ts"],
  },
  "db-locks": {
    nodes: 1,
    databases: ["postgres"],
    tests: ["tests/integration/postgres-locks.test.ts"],
  },
  "db-mysql": { nodes: 1, databases: ["mysql"], tests: ["tests/integration/database.test.ts"] },
  "db-mariadb": { nodes: 1, databases: ["mariadb"], tests: ["tests/integration/database.test.ts"] },
  "db-pair": {
    nodes: 2,
    databases: ["mysql", "mariadb"],
    tests: ["tests/integration/mysql-pair.test.ts"],
  },
  "plugin-stop": { nodes: 1, tests: ["tests/integration/plugin-stop.test.ts"] },
  pipeline: { nodes: 1, tests: ["tests/integration/pipeline.test.ts"] },
  paths: { nodes: 2, tests: ["tests/integration/paths.test.ts"] },
  sftp: { nodes: 2, tests: ["tests/integration/sftp.test.ts"] },
};
