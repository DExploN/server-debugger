import type { DevelopmentFiles } from "../../application/agent/development.js";
import { toolResponse } from "../../application/agent/tools.js";
import { isDraftPath, isWritableDraftPath } from "../../contracts/draft-path.js";
import { hasFields } from "../../contracts/shape.js";
import { attachThreadTools } from "./dynamic.js";
import type { DynamicToolSpec } from "./protocol.js";
import type { Transport } from "./transport.js";

const path = { type: "string", maxLength: 256 };
const definitions = {
  list_draft_files: { description: "List files in this plugin draft", properties: {} },
  read_draft_file: {
    description: "Read up to 4000 UTF-16 code units, beginning at offset (0 for the first page)",
    properties: { path, offset: { type: "integer", minimum: 0, maximum: 1048576 } },
  },
  write_draft_file: {
    description: "Create or replace a draft file, returning the SHA-256 of its new UTF-8 bytes",
    properties: { path, text: { type: "string", maxLength: 131072 } },
  },
  delete_draft_file: { description: "Remove a file from this draft", properties: { path } },
};

export const developmentInstructions = `Develop only the selected Server Debugger plugin using the draft file tools.
For a new TypeScript plugin, write index.ts, tests/contract.json and plugin.json. Export a default function from
index.ts taking the manifest arguments and returning a string or a promise of a string. Relative imports must
end in .ts. Each path segment before the extension uses letters, digits, underscores or hyphens.

Example manifest (replace id with pluginId from the task and the two strings in files with the hashes returned
by write_draft_file):
{"id":"sample","name":"Sample","description":"Filter fixture rows","version":"1.0.0","sdkVersion":"1.0.0",
 "input":{"code":{"type":"number","required":true,"min":100,"max":599}},
 "capabilities":[],"templates":[],"result":{"type":"text","maxBytes":4096},"streams":[],
 "entry":"index.ts","files":{"index.ts":"<SHA-256>","tests/contract.json":"<SHA-256>"}}
Inputs may also be {"type":"string","required":true,"minLength":0,"maxLength":128} or
{"type":"boolean","required":false}. Declare every file used to build or test the program in files.
Tests are 1 to 8 {"args":{"code":502},"stdout":"..."} examples with exact expected text, synthetic data and no SDK calls.

SDK 1.0.0: import { request } from '@server-debugger/sdk'; request(message: unknown): Promise<unknown>.
Declare only the required capabilities. At runtime the current chat and the broker must also authorize the operation.
Message shapes by capability (args are scalar strings, numbers or booleans):
- ssh: {op:"ssh",toolId,args} for an approved SSH template
- ssh-proposal: {op:"proposeSsh",target,command} for a command requiring operator review
- files: {op:"readFile",target,path}, {op:"compare",from:{serverId,path},to:{serverId,path}}, {op:"writeFile",diffId}
- sql: {op:"query",connectionId,sql}
- pipeline (also requires files): {op:"runPipeline",args}
- form / editor: {op:"form"|"editor",schema:{title,fields:[{id,label,type,privacy,required}]}}
- table: {op:"table",resultId}
- results: {op:"read"|"save",resultId}, {op:"filter",resultId,pattern}
- invoke: {op:"invoke",toolId,args}
Responses are {ok:false,code} or {ok:true} with optional status, stdout, stderr, truncated, result, resultId,
form or comparison. Inspect ok and status before using the result. Availability depends on the client and chat.
The IDE validates, builds and activates the draft when the operator publishes.`;

export function developmentTools(): readonly DynamicToolSpec[] {
  return Object.entries(definitions).map(([name, { description, properties }]) => ({
    type: "function",
    name,
    description,
    inputSchema: {
      type: "object",
      properties,
      required: Object.keys(properties),
      additionalProperties: false,
    },
    deferLoading: false,
  }));
}

type Input =
  | { tool: "list_draft_files" }
  | { tool: "read_draft_file"; path: string; offset: number }
  | { tool: "write_draft_file"; path: string; text: string }
  | { tool: "delete_draft_file"; path: string };

function parse(tool: unknown, args: unknown): Input | undefined {
  if (tool === "list_draft_files" && hasFields(args)) return { tool };
  if (tool === "delete_draft_file" && hasFields(args, "path") && isDraftPath(args.path))
    return { tool, path: args.path };
  if (
    tool === "read_draft_file" &&
    hasFields(args, "path", "offset") &&
    isDraftPath(args.path) &&
    typeof args.offset === "number" &&
    Number.isInteger(args.offset) &&
    args.offset >= 0 &&
    args.offset <= 1048576
  )
    return { tool, path: args.path, offset: args.offset };
  if (
    tool === "write_draft_file" &&
    hasFields(args, "path", "text") &&
    isWritableDraftPath(args.path) &&
    typeof args.text === "string" &&
    Buffer.byteLength(args.text) <= 131072
  )
    return { tool, path: args.path, text: args.text };
}

export function attachDevelopmentTools(
  transport: Transport,
  threadId: string,
  files: DevelopmentFiles,
) {
  return attachThreadTools(transport, threadId, {
    parse,
    async execute(_turnId, _callId, input, guard) {
      const current = () => guard.current();
      switch (input.tool) {
        case "list_draft_files":
          return toolResponse(true, await files.list(current));
        case "read_draft_file": {
          const text = await files.read(input.path, current);
          const page = text.slice(input.offset, input.offset + 4000);
          const end = input.offset + page.length;
          return toolResponse(true, { text: page, nextOffset: end < text.length ? end : null });
        }
        case "write_draft_file":
          return toolResponse(true, { sha256: await files.write(input.path, input.text, current) });
        case "delete_draft_file":
          await files.write(input.path, null, current);
          return toolResponse(true, { removed: true });
      }
    },
  });
}
