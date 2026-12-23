export const scenarios = {
  environment: { tests: ["tests/integration/environment.test.ts"] },
  "ready-one": { nodes: 1, tests: ["tests/integration/ssh-ready.test.ts"] },
  "ready-two": { nodes: 2, tests: ["tests/integration/ssh-ready.test.ts"] },
  "ssh-trust": { nodes: 1, tests: ["tests/integration/ssh-trust.test.ts"] },
  "ssh-exec": { nodes: 1, tests: ["tests/integration/ssh-exec.test.ts"] },
  tunnel: { nodes: 1, postgres: true, tests: ["tests/integration/tunnel.test.ts"] },
  "db-postgres": { nodes: 1, postgres: true, tests: ["tests/integration/database.test.ts"] },
  "db-clickhouse": { nodes: 1, clickhouse: true, tests: ["tests/integration/database.test.ts"] },
  "db-locks": { nodes: 1, postgres: true, tests: ["tests/integration/postgres-locks.test.ts"] },
  pipeline: { nodes: 1, tests: ["tests/integration/pipeline.test.ts"] },
  paths: { nodes: 2, tests: ["tests/integration/paths.test.ts"] },
  sftp: { nodes: 2, tests: ["tests/integration/sftp.test.ts"] },
};
