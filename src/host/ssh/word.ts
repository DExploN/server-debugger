export function quoteWord(word: string): string {
  return "'" + word.replaceAll("'", "'\\''") + "'";
}
