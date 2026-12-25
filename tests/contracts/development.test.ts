import { expect, test } from "vitest";
import { type DevelopmentFiles } from "../../src/application/agent/development";
import { isDraftPath } from "../../src/contracts/draft-path";
import { openAgent, verifyDevelopment } from "../../src/host/codex/isolation";
import { policyPeer, signedIn } from "../fixtures/codex/policy-peer";

test("development paths address only plugin files", () => {
  expect(["src/index.ts", "plugin.json", "tests/contract.json"].every(isDraftPath)).toBe(true);
  expect(
    ["../neighbor/plugin.json", "/home/user/config.toml", "tests/secret.json", "a\\b.ts"].some(
      isDraftPath,
    ),
  ).toBe(false);
});

test("revocation during preparation or policy verification prevents the next Codex effect", async () => {
  const files: DevelopmentFiles = {
    async list() {
      return [];
    },
    async read() {
      throw new Error("DENIED");
    },
    async write() {
      throw new Error("DENIED");
    },
  };
  const peer = policyPeer();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let current = true;
  const opening = openAgent(
    "development",
    {
      async prepare(mode, authorized) {
        entered.resolve();
        await release.promise;
        return peer.context.prepare(mode, authorized);
      },
    },
    undefined,
    files,
    () => current,
  );
  await entered.promise;
  current = false;
  release.resolve();
  await expect(opening).rejects.toMatchObject({ code: "DENIED" });
  expect(peer.spawns).toBe(0);

  current = true;
  const account = Promise.withResolvers<typeof signedIn>();
  const verifyingPeer = policyPeer({ "account/read": account.promise });
  const port = await openAgent(
    "development",
    verifyingPeer.context,
    undefined,
    files,
    () => current,
  );
  const verification = verifyDevelopment(port);
  await expect.poll(() => verifyingPeer.calls).toContain("account/read");
  current = false;
  account.resolve(signedIn);
  await expect(verification).rejects.toMatchObject({ code: "DENIED" });
  expect(verifyingPeer.calls).not.toContain("thread/start");
  expect(verifyingPeer.closed).toBe(1);
});
