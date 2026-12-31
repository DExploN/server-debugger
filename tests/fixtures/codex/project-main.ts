import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";
import { startDesktop } from "../../../src/main/bootstrap";
import { prepareProject } from "../../../src/host/codex/runtime";
import { signedIn, sandbox, turn } from "./policy-peer";

declare const __PROJECT_TEST__: string;

async function prepare() {
  const receipt = JSON.parse(readFileSync(join(__dirname, "preliminary.json"), "utf8"));
  assert.equal(receipt.runId, __PROJECT_TEST__);
  const project = await prepareProject(app.isPackaged, receipt);
  const prepare = project.context.prepare.bind(project.context);
  project.context.prepare = async (current) => {
    const prepared = await prepare(current);
    assert(prepared);
    const { cwd } = prepared;
    const start = prepared.start.bind(prepared);
    prepared.start = () => {
      const connection = start();
      const { transport } = connection;
      const request = transport.request.bind(transport);
      const profile = app.getPath("userData");
      transport.request = async (frame, valid) => {
        const { id, method } = frame;
        if (method === "account/read")
          return {
            id,
            result: existsSync(join(profile, "free"))
              ? { ...signedIn, account: { ...signedIn.account, planType: "free" } }
              : signedIn,
          };
        if (method === "model/list")
          return {
            id,
            result: {
              data: ["fixture", "alternate"].map((model) => {
                const effort = model === "fixture" ? "medium" : "high";
                return {
                  id: model,
                  model,
                  displayName: model,
                  isDefault: model === "alternate",
                  hidden: false,
                  defaultReasoningEffort: effort,
                  supportedReasoningEfforts: [{ reasoningEffort: effort }],
                };
              }),
            },
          };
        if (frame.method === "thread/start") {
          if (existsSync(join(profile, "native"))) {
            const reply = await request(frame, valid);
            if ("error" in reply)
              writeFileSync(join(profile, "refusal"), JSON.stringify(reply.error));
            return reply;
          }
          return {
            id,
            result: {
              cwd,
              thread: { id: "thread", cwd, ephemeral: true },
              approvalPolicy: "never",
              approvalsReviewer: "user",
              sandbox,
              model: frame.params.model,
              modelProvider: "openai",
              activePermissionProfile: { id: "diagnostic", extends: null },
              runtimeWorkspaceRoots: [cwd],
              instructionSources: prepared.policy?.sources,
            },
          };
        }
        if (frame.method === "turn/start") {
          writeFileSync(
            join(profile, "selection"),
            JSON.stringify([frame.params.model, frame.params.effort]),
          );
          return { id, result: { turn: { ...turn, status: "completed" } } };
        }
        return request(frame, valid);
      };
      return connection;
    };
    return prepared;
  };
  return project;
}

startDesktop(prepare, (catalog, session) => {
  Object.assign(globalThis, {
    inspectHostname(previous?: string) {
      const scope = session.scope(session.snapshot().chats[0]!.id);
      const tool = catalog.describe(scope, "hostname");
      return (
        tool && {
          name: tool.name,
          revision: tool.revision,
          current: catalog.actionGuard("hostname", previous ?? tool.revision).current(),
        }
      );
    },
  });
}).catch((error: unknown) => {
  console.error(error);
  app.exit(1);
});
