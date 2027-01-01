import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";
import { startDesktop } from "../../../src/main/bootstrap";
import { prepareProject } from "../../../src/host/codex/runtime";
import { emitTool, policyPeer, signedIn, sandbox, turn } from "./policy-peer";

let catRevision: () => string | undefined;

async function prepare(...args: Parameters<typeof prepareProject>) {
  const project = await prepareProject(...args);
  const prepare = project.context.prepare.bind(project.context);
  project.context.prepare = async (current) => {
    const prepared = await prepare(current);
    assert(prepared);
    const { cwd } = prepared;
    const profile = app.getPath("userData");
    const route = join(profile, "provider-url");
    const provider = existsSync(route) ? readFileSync(route, "utf8") : undefined;
    const peer = provider || existsSync(join(profile, "ssh")) ? policyPeer() : undefined;
    let sequence = 0;
    let active = turn;
    let thread = {};
    const clarifications: unknown[] = [];
    async function respond(input: unknown[]) {
      assert(peer && provider && /^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(provider));
      const response = await fetch(provider + "/responses", {
        method: "POST",
        body: JSON.stringify({ ...thread, input, client_metadata: { thread_id: "thread" } }),
      });
      const line = (await response.text())
        .split("\n")
        .findLast((line) => line.startsWith("data: "));
      assert(line);
      const {
        response: {
          output: [item],
        },
      } = JSON.parse(line.slice(6));
      if (item.type === "function_call") {
        emitTool(peer, "thread", active.id, item.call_id, item.name, JSON.parse(item.arguments));
      } else {
        const message = { type: "agentMessage", id: item.id, text: item.content[0].text };
        peer.emit({
          method: "turn/completed",
          params: {
            threadId: "thread",
            turn: { ...active, status: "completed", items: [message] },
          },
        });
      }
    }
    const simulated = (await peer?.context.prepare())?.start().transport;
    const start = prepared.start.bind(prepared);
    prepared.start = () => {
      const connection = start();
      const { transport } = connection;
      const request = transport.request.bind(transport);
      if (peer && simulated) {
        transport.onFrame = simulated.onFrame.bind(simulated);
        transport.requestSignal = simulated.requestSignal.bind(simulated);
        transport.respond = (...args) => {
          simulated.respond(...args);
          if (provider) {
            const reply = peer.replies.at(-1);
            assert(reply && "result" in reply);
            const { contentItems } = reply.result as { contentItems: unknown[] };
            respond([
              { type: "function_call_output", output: contentItems },
              ...clarifications.splice(0),
            ]).catch(() => transport.close());
            return;
          }
          writeFileSync(join(profile, "tool-reply"), JSON.stringify(peer.replies));
          peer.emit({
            method: "turn/completed",
            params: { threadId: "thread", turn: { ...turn, status: "completed" } },
          });
        };
      }
      transport.request = async (frame, valid) => {
        const { id, method } = frame;
        if (frame.method === "command/exec") {
          const token = readFileSync(frame.params.command[4]!, "utf8");
          const count = join(profile, "checks");
          writeFileSync(count, "x", { flag: "a" });
          if (existsSync(join(profile, "hold"))) {
            writeFileSync(join(profile, "probe-sockets"), frame.params.command[6]!);
            await transport.closed;
          }
          return {
            id,
            result: {
              exitCode: 0,
              stdout: existsSync(join(profile, "incomplete")) ? "" : token + "\n" + token + "\n",
              stderr: "",
            },
          };
        }
        if (method === "account/read")
          return {
            id,
            result: existsSync(join(profile, "signed-out"))
              ? { ...signedIn, account: null }
              : existsSync(join(profile, "free"))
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
          thread = { ...frame.params, tools: frame.params.dynamicTools };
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
              instructionSources: prepared.policy.sources,
            },
          };
        }
        if (frame.method === "turn/steer" && provider) {
          assert.equal(frame.params.threadId, "thread");
          assert.equal(frame.params.expectedTurnId, active.id);
          assert(valid?.());
          // The pending tool reply carries the clarification to the next provider request.
          clarifications.push({ role: "user", content: frame.params.input });
          return { id, result: { turnId: active.id } };
        }
        if (frame.method === "turn/start") {
          assert(valid?.());
          writeFileSync(
            join(profile, "selection"),
            JSON.stringify([frame.params.model, frame.params.effort]),
          );
          if (provider && peer) {
            active = { ...turn, id: "turn-" + ++sequence };
            peer.emit({ method: "turn/started", params: { threadId: "thread", turn: active } });
            respond([{ role: "user", content: frame.params.input }]).catch(() => transport.close());
            return { id, result: { turn: active } };
          }
          if (peer) {
            peer.emit({ method: "turn/started", params: { threadId: "thread", turn } });
            emitTool(peer, "thread", turn.id, "read", "execute_tool", {
              toolId: "cat",
              revision: catRevision(),
              args: { target: "test-prod", args: [readFileSync(join(profile, "ssh"), "utf8")] },
            });
            return { id, result: { turn } };
          }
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
  catRevision = () =>
    catalog.describe(session.scope(session.snapshot().chats[0]!.id), "cat")?.revision;
  Object.assign(globalThis, {
    inspectPlugin(id: string, previous?: string) {
      const scope = session.scope(session.snapshot().chats[0]!.id);
      const tool = catalog.describe(scope, id);
      return (
        tool && {
          name: tool.name,
          revision: tool.revision,
          current: catalog.actionGuard(id, previous ?? tool.revision).current(),
        }
      );
    },
  });
}).catch((error: unknown) => {
  console.error(error);
  app.exit(1);
});
