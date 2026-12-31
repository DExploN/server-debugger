import { binaryDigest } from "../../../src/host/codex/version.js";
import assert from "node:assert/strict";
import {
  projectContext,
  projectInstallation,
  type AgentContext,
} from "../../../src/host/codex/process.js";
import { projectWorkspace } from "../../../src/host/codex/settings.js";
import { CODEX_BINARY } from "../../../src/host/codex/runtime.js";
import {
  decodeRequest,
  projectThreadId,
  type ClientRequest,
} from "../../../src/host/codex/protocol.js";

export async function fixtureProject(
  root: string,
  home: string,
  version: string,
  baseUrl: string,
  codexHome?: string,
  packaged = true,
  expectedDigest?: string,
) {
  const env = {
    HOME: home,
    FIXTURE_ACCESS: "synthetic-mcp-secret",
    SD_PLUGIN_PROJECT: root,
    SD_CODEX_LOCAL: CODEX_BINARY,
    ...(codexHome && { CODEX_HOME: codexHome }),
  };
  const workspace = await projectWorkspace(packaged, root, env);
  const sha256 = expectedDigest ?? (await binaryDigest(CODEX_BINARY));
  const installation = await projectInstallation(
    workspace.cwd,
    { version, sha256, platform: "linux/amd64", policy: "project-v1" },
    env,
  );
  const routing = {
    name: "Fixture",
    base_url: baseUrl,
    wire_api: "responses",
    requires_openai_auth: false,
    request_max_retries: 0,
    stream_max_retries: 0,
  };
  const calls: ClientRequest[] = [];
  let starts = 0;
  const real = projectContext(workspace, {
    ...installation,
    async start(settings, current, overrides = [], names) {
      starts++;
      const child = await installation.start(
        settings,
        current,
        [
          ...overrides,
          'model_provider="fixture"',
          ...Object.entries(routing).map(
            ([k, v]) => "model_providers.fixture." + k + "=" + JSON.stringify(v),
          ),
        ],
        names,
      );
      for (const stream of [child.stdout, child.stderr]) {
        let tail = "";
        stream.on("data", (chunk: Buffer) => {
          const text = tail + chunk.toString();
          assert(!text.includes(env.FIXTURE_ACCESS), "MCP credential in App Server output");
          tail = text.slice(-env.FIXTURE_ACCESS.length);
        });
      }
      return child;
    },
  });
  const context: AgentContext = {
    async prepare(current) {
      const prepared = await real.prepare(current);
      assert(prepared);
      return {
        ...prepared,
        start() {
          const connection = prepared.start();
          const { transport } = connection;
          return {
            ...connection,
            transport: {
              ...transport,
              async request(frame, current) {
                calls.push(frame);
                if (frame.method === "account/read")
                  return {
                    id: frame.id,
                    result: {
                      account: {
                        type: "chatgpt",
                        email: "test@example.test",
                        planType: "plus",
                        workspaceName: null,
                      },
                      requiresOpenaiAuth: true,
                      userId: null,
                      workspaceRouting: null,
                    },
                  };
                const reply = await transport.request(frame, current);
                if ("error" in reply) return reply;
                if (frame.method === "config/read") {
                  const { config, layers } = reply.result as {
                    config: Record<string, unknown>;
                    layers: { config: Record<string, unknown> }[];
                  };
                  const flags = layers[0]?.config;
                  assert(flags);
                  for (const target of [config, flags]) {
                    assert.equal(target.model_provider, "fixture");
                    const providers = target.model_providers as {
                      fixture: Record<string, unknown>;
                    };
                    assert.deepEqual(Object.keys(providers), ["fixture"]);
                    for (const [key, value] of Object.entries(routing))
                      assert.equal(providers.fixture[key], value);
                    target.model_provider = "openai";
                    delete target.model_providers;
                  }
                  config.model_providers = {};
                }
                if (frame.method === "thread/start") {
                  const result = reply.result as Record<string, unknown>;
                  assert.equal(result.modelProvider, "fixture");
                  result.modelProvider = "openai";
                  assert.throws(() => decodeRequest(frame));
                  assert.throws(() =>
                    decodeRequest(
                      { ...frame, params: { ...frame.params, sandbox: "read-only" } },
                      true,
                    ),
                  );
                  assert.throws(() =>
                    projectThreadId(
                      { ...result, activePermissionProfile: null },
                      workspace.cwd,
                      prepared.policy?.sources ?? [],
                    ),
                  );
                  const skills = await transport.request({
                    id: "fixture-skills",
                    method: "skills/list",
                    params: { cwds: [workspace.cwd] },
                  });
                  assert("result" in skills);
                  const listing = JSON.stringify(skills.result);
                  assert(
                    listing.includes("global-check") &&
                      listing.includes("diagnostic-check") &&
                      !listing.includes("parent-check"),
                    listing.slice(0, 500),
                  );
                }
                return reply;
              },
            },
          };
        },
      };
    },
  };
  return {
    context,
    sha256,
    calls,
    get starts() {
      return starts;
    },
  };
}
