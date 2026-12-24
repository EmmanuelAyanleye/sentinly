// A fix says what to write instead of the whole line, so pasting it takes nothing else away. One line
// may let several things through: then their fixes become one.
import type { Op } from "./rules.js";

const ALL: Op[] = ["get", "list", "create", "update", "delete"];
const WORDS: Record<string, Op[]> = { read: ["get", "list"], write: ["create", "update", "delete"] };
export const INSTEAD = "Instead of this line, write: ";
const IF_NOT = " If that isn't meant either, write: ";

/** What each operation asks for. One that isn't there isn't allowed by this line. */
export type Conditions = Partial<Record<Op, string>>;

export const saidOps = (ops: Op[]): string => {
  const [read, write] = [ops.includes("get") && ops.includes("list"), ["create", "update", "delete"].every((o) => ops.includes(o as Op))];
  return [...(read ? ["read"] : ops.filter((o) => o === "get" || o === "list")), ...(write ? ["write"] : ops.filter((o) => o !== "get" && o !== "list"))].join(", ");
};

/** "allow read: if a; allow write: if b;" */
export function sayLines(conditions: Conditions): string {
  const byCondition = new Map<string, Op[]>();
  for (const op of ALL) if (conditions[op] !== undefined) byCondition.set(conditions[op], [...(byCondition.get(conditions[op]) ?? []), op]);
  return [...byCondition].map(([condition, ops]) => `allow ${saidOps(ops)}: if ${condition};`).join(" ");
}

/** The lines at the start of this, and what comes after them. */
function readLines(text: string): { conditions: Conditions; rest: string } {
  const conditions: Conditions = {};
  let rest = text;
  for (let m; (m = /^\s*allow ([a-z, ]+): if ([^;]+);/.exec(rest)); rest = rest.slice(m[0].length)) {
    for (const op of m[1]!.split(",").flatMap((w) => WORDS[w.trim()] ?? [w.trim() as Op])) conditions[op] = m[2]!;
  }
  return { conditions, rest: rest.trim() };
}

const same = (a: string | undefined, b: string | undefined) => a?.replace(/\s+/g, " ") === b?.replace(/\s+/g, " ");
const once = (list: string[]) => [...new Set(list.filter(Boolean))].join(" ");

/** One fix for everything a rule lets through, from the fixes for each thing. */
export function oneFix(allow: string, all: string[]): string {
  const fixes = [...new Set(all)];
  const strict = fixes.filter((f) => f.includes(" is stricter about "));
  const first = strict[0] ?? fixes[0] ?? "";
  const now = readLines(`${/:\s*if\b/.test(allow) ? allow : `${allow}: if true`};`);
  // With a ";" in a condition's own text there's no telling where it ends.
  if (fixes.length < 2 || now.rest) return first;
  const parts = fixes.filter((f) => f.includes(INSTEAD)).map((f) => {
    const at = f.indexOf(INSTEAD);
    const { conditions, rest } = readLines(f.slice(at + INSTEAD.length));
    return { why: f.slice(0, at).trim(), changed: ALL.filter((op) => !same(conditions[op], now.conditions[op])), conditions, rest, strict: strict.includes(f) };
  });
  const joined = (list: typeof parts, from: Conditions) => {
    const conditions = { ...from };
    const done = new Set<Op>();
    for (const p of list) {
      for (const op of p.changed) {
        if (done.has(op)) continue;
        done.add(op);
        if (p.conditions[op] === undefined) delete conditions[op];
        else conditions[op] = p.conditions[op];
      }
    }
    return { conditions, done: [...done], said: `${sayLines(conditions)} ${once(list.map((p) => p.rest))}`.trim() };
  };
  const [locks, plain] = [parts.filter((p) => p.strict), parts.filter((p) => !p.strict)];
  if (strict.length && !locks.length) return first;
  if (locks.length) {
    const closed = joined(locks, now.conditions);
    // On top of that, so what's closed there stays closed. What's taken out altogether has nothing left to say.
    const others = joined(plain.map((p) => ({ ...p, changed: p.changed.filter((op) => closed.conditions[op] !== undefined) })), closed.conditions);
    const verbs = [others.done.some((o) => WORDS.read!.includes(o)) ? "read" : "", others.done.some((o) => WORDS.write!.includes(o)) ? "change" : ""].filter(Boolean).join(" and ");
    return `${once(locks.map((p) => p.why))} ${INSTEAD}${closed.said}${verbs ? ` Everybody this lets in can still ${verbs} ${locks.some((p) => p.why.includes(" out of it.")) ? "the others" : "them"}.${IF_NOT}${others.said}` : ""}`;
  }
  if (!parts.length) return first;
  const NOBODYS = /^(Nothing in .+? says whose it is, so everybody this lets in can )(read|write in) all of them\./;
  const whys = parts.map((p) => p.why);
  const read = whys.findIndex((w) => NOBODYS.exec(w)?.[2] === "read");
  const write = whys.findIndex((w) => NOBODYS.exec(w)?.[2] === "write in");
  const why = read >= 0 && write >= 0 ? whys.filter((_, i) => i !== read).map((w) => w.replace(NOBODYS, "$1read and write in all of them.")) : whys;
  return `${once(why)} ${INSTEAD}${joined(parts, now.conditions).said}`;
}
