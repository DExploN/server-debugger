import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createDevelopment, type DevelopmentFiles } from "../../src/application/agent/development";
import { createCatalog } from "../../src/application/plugins/catalog";
import { createResults } from "../../src/application/results";
import { isDraftPath } from "../../src/contracts/draft-path";
import { parseManifest } from "../../src/contracts/plugin";
import { openAgent, verifyDevelopment, verifyDiagnostic } from "../../src/host/codex/isolation";
import { createPluginWorkspace } from "../../src/host/plugins/workspace";
import { scriptedThread, scriptedTool } from "../fixtures/codex/scripted-turn";
import { policyPeer, signedIn } from "../fixtures/codex/policy-peer";
import { draftHandoff } from "../fixtures/draft-handoff";
import { version, versionDirectory } from "../fixtures/plugins/versions";

test("development paths address only plugin files", () => {
  expect(["src/index.ts", "plugin.json", "tests/contract.json"].every(isDraftPath)).toBe(true);
  expect(
    ["../neighbor/plugin.json", "/home/user/config.toml", "tests/secret.json", "a\\b.ts"].some(
      isDraftPath,
    ),
  ).toBe(false);
});

test("handoff only approved context", async ({ onTestFinished }) => {
  const project = await versionDirectory();
  onTestFinished(project.close);
  await project.install(version(1));
  const workspace = createPluginWorkspace({
    projectRoot: project.root,
    stateRoot: project.root,
    catalog: createCatalog(parseManifest),
    installer: "/unused",
    beginInstall: () => () => {},
  });
  const { develop, ssh, secret, start, session, scope } = await draftHandoff(workspace.openDraft);
  const privateRow = "sensitive-private-table";
  const privateProfile = "sensitive-personal-profile";
  const profilePath = join(project.root, "personal.ts");
  await writeFile(profilePath, privateProfile);
  const results = createResults(session);
  const result = results.save(
    scope,
    {
      columns: [{ id: 0, heading: "private" }],
      rows: [{ id: 0, cells: [{ value: privateRow, sources: ["private"] }] }],
    },
    "private",
  );

  const sshInput = await develop("edited-ssh", ssh("hostname"), ssh("whoami"));
  const secondInput = await develop("second-ssh", ssh(`echo ${secret}`), ssh("/usr/bin/hostname"));
  expect([sshInput.source, secondInput.source]).toEqual(["whoami", "/usr/bin/hostname"]);
  const sshPeer = scriptedThread("ssh-dev");
  const secondPeer = scriptedThread("second-dev");
  const peers = [sshPeer, secondPeer];
  const open = vi.fn(async (files: DevelopmentFiles, current: () => boolean) => {
    const peer = peers[open.mock.calls.length - 1]!;
    const port = await openAgent("development", peer.context, undefined, files, current);
    onTestFinished(port.close);
    await expect(verifyDiagnostic(port)).rejects.toMatchObject({ code: "DENIED" });
    return verifyDevelopment(port);
  });
  const development = createDevelopment(workspace, open, () => () => {});
  const projectHash = createHash("sha256").update(project.root).digest("hex");
  const recordPath = join(project.root, "plugin-drafts", projectHash, sshInput.id);
  const saved = await readFile(recordPath, "utf8");
  const record = JSON.parse(saved) as { draft: { source: string }; base: unknown; files: unknown };
  const corrupted = "sensitive-corrupted-source";
  await writeFile(
    recordPath,
    JSON.stringify({ ...record, draft: { ...record.draft, source: corrupted } }),
  );
  await expect(development.startDevelopment(sshInput.id)).rejects.toThrow("INVALID");
  await expect(development.requestChange(sshInput.id, "Try restored context")).rejects.toThrow(
    "DENIED",
  );
  expect(open).not.toHaveBeenCalled();
  for (const patch of [{ base: "not-a-revision" }, { files: { "index.ts": 42 } }]) {
    await writeFile(recordPath, JSON.stringify({ ...record, ...patch }));
    await expect(development.startDevelopment(sshInput.id)).rejects.toThrow("INVALID");
  }
  await writeFile(recordPath, JSON.stringify({ ...record, files: { "filter.test.ts": "legacy" } }));
  const first = await development.startDevelopment(sshInput.id);
  const second = await development.startDevelopment(secondInput.id);
  expect(first.threadId).not.toBe(second.threadId);
  expect(await development.startDevelopment(sshInput.id)).toEqual(first);
  expect(open).toHaveBeenCalledTimes(2);

  const sshTurn = sshPeer.nextTurn((turnId) => {
    sshPeer.emit({
      method: "item/completed",
      params: {
        threadId: first.threadId,
        turnId,
        item: {
          type: "userMessage",
          id: "operator",
          content: [{ type: "text", text: "wire envelope" }],
        },
      },
    });
    sshPeer.emit({
      method: "item/completed",
      params: {
        threadId: first.threadId,
        turnId: "other-turn",
        item: { type: "agentMessage", id: "other", text: "foreign event" },
      },
    });
  });
  const sshChange = development.requestChange(sshInput.id, "Add command checks");
  await sshTurn.started;
  expect(await sshTurn.call("first-read", "list_draft_files", {})).toMatchObject({ success: true });
  expect(
    await sshTurn.call("profile", "read_draft_file", { path: profilePath, offset: 0 }),
  ).toMatchObject({ success: false });
  expect(
    await sshTurn.call("sibling", "write_draft_file", {
      path: "../second-ssh/index.ts",
      text: secret,
    }),
  ).toMatchObject({ success: false });
  expect(await sshTurn.call("diagnose", "execute_tool", {})).toMatchObject({ success: false });
  expect(
    await scriptedTool(sshPeer, second.threadId, "turn-1", "foreign-thread", "write_draft_file", {
      path: "index.ts",
      text: secret,
    }),
  ).toMatchObject({ success: false });
  expect(
    await sshTurn.call("ssh-write", "write_draft_file", {
      path: "index.ts",
      text: "export default () => 'ssh';",
    }),
  ).toMatchObject({ success: true });
  expect(
    await sshTurn.call("forbidden-extension", "write_draft_file", {
      path: "filter.test.ts",
      text: "",
    }),
  ).toMatchObject({ success: false });
  expect(
    await sshTurn.call("delete-legacy-file", "delete_draft_file", { path: "filter.test.ts" }),
  ).toMatchObject({ success: true });
  expect(
    await sshTurn.call("unused-file", "write_draft_file", { path: "unused.ts", text: "" }),
  ).toMatchObject({ success: true });
  expect(
    await sshTurn.call("delete-unused-file", "delete_draft_file", { path: "unused.ts" }),
  ).toMatchObject({ success: true });
  const final = { type: "agentMessage", id: "assistant", text: "Updated checks" };
  sshPeer.emit({
    method: "item/completed",
    params: { threadId: first.threadId, turnId: "turn-1", item: final },
  });
  sshTurn.complete([final]);
  await sshChange;

  const secondTurn = secondPeer.nextTurn();
  const secondChange = development.requestChange(secondInput.id, "Add hostname checks");
  await secondTurn.started;
  expect(
    await secondTurn.call("second-read", "read_draft_file", { path: "index.ts", offset: 0 }),
  ).toMatchObject({ success: false });
  secondTurn.complete();
  await secondChange;
  const reopened = await development.startDevelopment(sshInput.id);
  expect(reopened.threadId).toBe(first.threadId);
  expect(reopened.turns).toEqual([
    {
      id: "turn-1",
      status: "completed",
      messages: [
        { id: "operator", role: "user", text: "Add command checks", complete: true },
        { id: "assistant", role: "assistant", text: "Updated checks", complete: true },
      ],
    },
  ]);

  const [sshDraft, secondDraft] = await Promise.all([
    workspace.readDraft(sshInput.id),
    workspace.readDraft(secondInput.id),
  ]);
  expect(sshDraft?.files["index.ts"]).toContain("'ssh'");
  expect(Object.keys(sshDraft?.files ?? {})).toEqual(["index.ts"]);
  expect(secondDraft?.files).toEqual({});
  expect(await readFile(profilePath, "utf8")).toBe(privateProfile);
  expect(results.read(scope, result, { kind: "agent" })).toMatchObject({ mode: "private" });
  const messages = JSON.stringify({
    approved: [sshInput, secondInput],
    wire: peers.map(({ requests, replies }) => ({ requests, replies })),
    drafts: [sshDraft, secondDraft],
    reopened,
  });
  expect(messages).toContain("whoami");
  expect(messages).toContain("/usr/bin/hostname");
  expect(
    [secret, privateRow, privateProfile, profilePath, corrupted].filter((value) =>
      messages.includes(value),
    ),
  ).toEqual([]);
  expect(start).not.toHaveBeenCalled();
  for (const { requests } of peers) {
    const request = requests.find(({ method }) => method === "thread/start");
    expect(request?.params).toMatchObject({
      dynamicTools: [
        { name: "list_draft_files" },
        { name: "read_draft_file" },
        { name: "write_draft_file" },
        { name: "delete_draft_file" },
      ],
      baseInstructions: expect.stringContaining("@server-debugger/sdk"),
    });
  }
  expect(sshPeer.requests.find(({ method }) => method === "turn/start")?.params).toMatchObject({
    input: [
      {
        text: JSON.stringify({
          task: "Add command checks",
          pluginId: sshInput.id,
          approvedSource: "whoami",
        }),
      },
    ],
  });
  expect(secondPeer.requests.find(({ method }) => method === "turn/start")?.params).toMatchObject({
    input: [
      {
        text: JSON.stringify({
          task: "Add hostname checks",
          pluginId: secondInput.id,
          approvedSource: "/usr/bin/hostname",
        }),
      },
    ],
  });
});
import { createHash } from "node:crypto";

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
