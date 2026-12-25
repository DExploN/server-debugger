export const scenarios = {
  sessions: {
    nodes: 2,
    tests: ["tests/integration/sessions.test.ts"],
  },
  environment: { tests: ["tests/integration/environment.test.ts"] },
  "ready-one": { nodes: 1, tests: ["tests/integration/ssh-ready.test.ts"] },
  "ready-two": { nodes: 2, tests: ["tests/integration/ssh-ready.test.ts"] },
  "ssh-trust": { nodes: 2, tests: ["tests/integration/ssh-trust.test.ts"] },
  "ssh-exec": { nodes: 1, tests: ["tests/integration/ssh-exec.test.ts"] },
  "plugin-stop": { nodes: 1, tests: ["tests/integration/plugin-stop.test.ts"] },
  pipeline: { nodes: 1, tests: ["tests/integration/pipeline.test.ts"] },
  paths: { nodes: 2, tests: ["tests/integration/paths.test.ts"] },
  sftp: { nodes: 2, tests: ["tests/integration/sftp.test.ts"] },
  "ssh-window": { nodes: 2, tests: ["tests/integration/ssh-window.test.mjs"] },
};
