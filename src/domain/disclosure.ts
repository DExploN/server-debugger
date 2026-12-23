export type DataClass = "public" | "private" | "secret";

export function classify(sources: readonly DataClass[]): DataClass {
  let classification: DataClass = sources.length === 0 ? "private" : "public";
  for (const source of sources) {
    if (source === "secret") return "secret";
    if (source !== "public") classification = "private";
  }
  return classification;
}

function utf8Width(character: string): number {
  if (character.length === 2) return 4;
  const codeUnit = character.charCodeAt(0);
  if (codeUnit >= 0x800) return 3;
  if (codeUnit >= 0x80) return 2;
  return 1;
}

export function utf8Size(value: string): number {
  let bytes = 0;
  for (const character of value) bytes += utf8Width(character);
  return bytes;
}

export function truncateValue(
  value: string,
  maxBytes: number,
): { value: string; truncated: boolean } {
  let bytes = 0;
  let end = 0;
  for (const character of value) {
    bytes += utf8Width(character);

    if (!(bytes <= maxBytes)) return { value: value.slice(0, end), truncated: true };
    end += character.length;
  }
  return { value, truncated: false };
}
