// What a program said, made fit to show: in a terminal, short, and with the part that explains it.

/** Without what could move the cursor, recolour the terminal or reorder the line. */
export const plain = (text: string): string =>
  text
    .replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");

/** The last lines of what a program said, short enough to read. */
export const tail = (text: string, lines = 12): string =>
  plain(text)
    .split("\n")
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .slice(-lines)
    .map((l) => (l.length > 240 ? `${l.slice(0, 240)}…` : l))
    .join("\n");

/** The lines of a failed command that say what went wrong. Without any, the last ones. */
export function whatFailed(text: string): string {
  const lines = plain(text).split("\n").map((l) => l.trimEnd()).filter((l) => l && !AROUND.test(l));
  const errors = [...new Set(lines.filter((l) => SAYS_WHY.test(l)))];
  return tail((errors.length ? errors.slice(0, 8) : lines).join("\n"), 8);
}

/** Where in the code it happened, and what package managers print around any failure. */
const AROUND = /^(\[\w-]+\] )?\s*at (async |new )?\S.*(\(|:\d+)|^Node\.js v\d|complete log of this run|^npm (error|ERR!)( (code \d+|path .*|workspace .*|location .*|command .*))?$|^\s*\^+$|^> /i;
const SAYS_WHY = /\berr(or)?\b|\w+Error\b|\bfailed\b|not found|cannot find|can't find|missing|required|^\s*"?message"?: /i;
