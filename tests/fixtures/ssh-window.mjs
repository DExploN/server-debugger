export const windowFixture = {
  utilityPath: "/opt/server-debugger-test/window-bin",
  envPath: "/home/tester/fixtures/.env",
  readMarker: "S04_SYNTHETIC_ENV_VALUE",
  effectPath: "/home/tester/fixtures/effect.txt",
  effects: {
    allow: "S04_CONFIRMED_ONCE",
    deny: "S04_CANCELLED_MUST_NOT_WRITE",
    revoke: "S04_REVOKED_MUST_NOT_WRITE",
  },
  sshLog: "/home/tester/fixtures-ssh.log",
};
