// The blanks `sentinly init` leaves for the developer: "<FILL IN …>".

export const BLANK = "<FILL IN";

/** Lines that still hold a blank in a value, as "line N: …". A blank inside a comment is only a hint. */
export function findBlanks(text: string): string[] {
  return text
    .split("\n")
    .map((line, i) => ({ line, n: i + 1 }))
    .filter(({ line }) => {
      const at = line.indexOf(BLANK);
      const hash = line.search(/(^|\s)#/);
      return at !== -1 && (hash === -1 || at < hash);
    })
    .map(({ line, n }) => `line ${n}: ${line.trim()}`);
}
