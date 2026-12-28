// Text that comes from a repo somebody else wrote, before it's shown in a terminal or saved.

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
  const lines = plain(text).split("\n").map((l) => l.trimEnd());
  const errors = [...new Set(lines.filter((l) => /\berr(or)?\b|\bfailed\b|not found|cannot find/i.test(l) && !/^\s+at |complete log of this run|npm error$/i.test(l)))];
  return errors.length ? tail(errors.slice(0, 8).join("\n"), 8) : tail(text);
}

/** The same for everything in a result. */
export function clean<T>(value: T): T {
  if (typeof value === "string") return plain(value) as T;
  if (Array.isArray(value)) return value.map(clean) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [plain(k), clean(v)])) as T;
  return value;
}
