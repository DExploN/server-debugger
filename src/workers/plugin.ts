import process from "node:process";
import variant from "@jitl/quickjs-singlefile-cjs-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
  type QuickJSHandle,
  type QuickJSDeferredPromise,
} from "quickjs-emscripten-core";
import {
  exceedsPluginBudget,
  wasmInitialPages,
  wasmPageBytes,
  sdkMessageBytes,
  sdkModule,
  type PluginInput,
  type PluginOutput,
  type PluginRunReply,
  type PluginStart,
} from "../contracts/plugin-runtime";

function send(message: PluginOutput) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function done(reply: PluginRunReply) {
  send({ kind: "done", reply });
}

// Only these memory operations are used here. No browser globals are part of the worker types.
declare const WebAssembly: {
  Memory: new (descriptor: { initial: number; maximum: number }) => {
    grow(pages: number): number;
  };
};

class GuestMemory extends WebAssembly.Memory {
  exhausted = false;

  override grow(pages: number) {
    try {
      return super.grow(pages);
    } catch (error) {
      this.exhausted = true;
      throw error;
    }
  }
}

type Respond = (message: PluginInput) => void;

function start(
  wasm: Awaited<ReturnType<typeof newQuickJSWASMModuleFromVariant>>,
  memory: GuestMemory,
  { entry, modules, args, limits }: PluginStart,
  listen: (respond: Respond) => void,
) {
  const runtime = wasm.newRuntime();
  runtime.setMemoryLimit(limits.memoryBytes);
  runtime.setMaxStackSize(256 * 1024);
  const context = runtime.newContext();
  const pending = new Map<number, QuickJSDeferredPromise>();
  let calls = 0;
  let sequence = 0;
  let cpuUsed = 0;
  let cpuStart = process.cpuUsage();
  let failure: Exclude<PluginRunReply, { ok: true }>["code"] = "FAILED";
  let ended = false;

  function expired() {
    if (memory.exhausted) {
      failure = "MEMORY_LIMIT";
      return true;
    }
    const delta = process.cpuUsage(cpuStart);
    if (!exceedsPluginBudget(cpuUsed + delta.user + delta.system, limits.cpuMs * 1000))
      return false;
    failure = "COMPUTE_LIMIT";
    return true;
  }

  function inspectError(error: QuickJSHandle) {
    if (failure === "FAILED" && (memory.exhausted || context.typeof(error) === "object")) {
      using detail = context.getProp(error, "message");
      if (
        memory.exhausted ||
        (context.typeof(detail) === "string" && context.getString(detail) === "out of memory")
      )
        failure = "MEMORY_LIMIT";
    }
    error.dispose();
  }

  context
    .unwrapResult(
      context.evalCode("delete globalThis.SharedArrayBuffer; delete globalThis.Atomics;"),
    )
    .dispose();
  runtime.setInterruptHandler(expired);
  runtime.setModuleLoader((name) => {
    if (name === sdkModule) {
      return `const send = globalThis.__sdkBridge;
      delete globalThis.__sdkBridge;
      export async function request(message) {
        return JSON.parse(await send(JSON.stringify(message)));
      }`;
    }
    if (Object.hasOwn(modules, name)) return modules[name] ?? "";
    return { error: new Error("Unknown plugin module") };
  });

  using bridge = context.newFunction("request", (message) => {
    if (expired() || failure !== "FAILED") throw new Error("Guest budget exhausted");
    if (calls >= limits.calls || pending.size >= limits.parallel) {
      failure = "BUDGET";
      throw new Error("SDK budget exceeded");
    }
    if (context.typeof(message) !== "string") throw new Error("Invalid SDK request");
    const json = context.getString(message);
    if (Buffer.byteLength(json) > sdkMessageBytes) {
      failure = "BUDGET";
      throw new Error("SDK request exceeds its limit");
    }
    if (expired()) throw new Error("Guest budget exhausted");
    const deferred = context.newPromise();
    if (expired()) {
      deferred.dispose();
      throw new Error("Guest budget exhausted");
    }
    pending.set(++calls, deferred);
    send({ kind: "request", id: calls, json });
    return deferred.handle;
  });
  context.setProp(context.global, "__sdkBridge", bridge);
  const code = `
    import ${JSON.stringify(sdkModule)};
    import run from ${JSON.stringify(entry)};
    globalThis.__pluginResult = (async () => {
      const value = await run(${JSON.stringify(args)});
      return typeof value === "string" ? value : JSON.stringify(value ?? null);
    })();
  `;
  const evaluated = context.evalCode(code, "/entry.mjs", { type: "module" });
  if (evaluated.error) {
    inspectError(evaluated.error);
    done({ ok: false, code: failure });
    return;
  }
  evaluated.value.dispose();
  listen((message) => {
    if (ended || !("id" in message)) return;
    const deferred = pending.get(message.id);
    if (!deferred) return;
    pending.delete(message.id);
    sequence = message.sequence;
    cpuStart = process.cpuUsage();
    using reply = context.newString(JSON.stringify(message.reply));
    deferred.resolve(reply);
    deferred.dispose();
    pump();
  });
  pump();

  function finish(reply: PluginRunReply) {
    ended = true;
    done(reply);
  }

  function pump() {
    const jobs = runtime.executePendingJobs();
    if (jobs.error) inspectError(jobs.error);
    if (jobs.error || expired() || failure !== "FAILED") {
      finish({ ok: false, code: failure });
      return;
    }
    using result = context.getProp(context.global, "__pluginResult");
    const state = context.getPromiseState(result);
    if (state.type === "fulfilled") {
      using value = state.value;
      if (context.typeof(value) !== "string") {
        finish({ ok: false, code: "FAILED" });
        return;
      }
      const stdout = context.getString(value);
      finish(
        expired()
          ? { ok: false, code: failure }
          : Buffer.byteLength(stdout) <= limits.responseBytes
            ? { ok: true, stdout }
            : { ok: false, code: "RESPONSE_LIMIT" },
      );
    } else if (state.type === "rejected") {
      inspectError(state.error);
      finish({ ok: false, code: failure });
    } else if (pending.size) {
      const delta = process.cpuUsage(cpuStart);
      cpuUsed += delta.user + delta.system;
      send({ kind: "waiting", sequence });
    } else {
      finish({ ok: false, code: "FAILED" });
    }
  }
}

async function boot() {
  const addon = { exports: {} as { lockdown?: () => boolean } };
  const policy = process.argv[2];
  const heap = Number(process.argv[3]);
  if (
    process.platform !== "linux" ||
    process.arch !== "x64" ||
    !process.versions.node.startsWith("24.") ||
    Object.keys(process.env).length !== 0 ||
    !policy ||
    !Number.isSafeInteger(heap) ||
    heap < 1 ||
    heap > 32 * 1024 * 1024
  )
    return;
  // Initialize the trusted modules and streams before taking input from the host.
  const memory = new GuestMemory({
    initial: wasmInitialPages,
    maximum: wasmInitialPages + Math.ceil(heap / wasmPageBytes),
  });
  const wasm = await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmMemory: memory }));
  const input = process.stdin;
  const output = process.stdout;
  if (!input.readable || !output.writable) return;
  process.dlopen(addon, policy);
  let respond: Respond = (message) => {
    if ("id" in message || message.limits.memoryBytes !== heap)
      throw new Error("Invalid start message");
    respond = () => {};
    start(wasm, memory, message, (next) => {
      respond = next;
    });
  };
  let buffer = "";
  input.setEncoding("utf8");
  input.on("data", (chunk: string) => {
    buffer += chunk;
    if (buffer.length > 1024 * 1024) process.exit(1);
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      try {
        respond(JSON.parse(line) as PluginInput);
      } catch {
        done({ ok: false, code: "FAILED" });
        return;
      }
    }
  });
  if (addon.exports.lockdown?.() !== true) {
    input.pause();
    return;
  }
  send({ kind: "ready", policy: "linux-x64-v1" });
}

boot().catch(() => {});
