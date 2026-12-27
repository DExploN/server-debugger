import type { SdkCapability } from "../../contracts/sdk";
import { createSdk, type SdkPorts } from "../plugins/sdk";
import { matchesToolInput } from "../plugins/sdk-input";
import type { createCatalog } from "../plugins/catalog";
import { compareId, sshExecId } from "../plugins/catalog";
import { createResults } from "../results";
import type { Session } from "../session";
import { readCommandRules } from "../../domain/read-command";
import { commandSchema } from "../command-input";
import { commandPipelineRevision } from "../pipeline";
import { createCommandTurn } from "./command-turn";
import type { Binding, DiagnosticCatalog } from "./tools";

const pipeline = {
  id: "_pipeline",
  checkedCommand: true as const,
  name: "Read pipeline",
  description:
    "_pipeline — Run two to eight compatible read utilities on one target, passing stdout to the next stage.",
  revision: commandPipelineRevision,
  input: commandSchema(true),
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
  const commandRule = (tool: NonNullable<ReturnType<typeof describe>>) =>
    readCommandRules(tool.id, tool.templates[0]?.executable, tool.allowedArgs);
  function describeTool(scope: Parameters<typeof describe>[0], id: string) {
    if (id === pipeline.id) return pipeline;
    const tool = describe(scope, id);
    if (!tool) return;
    const rule = commandRule(tool);
    return rule
      ? {
          ...tool,
          description: rule.description,
          checkedCommand: true as const,
          input: commandSchema(false),
        }
      : tool;
  }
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
      const tool = describe(scope, input.toolId);
      if (input.toolId === pipeline.id || tool?.allowedArgs) {
        const { target } = input.args;
        return typeof target === "string" && target.trim()
          ? session.actionScope(context, [target])
          : scope;
      }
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
    commandInstructions(scope) {
      return search(scope, "").flatMap(({ id }) => {
        const tool = describe(scope, id);
        const rule = tool && commandRule(tool);
        return rule ? [rule.description] : [];
      });
    },
    search(scope, query) {
      const term = query.trim().toLowerCase();
      return [...search(scope, "").map(({ id }) => describeTool(scope, id)!), pipeline]
        .filter(({ id, name, description }) =>
          [id, name, description].some((value) => value.toLowerCase().includes(term)),
        )
        .map(({ id, name, description, revision }) => ({ id, name, description, revision }));
    },
    describe: describeTool,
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
