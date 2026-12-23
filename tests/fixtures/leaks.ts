import { Buffer } from "node:buffer";

export function leakSites(outputs: Record<string, unknown>, markers: string[]): string[] {
  const matches = (text: string) => markers.some((marker) => marker && text.includes(marker));

  return Object.entries(outputs)
    .filter(([, output]) => {
      const seen = new WeakSet<object>();
      function containsMarker(value: unknown): boolean {
        if (typeof value === "string") return matches(value);
        if (value === null || typeof value !== "object" || seen.has(value)) return false;
        seen.add(value);

        const bytes = ArrayBuffer.isView(value)
          ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
          : value instanceof ArrayBuffer
            ? Buffer.from(value)
            : undefined;
        if (bytes && markers.some((marker) => marker && bytes.includes(marker))) return true;

        const fields = value as Record<string, unknown>;
        return Object.getOwnPropertyNames(value).some(
          (key) => matches(key) || containsMarker(fields[key]),
        );
      }

      return containsMarker(output);
    })
    .map(([channel]) => channel);
}
