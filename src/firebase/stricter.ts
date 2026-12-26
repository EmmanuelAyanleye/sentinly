// Firestore lets somebody in when any rule does. So a strict rule for one document does nothing while a
// looser one covers it too, and whoever wrote the strict one meant that document to be closed.
import { covers, narrower, type Allow, type Op, type Rules } from "./rules.js";

export interface Locked {
  /** The stricter rule: the first one, when there are more. */
  by: Allow;
  /** The one document it's about, where the looser rule has a name instead: in {doc}, "stripe". */
  ids: string[];
  /** That name, and where in the path it is. */
  name?: string;
}

/** Does this rule let the caller in, on that document? Undefined when that can't be told. */
export type LetsIn = (allow: Allow, vars: Record<string, string>, doc: string[]) => boolean | undefined;

const isLit = (a: Allow, i: number): string | undefined => {
  const s = a.path[i];
  return s && "lit" in s ? s.lit : undefined;
};

/**
 * The stricter rules for a document that a looser one lets the caller into. For a list, also those for one
 * document in it. A looser rule that was written for a smaller part than the stricter one was meant to open
 * it, and rules in one match block are written to add up.
 */
export function stricterThan(rules: Rules, loose: Allow, op: Op, doc: string[], letsIn: LetsIn): Locked | undefined {
  const about = (a: Allow) => a.ops.includes(op) || (op === "list" && a.ops.includes("get"));
  const others = rules.allows.filter((a) => a.scope !== loose.scope && about(a) && !narrower(loose.path, a.path));
  /** Every rule for it keeps the caller out, and there's at least one. */
  const lockOn = (at: string[]): Allow | undefined => {
    const on = others.flatMap((a) => {
      const vars = covers(a.path, at);
      return vars ? [{ a, yes: letsIn(a, Object.fromEntries(vars), at) }] : [];
    });
    return on.some((x) => x.yes === true) ? undefined : on[0]?.a;
  };

  const last = doc.length - 1;
  const inList = op === "list" ? [...new Set(others.flatMap((a) => (a.path.length === doc.length ? (isLit(a, last) ?? []) : [])))] : [];
  const by = lockOn(doc) ?? inList.map((id) => lockOn([...doc.slice(0, last), id])).find(Boolean);
  if (!by) return undefined;

  // Where the looser rule has a name and the stricter one a document's own id, that id can be left out of it.
  const free = by.path.length === loose.path.length && !loose.path.some((s) => "rest" in s && s.rest) ? by.path.flatMap((s, i) => ("lit" in s && isLit(loose, i) === undefined ? [i] : [])) : [];
  if (free.length !== 1) return { by, ids: [] };
  const [at] = free as [number];
  const named = [...new Set(rules.allows.flatMap((a) => (a.path.length === by.path.length && a.path.every((s, i) => i === at || ("lit" in s ? s.lit : "") === (isLit(by, i) ?? "")) ? (isLit(a, at) ?? []) : [])))];
  const ids = named.filter((id) => lockOn([...doc.slice(0, at), id, ...doc.slice(at + 1)]));
  const slot = loose.path[at]!;
  return { by, ids, ...("name" in slot ? { name: slot.name } : {}) };
}
