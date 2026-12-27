import type { SdkCapability } from "../../contracts/sdk";
import { createSdk, type SdkPorts } from "../plugins/sdk";
import { matchesToolInput } from "../plugins/sdk-input";
import type { createCatalog } from "../plugins/catalog";
import { compareId, sshExecId } from "../plugins/catalog";
import { createResults } from "../results";
import type { Session } from "../session";
import { pipelineId, pipelineRevision } from "../../domain/pipeline";
import { createCommandTurn } from "./command-turn";
import type { Binding, DiagnosticCatalog } from "./tools";

function stageInput(toolId: string, argumentsSchema: Record<string, object>) {
  return {
    type: "object",
    required: ["toolId", "revision", ...Object.keys(argumentsSchema)],
    additionalProperties: false,
    properties: { toolId: { const: toolId }, revision: { type: "string" }, ...argumentsSchema },
  };
}

const lines = { type: "integer", minimum: 1, maximum: 1000 };
const pipeline = {
  id: pipelineId,
  name: "Read pipeline",
  description:
    "Read a file on one selected SSH target with cat followed by head, grep, sort or tail. Use the current revision of each stage.",
  revision: pipelineRevision,
  input: {
    type: "object" as const,
    required: ["target", "stages"],
    additionalProperties: false,
    properties: {
      target: { type: "string", minLength: 1, maxLength: 128 },
      stages: {
        type: "array",
        minItems: 2,
        maxItems: 8,
        prefixItems: [stageInput("cat", { path: { type: "string" } })],
        items: {
          oneOf: [
            stageInput("head", { lines }),
            stageInput("grep", { pattern: { type: "string" } }),
            stageInput("sort", { reverse: { type: "boolean" }, unique: { type: "boolean" } }),
            stageInput("tail", { lines }),
          ],
        },
      },
    },
  },
};

export function createDiagnosticCatalog({
  session,
  catalog,
  invokeTool,
  run,
  forms,
}: {
  session: Session;
  catalog: ReturnType<typeof createCatalog>;
  invokeTool: SdkPorts["invokeTool"];
  run?: SdkPorts["run"];
  forms?: SdkPorts["forms"];
}): DiagnosticCatalog & {
  prepareCommandTurn(binding: Binding): ReturnType<typeof createCommandTurn>;
} {
  const { search, describe } = catalog;
  const results = createResults(session);
  const capabilities = [
    "ssh",
    "ssh-proposal",
    ...(forms ? (["form", "editor"] as const) : []),
  ] as const satisfies readonly SdkCapability[];
  const access = { revision: {}, capabilities };
  return {
    prepareCommandTurn: (binding) => createCommandTurn(session, catalog, binding),
    actionScope(context, input) {
      const scope = session.actionScope(context);
      if (!scope) return;
      if (input.tool !== "execute_tool") return context;
      if (input.toolId === pipelineId && typeof input.args.target === "string") {
        return session.actionScope(context, [input.args.target]);
      }
      const tool = describe(scope, input.toolId);
      if (!tool || tool.program) return scope;
      const fields =
        tool.id === compareId
          ? ["from_server_id", "to_server_id"]
          : [tool.templates[0]?.target ?? "target"];
      const targets = fields.map((field) => input.args[field]);
      return targets.every((target): target is string => typeof target === "string")
        ? session.actionScope(context, targets)
        : scope;
    },
    selectedAliases: (scope) =>
      session.snapshot().targetImport ? session.selectedAliases(scope) : undefined,
    search(scope, query) {
      const tools = search(scope, query);
      const term = query.trim().toLowerCase();
      const { id, name, description, revision } = pipeline;
      return [id, name, description].some((text) => text.toLowerCase().includes(term))
        ? [...tools, { id, name, description, revision }]
        : tools;
    },
    describe(scope, id) {
      return id === pipelineId ? pipeline : describe(scope, id);
    },
    async invokeTool(scope, call, options) {
      const tool = describe(scope, call.toolId);
      if (!tool?.program)
        return invokeTool(scope, call, {
          ...(options.guard && { guard: options.guard }),
          ...(options.pluginRecipient && { pluginRecipient: options.pluginRecipient }),
          diagnostic: true,
          ...(tool?.id === sshExecId && !options.pluginRecipient && { agentSshExec: true }),
        });
      if (tool.revision !== call.revision) return { status: "denied", code: "STALE" };
      if (!matchesToolInput(tool.input, call.args)) return { status: "denied", code: "INVALID" };
      const { guard } = options;
      if (!run || !guard?.current()) return { status: "denied", code: "UNAVAILABLE" };
      const sdk = createSdk({
        session,
        catalog,
        results,
        invokeTool,
        run,
        describe: catalog.describeProgram,
        authorize: () => guard.current(),
        access: () => (guard.current() ? access : undefined),
        onChange: (_scope, notify) => guard.subscribe(notify),
        files: {
          async copy() {
            return { status: "denied" };
          },
        },
        forms: forms ?? {
          binding: () => undefined,
          publish: () => {},
          dismiss: () => {},
          maxPending: 1,
          timeoutMs: 1,
          now: () => 0,
        },
        showTable: () => {},
        maxCalls: 16,
        maxDepth: 0,
      });
      const invocation = sdk.begin(scope, call.key, tool.id, tool.revision);
      if (!invocation) return { status: "denied", code: "DENIED" };
      const result = await sdk.run(invocation, call.args);
      return result.ok && result.stdout !== undefined
        ? {
            status: "ok",
            output: { status: "ok", stdout: { value: result.stdout, sources: ["public"] } },
          }
        : { status: "denied", code: "DENIED" };
    },
  };
}
