import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { workspaceMounts } from "./inputs.mjs";
import { scenarios } from "./scenarios.mjs";

export const databaseImages = {
  postgres: "server-debugger-postgres:18.2-local",
  clickhouse: "server-debugger-clickhouse:26.2.4-local",
  mysql: "server-debugger-mysql:8.4-local",
  mariadb: "server-debugger-mariadb:11.4-local",
};

const databaseTmpfs = {
  postgres: "/var/lib/postgresql",
  clickhouse: "/var/lib/clickhouse",
  mysql: "/var/lib/mysql",
  mariadb: "/var/lib/mysql",
};

const networksByService = {
  "test-runner": ["front"],
  "server-1": ["front", "back"],
  "server-2": ["front"],
  postgres: ["back"],
  clickhouse: ["back"],
  mysql: ["back"],
  mariadb: ["back"],
};
const volumeTargets = { home: "/home/node", output: "/output" };
const runnerVolumes = Object.entries(volumeTargets).map(([source, target]) => ({
  type: "volume",
  source,
  target,
  volume: {},
}));
const initScenarios = ["ssh-exec", "plugin-stop", "sessions", "reopen"];
const pathsVolume = "server-1-logs";
const pathsMounts = ["/var/log/nginx", "/home/tester/paths-alias"].map((target) => ({
  type: "volume",
  source: pathsVolume,
  target,
  volume: {},
}));

function requirePolicy(condition, code, detail) {
  if (!condition) throw Object.assign(new Error(`${code}: ${detail}`), { code });
}

function isRecord(value) {
  return (
    value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype
  );
}

function checkProjectName(name) {
  requirePolicy(
    typeof name === "string" && /^[a-z0-9][a-z0-9_-]*$/.test(name),
    "CONFIG",
    "invalid project name",
  );
}

export function topology(selection) {
  requirePolicy(
    Array.isArray(selection) &&
      selection.length > 0 &&
      Array.from(selection).every((item) => Object.hasOwn(scenarios, item)),
    "SERVICES",
    "invalid scenario selection",
  );
  const services = ["test-runner", "server-1"];
  if (selection.some((scenario) => scenarios[scenario].nodes === 2)) services.push("server-2");
  services.push(...new Set(selection.flatMap((scenario) => scenarios[scenario].databases ?? [])));
  return { services, networks: ["front", "back"] };
}

export function resolveCompose(selection, projectName = "sd-config", root = process.cwd()) {
  const { services } = topology(selection);
  checkProjectName(projectName);
  const cwd = resolve(root);
  const args = [
    "--host",
    "unix:///dev/null",
    "compose",
    "--project-directory",
    cwd,
    "--env-file",
    "/dev/null",
    "--project-name",
    projectName,
    "-f",
    resolve(cwd, "tests/environment/compose.yaml"),
    "-f",
    "-",
  ];
  if (services.includes("server-2")) args.push("--profile", "two");
  for (const service of services) {
    if (Object.hasOwn(databaseImages, service)) args.push("--profile", service);
  }
  args.push("config", "--no-env-resolution", "--format", "json");
  const overrides = { "test-runner": { volumes: workspaceMounts(cwd) } };
  if (selection.includes("db-pair")) overrides["server-2"] = { networks: ["front", "back"] };
  if (selection.some((scenario) => initScenarios.includes(scenario)))
    overrides["server-1"] = { init: true };
  const paths = selection.includes("paths");
  if (paths) overrides["server-1"] = { ...overrides["server-1"], volumes: pathsMounts };

  return JSON.parse(
    execFileSync("docker", args, {
      cwd,
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/nonexistent" },
      input: JSON.stringify({
        services: overrides,
        ...(paths ? { volumes: { [pathsVolume]: {} } } : {}),
      }),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 30_000,
      maxBuffer: 32 * 1024 * 1024,
    }),
  );
}

function matchesMounts(actual, expected) {
  const byTarget = new Map(actual.map((mount) => [mount.target, mount]));
  return (
    actual.length === expected.length &&
    expected.every((mount) => isDeepStrictEqual(byTarget.get(mount.target), mount))
  );
}

function isSocketPath(path) {
  return typeof path === "string" && /(?:\.sock(?:[/\\]|$)|docker_engine(?:[/\\]|$))/i.test(path);
}

export function validateTopology(config, selection, root = process.cwd()) {
  const { services, networks } = topology(selection);
  requirePolicy(isRecord(config), "CONFIG", "expected a resolved Compose object");
  const { name, services: configured, networks: configuredNetworks, volumes, ...extra } = config;
  checkProjectName(name);
  requirePolicy(
    isRecord(configured) &&
      isDeepStrictEqual(Object.keys(configured).sort(), services.slice().sort()) &&
      Object.values(configured).every(isRecord),
    "SERVICES",
    "unexpected service set",
  );
  requirePolicy(Object.keys(extra).length === 0, "CONFIG", "unexpected project options");

  for (const service of services) {
    requirePolicy(!Object.hasOwn(configured[service], "ports"), "PORT", service);
  }

  // Compose omits create_host_path when it is false.
  const expectedBinds = workspaceMounts(root).map((mount) => ({ ...mount, bind: {} }));
  const paths = selection.includes("paths");
  for (const service of services) {
    const mounts = Object.hasOwn(configured[service], "volumes") ? configured[service].volumes : [];
    requirePolicy(Array.isArray(mounts) && mounts.every(isRecord), "MOUNT", service);
    requirePolicy(
      !mounts.some(({ source, target }) => isSocketPath(source) || isSocketPath(target)),
      "SOCKET",
      service,
    );
    if (paths && service === "server-1") {
      requirePolicy(matchesMounts(mounts, pathsMounts), "MOUNT", service);
      continue;
    }
    requirePolicy(
      mounts.every(({ type }) => type === "bind" || type === "volume") &&
        matchesMounts(
          mounts.filter(({ type }) => type === "bind"),
          service === "test-runner" ? expectedBinds : [],
        ),
      "MOUNT",
      service,
    );
    requirePolicy(
      matchesMounts(
        mounts.filter(({ type }) => type === "volume"),
        service === "test-runner" ? runnerVolumes : [],
      ),
      "VOLUME",
      service,
    );
  }
  requirePolicy(
    isDeepStrictEqual(
      volumes,
      Object.fromEntries(
        [...Object.keys(volumeTargets), ...(paths ? [pathsVolume] : [])].map((key) => [
          key,
          { name: `${name}_${key}` },
        ]),
      ),
    ),
    "VOLUME",
    "unexpected project volumes",
  );

  requirePolicy(isRecord(configuredNetworks), "NETWORK", "missing project networks");
  for (const network of networks) {
    requirePolicy(
      isDeepStrictEqual(configuredNetworks[network], {
        name: `${name}_${network}`,
        ipam: {},
        internal: true,
      }),
      "NETWORK",
      network,
    );
  }
  for (const service of services) {
    const actual = configured[service];
    const expectedNetworks =
      service === "server-2" && selection.includes("db-pair")
        ? ["front", "back"]
        : networksByService[service];
    requirePolicy(
      !Object.hasOwn(actual, "network_mode") &&
        isRecord(actual.networks) &&
        expectedNetworks.every((network) => actual.networks[network] === null),
      "NETWORK",
      service,
    );
    requirePolicy(
      [
        "privileged",
        "pid",
        "ipc",
        "devices",
        "device_cgroup_rules",
        "cap_add",
        "security_opt",
        "user",
        "userns_mode",
      ].every((key) => !Object.hasOwn(actual, key)),
      "PRIVILEGED",
      service,
    );
    requirePolicy(
      Object.keys(actual.networks).every((network) => expectedNetworks.includes(network)),
      "EXTRA_NETWORK",
      service,
    );
    const { networks: _networks, volumes: _volumes, ...options } = actual;
    requirePolicy(
      isDeepStrictEqual(
        options,
        Object.hasOwn(databaseImages, service)
          ? {
              command: ["infinity"],
              entrypoint: ["sleep"],
              image: databaseImages[service],
              pull_policy: "never",
              profiles: [service],
              tmpfs: [databaseTmpfs[service]],
            }
          : {
              command: ["sleep", "infinity"],
              entrypoint: null,
              image:
                service === "test-runner"
                  ? "server-debugger-integration:local"
                  : "server-debugger-ssh:local",
              pull_policy: "never",
              ...(service === "test-runner"
                ? { environment: { SD_OUT: "/output" }, tmpfs: ["/tmp"] }
                : {}),
              ...(service === "server-2" ? { profiles: ["two"] } : {}),
              ...(service === "server-1" &&
              selection.some((scenario) => initScenarios.includes(scenario))
                ? { init: true }
                : {}),
            },
      ),
      "CONFIG",
      `unexpected service options for ${service}`,
    );
  }
  requirePolicy(
    Object.keys(configuredNetworks).every((network) => networks.includes(network)),
    "EXTRA_NETWORK",
    "unexpected project network",
  );
}
