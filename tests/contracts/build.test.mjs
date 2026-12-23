import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkImports } from "../../scripts/check-imports.mjs";

const fixtureRoot = fileURLToPath(new URL("../fixtures/imports/", import.meta.url));

await test("build boundaries", () => {
  const good = join(fixtureRoot, "renderer/good.ts");
  const bad = join(fixtureRoot, "renderer/bad.ts");
  const lazy = join(fixtureRoot, "renderer/lazy.ts");

  assert.deepEqual(checkImports([good]), []);
  assert.match(checkImports([bad]).join("\n"), /bad.*barrel.*node:fs/);
  assert.match(checkImports([lazy]).join("\n"), /lazy.*node:fs/);
  assert.throws(() => checkImports([]));
});

await test("renderer cannot acquire Node globals through a Vite type import", () => {
  const browser = join(fixtureRoot, "renderer/browser.tsx");
  const bootstrap = join(fixtureRoot, "renderer/bootstrap.tsx");

  assert.deepEqual(checkImports([browser]), []);
  assert.match(
    checkImports([bootstrap]).join("\n"),
    /^Forbidden ambient declarations: renderer\/bootstrap\.tsx -> Node \(.+\)$/m,
  );
});

await test("domain cannot add the DOM library through a reference directive", () => {
  const pure = join(fixtureRoot, "domain/pure.ts");
  const dom = join(fixtureRoot, "domain/dom.ts");

  assert.deepEqual(checkImports([pure]), []);
  assert.match(
    checkImports([dom]).join("\n"),
    /^Forbidden ambient declarations: domain\/dom\.ts -> DOM \(.+\)$/m,
  );
});

await test("a standalone file in an unknown layer cannot import main", () => {
  const main = join(fixtureRoot, "main/bootstrap.ts");
  const unreachable = join(fixtureRoot, "shared/unreachable.ts");

  assert.deepEqual(checkImports([main]), []);
  assert.match(
    checkImports([unreachable]).join("\n"),
    /^Unknown source layer: shared\/unreachable\.ts$/m,
  );
});
