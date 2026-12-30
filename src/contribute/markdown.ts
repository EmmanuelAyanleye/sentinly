// Code in Markdown, around text that somebody else wrote. A block ends at the first line with as many
// backticks as it began with, so what's in it decides how many that has to be.

/** One more backtick than the longest run of them in there, and no fewer than `least`. */
const marksFor = (text: string, least: number): string => {
  let most = 0;
  for (const m of text.matchAll(/`+/g)) most = Math.max(most, m[0].length);
  return "`".repeat(Math.max(least, most + 1));
};

/** A block of code that nothing in it can end. */
export function block(text: string, lang = ""): string {
  const marks = marksFor(text, 3);
  return `${marks}${lang}\n${text}\n${marks}`;
}

/** `code`, inside a sentence. */
export function inline(text: string): string {
  const one = text.replace(/\s*[\r\n]+\s*/g, " ");
  if (!one.includes("`")) return `\`${one}\``;
  const marks = marksFor(one, 1);
  return `${marks} ${one} ${marks}`;
}

/** The lines outside of any block of code, and the backticks (or tildes) of one that nothing closes. */
export function outsideBlocks(text: string): { lines: string[]; open?: string } {
  const lines: string[] = [];
  let open: string | undefined;
  for (const line of text.split(/\r\n|\r|\n/)) {
    const marks = /^\s*(?:>\s?|[-*+]\s+|\d+[.)]\s+)*(`{3,}|~{3,})(.*)$/.exec(line);
    if (open !== undefined) {
      if (marks && marks[1]![0] === open[0] && marks[1]!.length >= open.length && !marks[2]!.trim()) open = undefined;
    } else if (marks && !(marks[1]!.startsWith("`") && marks[2]!.includes("`"))) open = marks[1]!;
    else lines.push(line);
  }
  return { lines, ...(open === undefined ? {} : { open }) };
}

/** The same text, with a block of code that was left open closed. So what comes after it isn't in it. */
export function closed(text: string): string {
  const { open } = outsideBlocks(text);
  return open === undefined ? text : `${text.trimEnd()}\n${open}`;
}
