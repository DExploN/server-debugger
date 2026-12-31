import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { workspaceMounts } from "../environment/inputs.mjs";
import { resolveCompose, topology, validateTopology } from "../environment/topology.mjs";

await test("no host reachability", () => {
  const noSsh = ["environment"];
  const local = resolveCompose(noSsh);
  assert.deepEqual(Object.keys(local.services), ["test-runner"]);
  assert.doesNotThrow(() => validateTopology(local, noSsh));
  const one = ["ready-one"];
  const two = ["ready-two"];
  const singleServices = ["server-1", "test-runner"];
  const twoServices = ["server-1", "server-2", "test-runner"];
  assert.deepEqual(
    [...topology(one).services].sort((a, b) => a.localeCompare(b)),
    singleServices,
  );
  assert.deepEqual(
    [...topology(two).services].sort((a, b) => a.localeCompare(b)),
    twoServices,
  );

  const singleActual = resolveCompose(one);
  const twoActual = resolveCompose(two);
  for (const selection of [
    ["ready-one", "ready-two"],
    ["ready-two", "ready-one"],
  ]) {
    assert.deepEqual(resolveCompose(selection), twoActual);
  }
  assert.deepEqual(Object.keys(singleActual.services).sort(), singleServices);
  assert.deepEqual(Object.keys(twoActual.services).sort(), twoServices);
  assert.doesNotThrow(() => validateTopology(singleActual, one));
  assert.doesNotThrow(() => validateTopology(twoActual, two));
  assert.throws(() => validateTopology(singleActual, two), /\bSERVICES\b/);
  assert.throws(() => validateTopology(twoActual, one), /\bSERVICES\b/);

  for (const config of [singleActual, twoActual]) {
    assert.deepEqual(Object.keys(config.networks).sort(), ["front"]);
    assert.equal(config.networks.front.internal, true);
    assert.deepEqual(Object.keys(config.services["test-runner"].networks), ["front"]);
    assert.deepEqual(Object.keys(config.services["server-1"].networks).sort(), ["front"]);
    assert.deepEqual(config.services["server-1"].volumes ?? [], []);
  }
  assert.deepEqual(Object.keys(twoActual.services["server-2"].networks), ["front"]);

  const violations = [
    [
      /\bPORT\b/,
      (config) => {
        config.services["server-1"].ports = [{ target: 22, published: "2222", protocol: "tcp" }];
      },
    ],
    [
      /\bMOUNT\b/,
      (config) => {
        const runner = config.services["test-runner"];
        runner.volumes = [
          ...(runner.volumes ?? []),
          { type: "bind", source: "/", target: "/host", read_only: true },
        ];
      },
    ],
    [
      /\bSOCKET\b/,
      (config) => {
        const runner = config.services["test-runner"];
        runner.volumes = [
          ...(runner.volumes ?? []),
          { type: "bind", source: "/var/run/docker.sock", target: "/var/run/docker.sock" },
        ];
      },
    ],
    [
      /\bVOLUME\b/,
      (config) => {
        config.volumes = { ...config.volumes, shared: { name: `${config.name}_shared` } };
        for (const service of Object.values(config.services)) {
          service.volumes = [
            ...(service.volumes ?? []),
            { type: "volume", source: "shared", target: "/shared" },
          ];
        }
      },
    ],
    [
      /\bNETWORK\b/,
      (config) => {
        const server = config.services["server-1"];
        delete server.networks;
        server.network_mode = "host";
      },
    ],
    [
      /\bPRIVILEGED\b/,
      (config) => {
        config.services["server-1"].privileged = true;
      },
    ],
    [
      /\bEXTRA_NETWORK\b/,
      (config) => {
        config.networks.extra = { name: `${config.name}_extra`, internal: true };
        config.services["test-runner"].networks.extra = null;
      },
    ],
  ];

  for (const [reason, change] of violations) {
    const bad = structuredClone(singleActual);
    change(bad);
    assert.throws(() => validateTopology(bad, one), reason);
  }

  const hostSettings = {
    pid: "host",
    ipc: "host",
    devices: [{ source: "/dev/null", target: "/dev/null", permissions: "rwm" }],
    container_name: "server-debugger-fixed",
  };
  for (const [setting, value] of Object.entries(hostSettings)) {
    const bad = structuredClone(singleActual);
    bad.services["server-1"][setting] = value;
    assert.throws(() => validateTopology(bad, one), `Expected rejection for ${setting}`);
  }

  const externalVolume = structuredClone(singleActual);
  externalVolume.volumes = {
    ...externalVolume.volumes,
    external: { name: "server-debugger-external", external: true },
  };
  const runner = externalVolume.services["test-runner"];
  runner.volumes = [
    ...(runner.volumes ?? []),
    { type: "volume", source: "external", target: "/external" },
  ];
  assert.throws(
    () => validateTopology(externalVolume, one),
    "Expected rejection for external volume",
  );
});

await test("Compose ignores the host dotenv file", (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "server-debugger-compose-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of ["src", "scripts", "tests"]) mkdirSync(join(root, path));
  copyFileSync("compose.yaml", join(root, "compose.yaml"));
  writeFileSync(
    join(root, ".env"),
    "COMPOSE_PROJECT_NAME=unexpected\nSD_INTEGRATION_IMAGE=unexpected\n",
  );
  const selection = ["environment"];
  const config = resolveCompose(selection, "sd-fixture", root);
  assert.equal(config.name, "sd-fixture");
  assert.doesNotThrow(() => validateTopology(config, selection, root));
  assert.ok(!workspaceMounts(root).some(({ target }) => target.endsWith("/.env")));
});

await test("paths mounts the server-1 log volume at exactly two paths on server-1", () => {
  const selection = ["paths"];
  const config = resolveCompose(selection);
  const source = "server-1-logs";
  const mounts = config.services["server-1"].volumes;
  assert.deepEqual(Object.keys(config.services).sort(), ["server-1", "server-2", "test-runner"]);
  assert.deepEqual(config.volumes[source], { name: `${config.name}_${source}` });
  assert.deepEqual(
    new Set(mounts),
    new Set(
      ["/var/log/nginx", "/home/tester/paths-alias"].map((target) => ({
        type: "volume",
        source,
        target,
        volume: {},
      })),
    ),
  );
  assert.doesNotThrow(() => validateTopology(config, selection));

  const extraMount = structuredClone(config);
  extraMount.services["server-1"].volumes.push({
    ...mounts[0],
    target: "/home/tester/third-alias",
  });
  assert.throws(() => validateTopology(extraMount, selection), { code: "MOUNT" });

  const sharedVolume = structuredClone(config);
  const secondServer = sharedVolume.services["server-2"];
  secondServer.volumes = [...(secondServer.volumes ?? []), mounts[0]];
  assert.throws(() => validateTopology(sharedVolume, selection), { code: "VOLUME" });
});

await test("workspace mounts expose only allowlisted regular files for reading", (t) => {
  const fixture = mkdtempSync(join(realpathSync(tmpdir()), "server-debugger-inputs-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const root = join(fixture, "project");
  const personalDir = join(fixture, "personal");
  const personalFile = join(personalDir, "notes.txt");
  mkdirSync(personalDir);
  writeFileSync(personalFile, "synthetic private contents");

  const allowed = [
    "package.json",
    "src/nested/main.ts",
    "scripts/run.mjs",
    "tests/fixtures/example.json",
    "workspace/plugins/example.ts",
  ];
  const ignored = [
    ".env",
    ".git/config",
    ".ides/cache.ts",
    ".ssh/id_ed25519",
    "home/notes.ts",
    "unlisted.ts",
    "workspace/.codex/local.toml",
    "workspace/docs/private.md",
    "src/nested/archive.bin",
  ];
  for (const file of [...allowed, ...ignored]) {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
  }

  const expected = allowed.map((file) => ({
    type: "bind",
    source: join(root, file),
    target: `/workspace/${file}`,
    read_only: true,
    bind: { create_host_path: false },
  }));
  const mounts = workspaceMounts(root);
  assert.equal(mounts.length, expected.length);
  assert.deepEqual(new Set(mounts), new Set(expected));

  const violations = {
    "linked.ts": (path) => symlinkSync(personalFile, path),
    "linked-dir": (path) => symlinkSync(personalDir, path),
    "hardlink.ts": (path) => linkSync(personalFile, path),
    "pipe.bin": (path) => execFileSync("mkfifo", [path]),
    ".env": (path) => writeFileSync(path, "SYNTHETIC=value"),
    "credentials.json": (path) => writeFileSync(path, "{}"),
    "notes.ts": (path) => writeFileSync(path, "-----BEGIN OPENSSH PRIVATE KEY-----"),
  };
  for (const [name, create] of Object.entries(violations)) {
    const relative = `src/nested/${name}`;
    const path = join(root, relative);
    create(path);
    try {
      assert.throws(
        () => workspaceMounts(root),
        (error) => {
          assert.match(error.message, /^MOUNT:/);
          assert.ok(error.message.includes(relative), `Expected rejection for ${relative}`);
          return true;
        },
      );
    } finally {
      rmSync(path);
    }
  }
});

for (const directory of ["workspace/plugins/nested", "src/nested"]) {
  await test(`workspace mounts reject ${directory}/.env before returning a list`, (t) => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "server-debugger-inputs-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const path of ["src", "scripts", "tests", directory]) {
      mkdirSync(join(root, path), { recursive: true });
    }

    const source = join(root, directory, "example.ts");
    writeFileSync(source, "export {};");
    assert.deepEqual(workspaceMounts(root), [
      {
        type: "bind",
        source,
        target: `/workspace/${directory}/example.ts`,
        read_only: true,
        bind: { create_host_path: false },
      },
    ]);

    const forbidden = `${directory}/.env`;
    writeFileSync(join(root, forbidden), "SYNTHETIC=value");
    assert.throws(
      () => workspaceMounts(root),
      (error) => {
        assert.match(error.message, /^MOUNT:/);
        assert.ok(error.message.includes(JSON.stringify(forbidden)));
        return true;
      },
    );
  });
}

{
  const scenario = "sessions";
  await test(`${scenario} uses only SSH services`, () => {
    const selection = [scenario];
    const config = resolveCompose(selection);
    assert.doesNotThrow(() => validateTopology(config, selection));
    assert.deepEqual(Object.keys(config.services).sort(), ["server-1", "server-2", "test-runner"]);
    assert.deepEqual(config.services["server-1"].networks, { front: null });
    assert.deepEqual(config.services["server-2"].networks, { front: null });
    assert.deepEqual(config.services["test-runner"].networks, { front: null });
  });
}
