import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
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
  assert.deepEqual(Object.keys(singleActual.services).sort(), singleServices);
  assert.deepEqual(Object.keys(twoActual.services).sort(), twoServices);
  assert.doesNotThrow(() => validateTopology(singleActual, one));
  assert.doesNotThrow(() => validateTopology(twoActual, two));
  assert.throws(() => validateTopology(singleActual, two), /\bSERVICES\b/);
  assert.throws(() => validateTopology(twoActual, one), /\bSERVICES\b/);

  for (const config of [singleActual, twoActual]) {
    assert.deepEqual(Object.keys(config.networks).sort(), ["back", "front"]);
    assert.equal(config.networks.back.internal, true);
    assert.equal(config.networks.front.internal, true);
    assert.deepEqual(Object.keys(config.services["test-runner"].networks), ["front"]);
    assert.deepEqual(Object.keys(config.services["server-1"].networks).sort(), ["back", "front"]);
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
    "tests/fixtures/example.sql",
    "plugins/example.ts",
  ];
  const ignored = [
    ".env",
    ".git/config",
    ".ides/cache.ts",
    ".ssh/id_ed25519",
    "home/notes.ts",
    "unlisted.ts",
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

for (const directory of ["plugins/nested", "src/nested"]) {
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

for (const [scenario, engine, port] of [
  ["tunnel", "postgres", 5432],
  ["db-postgres", "postgres", 5432],
  ["db-locks", "postgres", 5432],
  ["db-clickhouse", "clickhouse", 8123],
]) {
  await test(`${engine} attaches only to the internal back network in ${scenario}`, () => {
    const selection = [scenario];
    const config = resolveCompose(selection);
    assert.deepEqual(Object.keys(config.services).sort(), [engine, "server-1", "test-runner"]);
    assert.deepEqual(config.services[engine].networks, { back: null });
    assert.equal(config.networks.back.internal, true);
    assert.doesNotThrow(() => validateTopology(config, selection));
    assert.throws(() => validateTopology(config, ["ready-one"]), { code: "SERVICES" });

    const published = structuredClone(config);
    published.services[engine].ports = [{ target: port, published: String(port) }];
    assert.throws(() => validateTopology(published, selection), { code: "PORT" });
    const exposed = structuredClone(config);
    exposed.services[engine].networks.front = null;
    assert.throws(() => validateTopology(exposed, selection), { code: "EXTRA_NETWORK" });
  });
}

for (const [scenario, engines] of Object.entries({
  "db-mysql": ["mysql"],
  "db-mariadb": ["mariadb"],
  "db-pair": ["mysql", "mariadb"],
})) {
  await test(`${scenario} permits exactly the selected database services on the back network`, () => {
    const config = resolveCompose([scenario]);
    const paired = engines.length === 2;
    assert.deepEqual(
      Object.keys(config.services).sort(),
      [...engines, "server-1", ...(paired ? ["server-2"] : []), "test-runner"].sort(),
    );
    assert.deepEqual(config.services["test-runner"].networks, { front: null });
    assert.deepEqual(config.services["server-1"].networks, { front: null, back: null });
    if (paired) assert.deepEqual(config.services["server-2"].networks, { front: null, back: null });
    validateTopology(config, [scenario]);

    for (const engine of engines) {
      assert.deepEqual(config.services[engine].networks, { back: null });
      const exposed = structuredClone(config);
      exposed.services[engine].networks.front = null;
      assert.throws(() => validateTopology(exposed, [scenario]), { code: "EXTRA_NETWORK" });
      const published = structuredClone(config);
      published.services[engine].ports = [{ target: 3306, published: "3306" }];
      assert.throws(() => validateTopology(published, [scenario]), { code: "PORT" });
    }
    const extra = structuredClone(config);
    const unrelated = paired ? "postgres" : scenario === "db-mysql" ? "mariadb" : "mysql";
    extra.services[unrelated] = resolveCompose([`db-${unrelated}`]).services[unrelated];
    assert.throws(() => validateTopology(extra, [scenario]), { code: "SERVICES" });
  });
}

for (const scenario of ["sessions", "reopen"]) {
  await test(`${scenario} gives only prod a route to PostgreSQL`, () => {
    const selection = [scenario];
    const config = resolveCompose(selection);
    assert.doesNotThrow(() => validateTopology(config, selection));
    assert.deepEqual(Object.keys(config.services).sort(), [
      "postgres",
      "server-1",
      "server-2",
      "test-runner",
    ]);
    assert.deepEqual(config.services.postgres.networks, { back: null });
    assert.deepEqual(config.services["server-1"].networks, { back: null, front: null });
    assert.deepEqual(config.services["server-2"].networks, { front: null });
    assert.deepEqual(config.services["test-runner"].networks, { front: null });
  });
}
