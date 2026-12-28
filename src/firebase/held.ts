// Which fields a rule holds on to: ones that have to stay as they were, and ones nobody may send.
import { callsOwn, refOf, type Env, type State } from "./solve.js";
import type { Expr } from "./rules.js";

export interface Held {
  /** Compared with what they were: request.resource.data.likes == resource.data.likes. */
  same: Set<string>;
  /** Refused whenever they're sent, whatever's in them: !('likes' in request.resource.data). */
  barred: Set<string>;
}

/**
 * What a condition says about one field at a time. One that's refused only unless it's right, like
 * !('tags' in …) || tags.size() < 6, isn't held: it may be sent, and left out.
 */
export function heldIn(condition: Expr, env: Env, st: State, out: Held): void {
  const names = (e: Expr): string[] => (e.k === "list" ? e.items : [e]).flatMap((x) => (x.k === "lit" && typeof x.v === "string" ? [x.v] : []));
  const method = (e: Expr, name: string): Expr | undefined => (e.k === "call" && e.fn.k === "get" && e.fn.name === name ? e.fn.of : undefined);
  const sent = (e: Expr, at: Env): boolean => {
    const ref = refOf(method(e, "keys") ?? e, at, st);
    return ref?.in === "fresh" && !ref.path.length;
  };
  const walk = (e: Expr, at: Env, not: boolean, either: boolean, deep: number): void => {
    if (deep > 40) return;
    const on = (x: Expr, no = not, or = either) => walk(x, at, no, or, deep + 1);
    const mine = callsOwn(e, at);
    if (mine) return walk(mine.result, mine.env, not, either, deep + 1);
    if (e.k === "id") {
      const b = at.bound?.get(e.name);
      return b && walk(b.expr, b.env, not, either, deep + 1);
    }
    if (e.k === "un" && e.op === "!") return on(e.e, !not);
    if (e.k === "if") return [e.c, e.t, e.e].forEach((x) => on(x, not, true));
    if (e.k === "bin" && (e.op === "&&" || e.op === "||")) return [e.a, e.b].forEach((x) => on(x, not, either || (e.op === "||") !== not));
    if (e.k === "bin" && (e.op === "==" || e.op === "!=")) {
      const [lit, other] = e.a.k === "lit" ? [e.a, e.b] : [e.b, e.a];
      if (lit.k === "lit" && typeof lit.v === "boolean") return on(other, not !== ((e.op === "==") !== lit.v));
      const [a, b] = [refOf(e.a, at, st), refOf(e.b, at, st)];
      const pair = a && b && a.path.length === 1 && b.path.length === 1 && a.path[0] === b.path[0] && [a.in, b.in].sort().join() === "fresh,old";
      if (pair && (e.op === "==") !== not) out.same.add(a.path[0]!);
      return;
    }
    if (!not) return;
    if (e.k === "bin" && e.op === "in" && sent(e.b, at) && !either) return names(e.a).forEach((n) => out.barred.add(n));
    const of = method(e, "hasAny");
    if (!of || e.k !== "call" || !e.args[0]) return;
    if (sent(of, at)) {
      if (!either) names(e.args[0]).forEach((n) => out.barred.add(n));
    } else if (method(of, "changedKeys") || method(of, "affectedKeys")) names(e.args[0]).forEach((n) => out.same.add(n));
  };
  walk(condition, env, false, false, 0);
}
