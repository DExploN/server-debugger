import { registerHooks } from "node:module";

const source = new URL("../../src/", import.meta.url).href;
const fixtures = new URL("../fixtures/", import.meta.url).href;
const integration = new URL("./", import.meta.url).href;

export function registerSourceImports() {
  return registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL;
      if (
        parent &&
        (parent.startsWith(source) ||
          parent.startsWith(fixtures) ||
          parent.startsWith(integration)) &&
        /^\.\.?\//.test(specifier) &&
        (!/\.[a-z]+$/i.test(specifier) || specifier.endsWith(".js"))
      ) {
        return nextResolve(`${specifier.replace(/\.js$/, "")}.ts`, context);
      }
      return nextResolve(specifier, context);
    },
  });
}
