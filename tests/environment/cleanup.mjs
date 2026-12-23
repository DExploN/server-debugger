import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";

const projectLabel = "com.docker.compose.project";
const timeout = 30_000;

function resourceIds(stdout) {
  const ids = stdout.trim().split(/\r?\n/).filter(Boolean);
  if (ids.some((id) => !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id))) {
    throw new Error("Invalid Docker resource identifier");
  }
  return ids;
}

export async function cleanupRun({ runId, composeFile, config, docker }) {
  const validProject =
    typeof runId === "string" &&
    /^sd-run-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(runId);
  const project = validProject ? runId : "<invalid>";
  const remaining = [];
  const failures = [];
  const call = async (args) => docker(args, { timeout });
  const projectFilter = ["--filter", `label=${projectLabel}=${project}`];
  const list = (kind, ...filters) =>
    call([kind, "ls", ...filters, "--format", "{{.Name}}"]).then(resourceIds);

  if (validProject) {
    let stage = "confirm project and frozen Compose configuration";
    try {
      if (config?.name !== project || typeof composeFile !== "string" || !isAbsolute(composeFile)) {
        throw new Error();
      }
      const compose = [
        "compose",
        "--env-file",
        "/dev/null",
        "-p",
        project,
        "-f",
        composeFile,
        "--profile",
        "*",
      ];
      const frozen = await readFile(composeFile, "utf8");
      const resolved = JSON.parse(frozen);
      if (!isDeepStrictEqual(resolved, config) || JSON.stringify(resolved).includes("$")) {
        throw new Error();
      }

      // Compose down can remove a volume by name, regardless of who created it.
      for (const [kind, resources] of [
        ["network", resolved.networks],
        ["volume", resolved.volumes],
      ]) {
        stage = `confirm ${kind} ownership`;
        for (const [key, resource] of Object.entries(resources ?? {})) {
          const name = `${project}_${key}`;
          if (!/^[a-z0-9_-]+$/.test(key) || resource?.name !== name || resource.external) {
            throw new Error();
          }
          const filter = ["--filter", `name=${name}`];
          const existing = (await list(kind, ...filter)).filter((id) => id === name);
          if (existing.length) {
            const owned = await list(
              kind,
              ...filter,
              ...projectFilter,
              "--filter",
              `label=com.docker.compose.${kind}=${key}`,
            );
            if (existing.length !== 1 || owned.filter((id) => id === name).length !== 1) {
              throw new Error();
            }
          }
        }
      }

      stage = "run Compose down";
      await call([...compose, "down", "-v"]);
    } catch {
      failures.push(`could not ${stage}`);
    }

    const inventories = [
      {
        kind: "container",
        read: async () => resourceIds(await call(["ps", "-aq", ...projectFilter])),
      },
      {
        kind: "network",
        read: async () => resourceIds(await call(["network", "ls", "-q", ...projectFilter])),
      },
      { kind: "volume", read: () => list("volume", ...projectFilter) },
    ];
    const results = await Promise.allSettled(inventories.map(({ read }) => read()));
    for (const [index, result] of results.entries()) {
      const { kind } = inventories[index];
      if (result.status === "fulfilled") {
        remaining.push(...result.value.sort().map((id) => `${kind}:${id}`));
      } else {
        failures.push(`could not list ${kind} resources`);
      }
    }
  } else {
    failures.push("invalid project name");
  }

  if (remaining.length) failures.push(`remaining resources: ${remaining.join(", ")}`);
  if (failures.length) {
    throw Object.assign(new Error(`Cleanup for ${project} failed. ${failures.join(". ")}`), {
      code: "CLEANUP",
      remaining,
    });
  }
}
