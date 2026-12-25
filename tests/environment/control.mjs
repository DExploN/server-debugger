import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import { integrationImages, localSettings } from "../../scripts/local-settings.mjs";

const localEndpoint = "unix:///var/run/docker.sock";
const unixEndpoint = /^unix:\/\/(?:\/[A-Za-z0-9._-]+)+$/u;
const engineId = /^[A-Za-z0-9:_-]+$/u;
const imageId = /^sha256:[a-f0-9]{64}$/u;
const exec = promisify(execFile);
const stopTimeout = 1_000;

function failure(code, message, cause) {
  return Object.assign(new Error(message, { cause }), { code });
}

function isLocal(endpoint) {
  return (
    typeof endpoint === "string" &&
    unixEndpoint.exec(endpoint)?.[0] === endpoint &&
    !endpoint.split("/").some((component) => component === "." || component === "..")
  );
}

function readInput(root, relativePath, privateFile = false) {
  const path = resolve(root, relativePath);
  // shortcut: assumes a trusted checkout writer, use descriptor-relative traversal for hostile concurrent writers.
  if (realpathSync(dirname(path)) !== dirname(path)) throw new Error("Linked input directory");
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(file);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (privateFile && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
    ) {
      throw new Error("Invalid input file");
    }
    return readFileSync(file);
  } finally {
    closeSync(file);
  }
}

export function readEngine(root) {
  try {
    const { endpoint, id } = JSON.parse(readInput(root, ".run/engine.json", true));
    if (!isLocal(endpoint) || typeof id !== "string" || engineId.exec(id)?.[0] !== id) {
      throw new Error("Invalid engine record");
    }
    return { endpoint, id };
  } catch (cause) {
    throw failure("ENGINE", "Invalid local engine record. Run make prepare-integration.", cause);
  }
}

export async function checkEngine(engine, controller, images, signal) {
  const { endpoint, id } = engine ?? {};
  if (
    !isLocal(endpoint) ||
    typeof id !== "string" ||
    engineId.exec(id)?.[0] !== id ||
    controller.endpoint !== endpoint
  ) {
    throw failure("ENGINE", "Docker endpoint or engine record does not match.");
  }
  try {
    if ((await controller.connect(endpoint, signal)) !== id) {
      throw new Error("Engine ID does not match");
    }
  } catch (cause) {
    throw failure("ENGINE", "Could not confirm the local Docker engine identity.", cause);
  }

  for (const tag of images) {
    try {
      if ((await controller.hasImage(tag, signal)) !== true)
        throw new Error("Image ID does not match");
    } catch (cause) {
      throw failure(
        "IMAGE",
        `Could not confirm prepared Docker image ${tag}. Run make prepare-integration.`,
        cause,
      );
    }
  }
}

function preparedImages(root, settings) {
  const digest = (content) => createHash("sha256").update(content).digest("hex");
  try {
    const state = JSON.parse(readInput(root, ".run/images.json", true));
    const pins = readInput(root, "docker/images.json");
    const manifest = JSON.parse(pins);
    const { runner, server } = manifest;
    const tags = integrationImages(settings.tag);
    if (
      state.user !== settings.user ||
      state.pinsSha256 !== digest(pins) ||
      runner !== "server-debugger-integration" ||
      server !== "server-debugger-ssh" ||
      !tags.every((tag) => {
        const id = state.images?.[tag];
        return typeof id === "string" && imageId.exec(id)?.[0] === id;
      })
    ) {
      throw new Error("Image state does not match its pins");
    }
    if (state.lockSha256 !== digest(readInput(root, "pnpm-lock.yaml"))) {
      throw failure("LOCK_MISMATCH", "Integration lockfile changed. Run make prepare-integration.");
    }
    return Object.fromEntries(tags.map((tag) => [tag, state.images[tag]]));
  } catch (cause) {
    if (cause.code === "LOCK_MISMATCH") throw cause;
    throw failure("IMAGE", "Invalid prepared image state. Run make prepare-integration.", cause);
  }
}

function operation([command, subcommand, ...rest]) {
  if (command === "compose") {
    const profile = rest.indexOf("--profile");
    return profile < 0 ? "compose" : `compose.${rest[profile + 2]}`;
  }
  if (["container", "image", "network", "volume"].includes(command))
    return `${command}.${subcommand}`;
  return command;
}

export function createEngineController(root, count = () => {}) {
  const settings = localSettings(root);
  settings.requireRunnerUser();
  const { endpoint } = readEngine(root);
  if (endpoint !== localEndpoint) throw failure("ENGINE", "Unexpected local Docker socket.");
  const images = preparedImages(root, settings);
  const cwd = resolve(root);

  function checkArgs(args) {
    if (
      !/^[a-z][a-z-]*$/u.test(args[0]) ||
      args.some((arg) => /^(?:--(?:host|context|config)(?:=|$)|-H)/u.test(arg))
    ) {
      throw failure("ENGINE", "Docker command may not override the local CLI configuration.");
    }
  }

  const environment = (home) => ({
    HOME: home,
    PATH: "/usr/bin:/bin",
    COMPOSE_DISABLE_ENV_FILE: "1",
  });

  async function docker(args, { timeout = 30_000, input, signal } = {}) {
    checkArgs(args);
    const home = await mkdtemp("/tmp/server-debugger-docker.");
    try {
      signal?.throwIfAborted();
      count(operation(args));
      const pending = exec("/usr/bin/docker", [`--host=${endpoint}`, ...args], {
        cwd,
        env: environment(home),
        encoding: "utf8",
        timeout,
        signal,
        killSignal: "SIGKILL",
      });
      const child = pending.child;
      const closed = new Promise((resolveClose) => child.once("close", resolveClose));
      let deadline;
      let scheduleStopCheck;
      const stopCheck = new Promise((_, reject) => {
        scheduleStopCheck = (delay) => {
          clearTimeout(deadline);
          deadline = setTimeout(() => {
            child.stdin.destroy();
            child.stdout.destroy();
            child.stderr.destroy();
            child.unref();
            reject(failure("DOCKER_STOP", "Docker CLI did not confirm shutdown."));
          }, delay);
        };
      });
      const onAbort = () => {
        // execFile applies killSignal to its timeout, but abort can still send SIGTERM.
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        scheduleStopCheck(stopTimeout);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      if (timeout > 0) scheduleStopCheck(timeout + stopTimeout);
      child.stdin.on("error", () => {
        // execFile reports the command failure when Docker closes stdin early.
      });
      try {
        child.stdin.end(input);
        const { stdout } = await Promise.race([pending.finally(() => closed), stopCheck]);
        return stdout;
      } finally {
        clearTimeout(deadline);
        signal?.removeEventListener("abort", onAbort);
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }

  async function open(args) {
    checkArgs(args);
    const home = await mkdtemp("/tmp/server-debugger-docker.");
    count(operation(args));
    const child = spawn("/usr/bin/docker", [`--host=${endpoint}`, ...args], {
      cwd,
      env: environment(home),
      stdio: ["pipe", "pipe", "ignore"],
    });
    child.on("error", () => {});
    child.stdin.on("error", () => {});
    const closed = new Promise((resolveClose) => child.once("close", resolveClose));
    return {
      child,
      async close() {
        child.kill("SIGKILL");
        child.stdin.destroy();
        child.stdout.destroy();
        await closed;
        await rm(home, { recursive: true, force: true });
      },
    };
  }

  return {
    endpoint,
    async connect(expectedEndpoint, signal) {
      if (expectedEndpoint !== endpoint) throw failure("ENGINE", "Unexpected local Docker socket.");
      return (await docker(["info", "--format", "{{.ID}}"], { signal })).trim();
    },
    async hasImage(tag, signal) {
      if (!Object.hasOwn(images, tag)) return false;
      const stdout = await docker(
        ["image", "ls", "--no-trunc", "--format", "{{.ID}}", "--filter", `reference=${tag}`],
        { signal },
      );
      return stdout.trim() === images[tag];
    },
    docker,
    open,
  };
}
