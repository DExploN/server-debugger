import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { projectWorkspace, readProjectSettings } from "../../src/host/codex/settings";

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "codex-settings-"));
  const profile = join(home, ".codex");
  const root = join(home, "repo");
  const cwd = join(root, "workspace");
  for (const dir of [
    profile,
    join(root, ".git"),
    join(root, "scripts"),
    join(cwd, "docs"),
    join(cwd, "plugins"),
  ]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(join(root, "scripts/start-isolated.mjs"), "");
  for (const [base, name] of [
    [root, "parent"],
    [cwd, "diagnostic"],
  ] as const) {
    await mkdir(join(base, ".codex"));
    await mkdir(join(base, ".agents/skills", name), { recursive: true });
    await writeFile(join(base, "AGENTS.md"), name);
    await writeFile(
      join(base, ".agents/skills", name, "SKILL.md"),
      `---\nname: ${name}\ndescription: ${name}\n---\n${name}`,
    );
  }
  await writeFile(
    join(root, ".codex/config.toml"),
    'model = "parent"\n[mcp_servers.same]\ncommand="parent"',
  );
  const common = join(cwd, ".codex/config.toml");
  const local = join(cwd, ".codex/local.toml");
  await writeFile(common, "");
  const env = { SD_PLUGIN_PROJECT: root, SD_CODEX_MODEL: "parent" };
  const workspace = await projectWorkspace(false, root, env);
  return {
    home,
    profile,
    root,
    cwd,
    common,
    local,
    env,
    workspace,
    read: () => readProjectSettings(workspace, profile),
  };
}

it("reads independent model defaults and MCP origins only from the three Codex layers", async ({
  onTestFinished,
}) => {
  const { home, profile, root, cwd, common, local, env, workspace, read } = await fixture();
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  expect(await projectWorkspace(true, home, env)).toEqual(workspace);
  const empty = await read();
  expect(empty.settings).toEqual({ cwd, revision: expect.any(String) });
  const global = join(profile, "config.toml");
  await writeFile(
    global,
    `model="global"
model_reasoning_effort="low"
[projects."${root}"]
trust_level="trusted"
[projects."${cwd}"]
trust_level="trusted"
[mcp_servers.same]
command="global"`,
  );
  expect((await read()).settings).toMatchObject({ model: "global", model_reasoning_effort: "low" });
  await writeFile(
    common,
    'model="shared"\nmodel_reasoning_effort="medium"\n[mcp_servers.same]\nargs=["shared"]',
  );
  const shared = await read();
  expect(shared.settings).toMatchObject({ model: "shared", model_reasoning_effort: "medium" });
  for (const [text, model, effort] of [
    ['model="personal"\nmodel_reasoning_effort="high"', "personal", "high"],
    ['model="personal"', "personal", "medium"],
    ['model_reasoning_effort="high"', "shared", "high"],
    ["", "shared", "medium"],
  ] as const) {
    const content = text + "\n[mcp_servers.same]\nenabled=false";
    await writeFile(local, content);
    const { settings, layers } = await read();
    expect(settings).toEqual({
      cwd,
      revision: expect.any(String),
      model,
      model_reasoning_effort: effort,
    });
    expect(settings.revision).not.toBe(shared.settings.revision);
    expect(layers.map(({ source, mcp }) => [source, mcp.same])).toEqual([
      ["$CODEX_HOME/config.toml", { command: "global" }],
      ["workspace/.codex/config.toml", { args: ["shared"] }],
      ["workspace/.codex/local.toml", { enabled: false }],
    ]);
    expect(await readFile(local, "utf8")).toBe(content);
  }
});

it("rejects foreign roots, substituted workspace and unsafe settings without leaking values", async ({
  onTestFinished,
}) => {
  const { home, root, cwd, profile, common, local, env, read } = await fixture();
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, "workspace"));
  await expect(projectWorkspace(false, home, env)).rejects.toThrow("workspace");
  await expect(projectWorkspace(true, root, {})).rejects.toThrow("workspace");
  await expect(
    readProjectSettings(await projectWorkspace(false, root), join(root, ".codex")),
  ).rejects.toThrow("overlaps");
  for (const [path, key] of [
    [local, "sandbox_mode"],
    [common, "model_provider"],
    [join(profile, "config.toml"), "openai_base_url"],
    [local, "unknown"],
  ] as const) {
    await writeFile(path, key + '="SECRET"');
    await expect(read()).rejects.toThrow(
      new RegExp("^Unsupported field " + key + " in .*toml\\.$"),
    );
    await writeFile(path, "");
  }
  await writeFile(local, 'model="SECRET');
  await expect(read()).rejects.toThrow("Invalid TOML in workspace/.codex/local.toml.");
  await rm(local);
  await symlink(common, local);
  await expect(read()).rejects.toThrow("Cannot read workspace/.codex/local.toml");
  await rm(common);
  await expect(read()).rejects.toThrow("Cannot read workspace/.codex/config.toml");
  await rename(cwd, join(root, "old"));
  await expect(projectWorkspace(true, root, env)).rejects.toThrow("workspace");
  await symlink(root, cwd);
  await expect(projectWorkspace(false, root)).rejects.toThrow("workspace");
  await rm(cwd);
  await mkdir(cwd);
  await expect(read()).rejects.toThrow("workspace changed");
});
