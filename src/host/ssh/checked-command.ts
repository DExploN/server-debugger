import type { PreparedCommand } from "../../application/ports";
import { commandParts } from "../../application/command-input";
import type { CommandArgument, CommandCall, CommandStage } from "../../contracts/command";
import { quoteWord } from "./word";

export function checkedCommand({ input, composition }: PreparedCommand): string {
  function argument(word: CommandArgument) {
    const parts = commandParts(word);
    const literal = parts.map((part) => {
      if (typeof part === "string") return part;
      if ("_raw" in part) return part._raw;
    });
    if (literal.every((part) => part !== undefined)) return quoteWord(literal.join(""));
    return parts
      .map((part) => {
        if (typeof part === "string") return quoteWord(part);
        if ("_raw" in part) return quoteWord(part._raw);
        return `"$(${fragment(part._substitution)})"`;
      })
      .join("");
  }

  function wordsFor(call: CommandStage): string[] {
    const command = composition.command(call);
    const words = command.args.map((word, index) =>
      command.separator && index === command.operandIndex - 1 ? "--" : argument(word),
    );
    if (!command.separator && command.operandIndex < words.length)
      words.splice(command.operandIndex, 0, "--");
    return [
      ...(command.elevated ? ["sudo", "-n", "-k", "--"] : []),
      command.executable,
      ...(command.prefix ?? []),
      ...words,
    ];
  }

  function fragment(call: CommandCall): string {
    if (call.kind === "pipeline") return call.args.map(fragment).join(" | ");
    const words = wordsFor(call);
    if (call.kind === "dockerExec") words.push(...wordsFor(call.args[1]));
    const stderr = composition.composed ? " 2>/dev/null" : "";
    return words.join(" ") + stderr;
  }

  const command = fragment(input.command);
  return composition.composed ? command : `exec ${command}`;
}
