import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readWorkspaceInput, workspaceMounts } from "../tests/environment/inputs.mjs";

const [destination, ...inputs] = process.argv.slice(2);

function copyInput(relativePath, content) {
  const target = join(destination, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content, { flag: "wx" });
}

if (inputs.length === 0) {
  workspaceMounts(process.cwd(), copyInput);
  mkdirSync(join(destination, "node_modules"));
} else {
  for (const input of inputs) copyInput(input, readWorkspaceInput(input));
}
