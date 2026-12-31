import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { basename, extname, join, resolve, sep } from "node:path";

const rootFiles = [
  ".oxfmtrc.json",
  ".oxlintrc.json",
  "compose.yaml",
  "package.json",
  "playwright.config.ts",
  "pnpm-lock.yaml",
  "tsconfig.base.json",
  "tsconfig.core.json",
  "tsconfig.host.json",
  "tsconfig.main.json",
  "tsconfig.plugin.json",
  "tsconfig.preload.json",
  "tsconfig.renderer.json",
  "tsconfig.tests.json",
  "vite.config.ts",
  "vitest.config.ts",
];

export const dockerInputs = [
  "docker/codex/Dockerfile",
  "docker/codex/codex-qemu-init.sh",
  "docker/codex/codex-qemu.sh",
  "docker/codex/snapshot.Dockerfile",
  "docker/desktop/Dockerfile",
  "docker/images.json",
  "docker/integration/.dockerignore",
  "docker/integration/Dockerfile",
  "docker/plugin-qemu/Dockerfile",
  "docker/plugin-qemu/plugin-qemu.sh",
  "docker/runner/Dockerfile",
  "docker/ssh/Dockerfile",
  "docker/ssh/sandbox.yaml",
  "docker/ssh/sshd_config",
  "docker/ssh/test-sudoers",
  "docker/ssh/test-docker.sh",
];

const extensions = new Set([
  ".c",
  ".cjs",
  ".css",
  ".csv",
  ".html",
  ".js",
  ".json",
  ".jsx",
  ".md",
  ".mjs",
  ".sh",
  ".toml",
  ".ts",
  ".tsx",
  ".txt",
  ".yaml",
  ".yml",
]);
const blockedName =
  /(?:^\.|^(?:node_modules|home|users|private|profile|profiles|dist|output|coverage)$|(?:^|[._-])(?:secrets?|credentials?|passwords?|tokens?|key(?:s|files)?)(?:[._-]|$)|^id_(?:rsa|dsa|ecdsa|ed25519)(?:[._-]|$)|^authorized_keys$|\.(?:key|pem|pfx|p12|ppk|env|sock|kdbx)$)/i;
// oxlint-disable-next-line no-control-regex -- Reject control characters and Compose interpolation in paths.
const unsafePath = /[$\x00-\x1f\x7f\\]/;
// shortcut: checks recognizable key headers, add secret scanning if inputs cease to be trusted.
const privateKey = /^\s*(?:-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----|PuTTY-User-Key-File-\d+:)/m;

function canonicalWorkspace(root) {
  const workspace = resolve(root);
  const rootStat = lstatSync(workspace);
  if (
    workspace === sep ||
    unsafePath.test(workspace) ||
    !rootStat.isDirectory() ||
    realpathSync(workspace) !== workspace
  ) {
    throw new Error("MOUNT: expected a canonical workspace directory");
  }

  return workspace;
}

function readInput(source, stat, relativePath) {
  // shortcut: paths assume a trusted checkout writer, use descriptor-relative traversal for hostile concurrent writers.
  const file = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(file);
    if (
      !opened.isFile() ||
      opened.nlink !== 1 ||
      opened.dev !== stat.dev ||
      opened.ino !== stat.ino
    ) {
      throw new Error(`MOUNT: changed workspace entry ${JSON.stringify(relativePath)}`);
    }
    const content = readFileSync(file);
    if (privateKey.test(content.toString("utf8"))) {
      throw new Error(`MOUNT: private key in workspace entry ${JSON.stringify(relativePath)}`);
    }
    return content;
  } finally {
    closeSync(file);
  }
}

export function readWorkspaceInput(relativePath) {
  let source = canonicalWorkspace(process.cwd());
  const components = relativePath.split("/");
  const file = components.pop();
  for (const component of [...components, file]) {
    if (!component || component === "." || component === ".." || unsafePath.test(component)) {
      throw new Error("MOUNT: expected a workspace-relative input");
    }
  }
  for (const component of components) {
    source = join(source, component);
    if (!lstatSync(source).isDirectory()) {
      throw new Error(`MOUNT: invalid input parent for ${JSON.stringify(relativePath)}`);
    }
  }
  source = join(source, file);
  const stat = lstatSync(source);
  if (!stat.isFile() || stat.nlink !== 1) {
    throw new Error(`MOUNT: invalid input file ${JSON.stringify(relativePath)}`);
  }
  return readInput(source, stat, relativePath);
}

export function workspaceMounts(root = process.cwd(), onFile) {
  const workspace = canonicalWorkspace(root);
  const mounts = [];

  function visit(relativePath, kind, optional = false, device) {
    const source = join(workspace, relativePath);
    const stat = lstatSync(source, { throwIfNoEntry: !optional });
    if (!stat) return;

    const name = basename(relativePath);
    if (
      unsafePath.test(name) ||
      (!kind && blockedName.test(name)) ||
      (device !== undefined && stat.dev !== device) ||
      (kind === "directory" && !stat.isDirectory()) ||
      (kind === "file" && !stat.isFile()) ||
      (!stat.isFile() && !stat.isDirectory()) ||
      (stat.isFile() && stat.nlink !== 1)
    ) {
      throw new Error(`MOUNT: disallowed workspace entry ${JSON.stringify(relativePath)}`);
    }

    if (stat.isDirectory()) {
      for (const child of readdirSync(source).sort()) {
        visit(join(relativePath, child), undefined, false, stat.dev);
      }
      return;
    }

    if (
      kind !== "file" &&
      !extensions.has(extname(name)) &&
      !name.endsWith(".Dockerfile") &&
      relativePath !== join("tests", "fixtures", "codex", "frames.jsonl") &&
      relativePath !== join("tests", "fixtures", "remote", "symfony-docker.pl")
    ) {
      return;
    }
    const content = readInput(source, stat, relativePath);
    onFile?.(relativePath, content);

    mounts.push({
      type: "bind",
      source,
      target: `/workspace/${relativePath.split(sep).join("/")}`,
      read_only: true,
      bind: { create_host_path: false },
    });
  }

  for (const file of rootFiles) visit(file, "file", true);
  for (const directory of ["src", "scripts", "tests"]) visit(directory, "directory");
  const rootStat = lstatSync(join(workspace, "workspace"), { throwIfNoEntry: false });
  if (rootStat) {
    if (!rootStat.isDirectory()) throw new Error("MOUNT: invalid diagnostic workspace");
    visit("workspace/plugins", "directory", true, rootStat.dev);
  }
  return mounts;
}
