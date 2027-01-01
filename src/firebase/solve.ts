// Works out what a rule needs: the values that would make its condition true for somebody. It's how
// Sentinly makes records the rules accept, and finds the state a record has to be in for a hole to
// show. Nothing here decides a result: every guess is sent to the emulator, and its answer counts.
import { fillDays, SAMPLE_DAY } from "../actions/sample-date.js";
import { valuesFor } from "../copy/values.js";
import type { Expr, Op, Scope } from "./rules.js";
import { functionNamed } from "./rules.js";

export class Time {
  constructor(
    readonly ms: number,
    /** The moment of the request, which the database itself has to fill in. */
    readonly now = false,
  ) {}
}
export class Span {
  constructor(readonly ms: number) {}
}
export class DocPath {
  constructor(readonly path: string) {}
}
export class LatLng {
  constructor(
    readonly lat: number,
    readonly lng: number,
  ) {}
}
class Bag {
  constructor(readonly items: V[]) {}
}
class Diff {
  constructor(
    readonly after: Data,
    readonly before: Data,
  ) {}
}
/** resource, or what get() gives: a document rather than its fields. */
class Doc {
  constructor(
    readonly data: Data,
    readonly id: string,
    readonly path: string,
  ) {}
}
export type V = string | number | boolean | null | V[] | Data | Time | Span | DocPath | LatLng | Bag | Diff | Doc;
export interface Data {
  [field: string]: V;
}

/** Who a request is sent as. */
export interface Me {
  uid: string;
  /** What request.auth.token has beside the id, like email and custom claims. */
  token: Data;
}

export interface State {
  op: Op;
  me?: Me;
  /** What the names in the rule's path stand for. */
  vars: Record<string, string>;
  /** The document's own path. */
  path: string;
  /** resource.data and request.resource.data. */
  old: Data | null;
  fresh: Data | null;
  /** Other documents the rule looks at, by path. */
  docs: Record<string, Data | null>;
  limit: number;
}

/** A place a rule reads a value from. */
export interface Ref {
  in: "old" | "fresh" | "doc" | "var" | "token" | "limit";
  doc?: string;
  path: string[];
  /** Its path has something of the caller in it, like members[request.auth.uid]. */
  who?: boolean;
}

interface Val {
  v: V;
  /** Comes from who's asking. */
  who?: boolean;
}
type Bound = { expr: Expr; env: Env };
export interface Env {
  scope: Scope;
  bound?: Map<string, Bound>;
}

/** The rule stops there, as the database does on a missing field: it counts as refused. */
class Stop extends Error {}
/** Something this doesn't know. */
class Odd extends Error {}

export const isData = (v: V | undefined): v is Data => typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const own = (d: Data, k: string): V | undefined => (Object.hasOwn(d, k) ? d[k] : undefined);

export function sameValue(a: V, b: V): boolean {
  if (a instanceof Time && b instanceof Time) return a.now || b.now ? a.now === b.now : a.ms === b.ms;
  if (a instanceof Span && b instanceof Span) return a.ms === b.ms;
  if (a instanceof DocPath && b instanceof DocPath) return a.path === b.path;
  if (a instanceof Bag && b instanceof Bag) return a.items.length === b.items.length && a.items.every((x) => b.items.some((y) => sameValue(x, y)));
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => sameValue(x, b[i]!));
  if (isData(a) && isData(b)) return Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => Object.hasOwn(b, k) && sameValue(a[k]!, b[k]!));
  return a === b;
}

const itemsOf = (v: V): V[] | undefined => (Array.isArray(v) ? v : v instanceof Bag ? v.items : undefined);
const inside = (list: V[], v: V) => list.some((x) => sameValue(x, v));
const spanUnits: Record<string, number> = { w: 604_800_000, d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000, ms: 1, ns: 1e-6 };

export function typeOf(v: V): string {
  if (v === null) return "null";
  if (typeof v === "string") return "string";
  if (typeof v === "boolean") return "bool";
  if (typeof v === "number") return Number.isInteger(v) ? "int" : "float";
  if (Array.isArray(v)) return "list";
  if (v instanceof Time) return "timestamp";
  if (v instanceof Span) return "duration";
  if (v instanceof DocPath) return "path";
  if (v instanceof LatLng) return "latlng";
  if (v instanceof Bag) return "set";
  return "map";
}
const isType = (v: V, type: string) => typeOf(v) === type || (type === "number" && typeof v === "number");

const patterns = new Map<string, RegExp | undefined>();
function pattern(re: string): RegExp | undefined {
  if (!patterns.has(re)) {
    let made: RegExp | undefined;
    try {
      const [, flags = ""] = /^\(\?([imsU]+)\)/.exec(re) ?? [];
      made = new RegExp(`^(?:${re.replace(/^\(\?[imsU]+\)/, "").replace(/\[:alpha:\]/g, "A-Za-z").replace(/\[:alnum:\]/g, "A-Za-z0-9").replace(/\[:digit:\]/g, "0-9")})$`, flags.replace(/U/g, ""));
    } catch {
      made = undefined;
    }
    patterns.set(re, made);
  }
  return patterns.get(re);
}

// ---------- reading a condition ----------

const isName = (e: Expr, name: string, env: Env): boolean => e.k === "id" && e.name === name && !env.bound?.has(name);

/** The function an expression calls, when it's one of the file's own. */
export function callsOwn(e: Expr, env: Env): { env: Env; result: Expr } | undefined {
  if (e.k !== "call" || e.fn.k !== "id") return undefined;
  const found = functionNamed(env.scope, e.fn.name);
  if (!found) return undefined;
  const bound = new Map<string, Bound>();
  found.fn.params.forEach((p, i) => e.args[i] && bound.set(p, { expr: e.args[i]!, env }));
  const inner: Env = { scope: found.scope, bound };
  for (const l of found.fn.lets) {
    // Each let sees the ones before it.
    const seen: Env = { scope: found.scope, bound: new Map(bound) };
    bound.set(l.name, { expr: l.value, env: seen });
  }
  return { env: inner, result: found.fn.result };
}

let depth = 0;
/** Rules may not call themselves, but a file may be wrong. */
function deeper<T>(run: () => T): T {
  if (depth > 60) throw new Odd("too deep");
  depth++;
  try {
    return run();
  } finally {
    depth--;
  }
}

/** The document a path expression names, from the database's root: "users/abc". */
function docPath(e: Expr, env: Env, st: State): { path: string; who: boolean } {
  if (e.k === "id" && env.bound?.has(e.name)) return deeper(() => docPath(env.bound!.get(e.name)!.expr, env.bound!.get(e.name)!.env, st));
  const mine = callsOwn(e, env);
  if (mine) return deeper(() => docPath(mine.result, mine.env, st));
  // path("/databases/" + database + "/documents/...")
  if (e.k === "call" && e.fn.k === "id" && e.fn.name === "path" && e.args[0]) {
    const s = read(e.args[0], env, st);
    if (typeof s.v !== "string") throw new Stop();
    return { path: s.v.replace(/^\/?databases\/[^/]+\/documents\//, "").replace(/^\//, ""), who: Boolean(s.who) };
  }
  if (e.k !== "path") {
    const { v, who } = read(e, env, st);
    if (v instanceof DocPath) return { path: v.path, who: Boolean(who) };
    throw new Odd("path");
  }
  let who = false;
  const parts = e.parts.map((p) => {
    if (typeof p === "string") return p;
    const { v, who: from } = read(p, env, st);
    if (from) who = true;
    if (v instanceof DocPath) return v.path;
    if (typeof v !== "string") throw new Stop();
    return v;
  });
  const at = parts[0] === "databases" && parts[2] === "documents" ? parts.slice(3) : parts;
  return { path: at.join("/"), who };
}

const LOOKS_UP = new Set(["get", "getAfter"]);
const lookup = (e: Expr, env: Env, names = LOOKS_UP): Expr | undefined => (e.k === "call" && e.fn.k === "id" && names.has(e.fn.name) && !functionNamed(env.scope, e.fn.name) ? e.args[0] : undefined);

/** Where an expression reads from, whether or not there's anything there yet. */
export function refOf(e: Expr, env: Env, st: State): Ref | undefined {
  try {
    return deeper(() => findRef(e, env, st));
  } catch (err) {
    if (err instanceof Stop || err instanceof Odd) return undefined;
    throw err;
  }
}

/** A document: resource, request.resource or get(...). Its .data is where fields are. */
function wholeDoc(e: Expr, env: Env, st: State): Ref | undefined {
  if (e.k === "id" && env.bound?.has(e.name)) return deeper(() => wholeDoc(env.bound!.get(e.name)!.expr, env.bound!.get(e.name)!.env, st));
  const mine = callsOwn(e, env);
  if (mine) return deeper(() => wholeDoc(mine.result, mine.env, st));
  if (isName(e, "resource", env)) return { in: "old", path: [] };
  if (e.k === "get" && e.name === "resource" && isName(e.of, "request", env)) return { in: "fresh", path: [] };
  const at = lookup(e, env);
  if (!at) return undefined;
  const { path, who } = docPath(at, env, st);
  if (path === st.path && e.k === "call" && e.fn.k === "id") return e.fn.name === "get" ? { in: "old", path: [] } : { in: "fresh", path: [] };
  return { in: "doc", doc: path, path: [], ...(who ? { who } : {}) };
}

function findRef(e: Expr, env: Env, st: State): Ref | undefined {
  if (e.k === "id") {
    const b = env.bound?.get(e.name);
    if (b) return findRef(b.expr, b.env, st);
    return e.name in st.vars ? { in: "var", path: [e.name] } : undefined;
  }
  const mine = callsOwn(e, env);
  if (mine) return deeper(() => findRef(mine.result, mine.env, st));
  if (e.k === "get") {
    if (e.name === "data") {
      const doc = wholeDoc(e.of, env, st);
      if (doc) return doc;
    }
    if (e.name === "id" && wholeDoc(e.of, env, st)?.in !== "doc" && wholeDoc(e.of, env, st)) {
      const last = Object.keys(st.vars).at(-1);
      return last ? { in: "var", path: [last] } : undefined;
    }
    if (e.of.k === "get" && isName(e.of.of, "request", env)) {
      if (e.of.name === "auth" && e.name === "uid") return { in: "token", path: ["uid"], who: true };
      if (e.of.name === "auth" && e.name === "token") return { in: "token", path: [] };
      if (e.of.name === "query" && e.name === "limit") return { in: "limit", path: [] };
    }
  }
  const step = (of: Expr, name: string, who?: boolean): Ref | undefined => {
    const base = findRef(of, env, st);
    if (!base || base.in === "var" || base.in === "limit") return undefined;
    return { ...base, path: [...base.path, name], ...(who ? { who: true } : {}) };
  };
  if (e.k === "get") return step(e.of, e.name);
  if (e.k === "idx") {
    const key = read(e.i, env, st);
    return typeof key.v === "string" ? step(e.of, key.v, key.who) : undefined;
  }
  if (e.k === "call" && e.fn.k === "get" && e.fn.name === "get" && e.args.length === 2) {
    const key = read(e.args[0]!, env, st);
    if (typeof key.v === "string") return step(e.fn.of, key.v, key.who);
    if (Array.isArray(key.v) && key.v.every((k) => typeof k === "string")) {
      const base = findRef(e.fn.of, env, st);
      return base && base.in !== "var" ? { ...base, path: [...base.path, ...(key.v as string[])] } : undefined;
    }
  }
  if (e.k === "call" && e.fn.k === "id" && ["string", "debug", "int"].includes(e.fn.name) && e.args[0]) return findRef(e.args[0], env, st);
  return undefined;
}

const baseOf = (st: State, ref: Ref): Data | null | undefined => (ref.in === "old" ? st.old : ref.in === "fresh" ? st.fresh : ref.in === "doc" ? st.docs[ref.doc!] : ref.in === "token" ? tokenOf(st) : undefined);
const tokenOf = (st: State): Data | null => (st.me ? { ...st.me.token, uid: st.me.uid, sub: st.me.uid } : null);

/** What's at a place now. Undefined when there's nothing. */
export function valueAt(st: State, ref: Ref): V | undefined {
  if (ref.in === "var") return st.vars[ref.path[0]!];
  if (ref.in === "limit") return st.limit;
  let v: V | undefined = baseOf(st, ref) ?? undefined;
  for (const p of ref.path) {
    if (!isData(v)) return undefined;
    v = own(v, p);
  }
  return v;
}

/** The value of an expression, and whether it comes from who's asking. */
export function read(e: Expr, env: Env, st: State): Val {
  return deeper(() => value(e, env, st));
}

function value(e: Expr, env: Env, st: State): Val {
  switch (e.k) {
    case "lit":
      return { v: e.v };
    case "list": {
      const all = e.items.map((i) => read(i, env, st));
      return { v: all.map((x) => x.v), ...(all.some((x) => x.who) ? { who: true } : {}) };
    }
    case "map":
      return { v: Object.fromEntries(e.entries.map(({ key, value: x }) => [String(read(key, env, st).v), read(x, env, st).v])) };
    case "path": {
      const { path, who } = docPath(e, env, st);
      return { v: new DocPath(path), ...(who ? { who } : {}) };
    }
    case "un": {
      const x = read(e.e, env, st);
      if (e.op === "!") {
        if (typeof x.v !== "boolean") throw new Stop();
        return { v: !x.v };
      }
      if (typeof x.v !== "number") throw new Stop();
      return { v: -x.v };
    }
    case "if": {
      const c = read(e.c, env, st).v;
      if (typeof c !== "boolean") throw new Stop();
      return read(c ? e.t : e.e, env, st);
    }
    case "is":
      return { v: isType(read(e.e, env, st).v, e.type) };
    case "bin":
      return binary(e, env, st);
    case "slice":
    case "idx":
    case "get":
    case "id":
    case "call":
      return reached(e, env, st);
  }
}

function binary(e: Expr & { k: "bin" }, env: Env, st: State): Val {
  if (e.op === "||" || e.op === "&&") {
    const wins = e.op === "||";
    let stopped: unknown;
    for (const side of [e.a, e.b]) {
      try {
        const v = read(side, env, st).v;
        if (typeof v !== "boolean") throw new Stop();
        if (v === wins) return { v: wins };
      } catch (err) {
        if (!(err instanceof Stop || err instanceof Odd)) throw err;
        // What it doesn't know could have settled it.
        if (!(stopped instanceof Odd)) stopped = err;
      }
    }
    if (stopped) throw stopped;
    return { v: !wins };
  }
  const [a, b] = [read(e.a, env, st), read(e.b, env, st)];
  const who = a.who || b.who ? { who: true } : {};
  const [x, y] = [a.v, b.v];
  switch (e.op) {
    case "==":
      return { v: sameValue(x, y) };
    case "!=":
      return { v: !sameValue(x, y) };
    case "in": {
      const list = itemsOf(y);
      if (list) return { v: inside(list, x) };
      if (isData(y)) return { v: typeof x === "string" && Object.hasOwn(y, x) };
      throw new Stop();
    }
    case "<":
    case "<=":
    case ">":
    case ">=": {
      const n = (v: V) => (v instanceof Time || v instanceof Span ? v.ms : typeof v === "number" || typeof v === "string" ? v : undefined);
      const [p, q] = [n(x), n(y)];
      if (p === undefined || q === undefined || typeof p !== typeof q) throw new Stop();
      return { v: e.op === "<" ? p < q : e.op === "<=" ? p <= q : e.op === ">" ? p > q : p >= q };
    }
    default: {
      if (x instanceof Time && y instanceof Span) return { v: new Time(e.op === "-" ? x.ms - y.ms : x.ms + y.ms) };
      if (x instanceof Span && y instanceof Time && e.op === "+") return { v: new Time(x.ms + y.ms) };
      if (x instanceof Time && y instanceof Time && e.op === "-") return { v: new Span(x.ms - y.ms) };
      if (typeof x === "string" && typeof y === "string" && e.op === "+") return { v: x + y, ...who };
      if (typeof x !== "number" || typeof y !== "number") throw new Stop();
      return { v: e.op === "+" ? x + y : e.op === "-" ? x - y : e.op === "*" ? x * y : e.op === "/" ? x / y : x % y };
    }
  }
}

function reached(e: Expr, env: Env, st: State): Val {
  if (e.k === "id") {
    const b = env.bound?.get(e.name);
    if (b) return read(b.expr, b.env, st);
    if (e.name in st.vars) return { v: st.vars[e.name]! };
    if (e.name === "resource") return { v: docAt(st, { in: "old", path: [] }) };
    if (e.name === "database") return { v: "(default)" };
    throw new Odd(e.name);
  }
  const mine = callsOwn(e, env);
  if (mine) return read(mine.result, mine.env, st);
  const doc = wholeDoc(e, env, st);
  if (doc) return { v: docAt(st, doc) };
  if (e.k === "get" && isName(e.of, "request", env)) {
    if (e.name === "auth") return { v: st.me ? { uid: st.me.uid, token: tokenOf(st)! } : null, who: true };
    if (e.name === "time") return { v: new Time(NOW, true) };
    if (e.name === "method") return { v: st.op };
    if (e.name === "query") return { v: { limit: st.limit, offset: 0 } };
    if (e.name === "path") return { v: new DocPath(st.path) };
    throw new Odd(`request.${e.name}`);
  }
  // string(x) reads from where x is, but isn't the same value.
  const ref = e.k === "call" && e.fn.k === "id" ? undefined : findRef(e, env, st);
  if (ref && !(e.k === "call" && e.fn.k === "get")) {
    const v = valueAt(st, ref);
    if (v === undefined) {
      if (ref.in === "token" && !st.me) throw new Stop();
      throw new Stop();
    }
    // Everything the token says is who's asking. So is what their own document says.
    const who = ref.in === "token" || ref.who || (ref.in === "doc" && isMine(st, ref.doc!));
    return { v, ...(who ? { who: true } : {}) };
  }
  if (e.k === "call") return called(e, env, st);
  if (e.k === "slice") {
    const x = read(e.of, env, st).v;
    if (typeof x !== "string" && !Array.isArray(x)) throw new Stop();
    const n = (s: Expr | undefined) => (s ? Number(read(s, env, st).v) : undefined);
    return { v: x.slice(n(e.from) ?? 0, n(e.to)) };
  }
  if (e.k === "idx") {
    const [x, i] = [read(e.of, env, st), read(e.i, env, st)];
    if (x.v instanceof DocPath) return { v: x.v.path.split("/")[Number(i.v)] ?? "" };
    const at = Array.isArray(x.v) && typeof i.v === "number" ? x.v[i.v] : isData(x.v) && typeof i.v === "string" ? own(x.v, i.v) : undefined;
    if (at === undefined) throw new Stop();
    return { v: at, ...(x.who || i.who ? { who: true } : {}) };
  }
  if (e.k === "get") {
    const x = read(e.of, env, st);
    if (x.v instanceof Doc) {
      if (e.name === "data") return { v: x.v.data };
      if (e.name === "id") return { v: x.v.id };
      if (e.name === "__name__") return { v: new DocPath(x.v.path) };
    }
    if (!isData(x.v)) throw new Stop();
    const at = own(x.v, e.name);
    if (at === undefined) throw new Stop();
    return { v: at, ...(x.who ? { who: true } : {}) };
  }
  throw new Odd(e.k);
}

const isMine = (st: State, doc: string): boolean => Boolean(st.me && doc.split("/").some((p) => p === st.me!.uid || p === st.me!.token.email));

function docAt(st: State, ref: Ref): Doc | null {
  const data = baseOf(st, ref);
  const path = ref.in === "doc" ? ref.doc! : st.path;
  return data ? new Doc(data, path.split("/").at(-1)!, path) : null;
}

const NOW = Date.now();

function called(e: Expr & { k: "call" }, env: Env, st: State): Val {
  const args = () => e.args.map((a) => read(a, env, st));
  if (e.fn.k === "id") {
    const name = e.fn.name;
    if (name === "exists" || name === "existsAfter") {
      const { path } = docPath(e.args[0]!, env, st);
      return { v: Boolean(path === st.path ? (name === "exists" ? st.old : st.fresh) : st.docs[path]) };
    }
    const [x] = args();
    if (!x) throw new Odd(name);
    if (name === "debug") return x;
    if (name === "string") return { v: String(x.v), ...(x.who ? { who: true } : {}) };
    if (name === "int" || name === "float") {
      const n = Number(x.v);
      if (Number.isNaN(n)) throw new Stop();
      return { v: name === "int" ? Math.trunc(n) : n };
    }
    if (name === "bool") return { v: String(x.v) === "true" };
    throw new Odd(name);
  }
  if (e.fn.k !== "get") throw new Odd("call");
  const { name, of } = e.fn;
  if (of.k === "id" && !env.bound?.has(of.name) && !(of.name in st.vars)) {
    const a = args().map((x) => x.v);
    if (of.name === "timestamp" && name === "date") return { v: new Time(Date.UTC(Number(a[0]), Number(a[1]) - 1, Number(a[2]))) };
    if (of.name === "timestamp" && name === "value") return { v: new Time(Number(a[0])) };
    if (of.name === "duration" && name === "value") return { v: new Span(Number(a[0]) * (spanUnits[String(a[1])] ?? Number.NaN)) };
    if (of.name === "duration" && name === "time") return { v: new Span(Number(a[0]) * 3_600_000 + Number(a[1]) * 60_000 + Number(a[2]) * 1000) };
    if (of.name === "latlng" && name === "value") return { v: new LatLng(Number(a[0]), Number(a[1])) };
    if (of.name === "math" && ["abs", "ceil", "floor", "round", "sqrt", "pow"].includes(name)) return { v: (Math as unknown as Record<string, (...n: number[]) => number>)[name]!(...a.map(Number)) };
    if (["timestamp", "duration", "latlng", "math", "hashing"].includes(of.name)) throw new Odd(`${of.name}.${name}`);
  }
  const { v: x, who } = read(of, env, st);
  const from = who ? { who: true } : {};
  const a = args();
  const list = a[0] ? itemsOf(a[0].v) : undefined;
  if (typeof x === "string") {
    switch (name) {
      case "size":
        return { v: x.length };
      case "lower":
        return { v: x.toLowerCase(), ...from };
      case "upper":
        return { v: x.toUpperCase(), ...from };
      case "trim":
        return { v: x.trim(), ...from };
      case "split": {
        const re = pattern(String(a[0]!.v));
        if (!re) throw new Odd("split");
        return { v: x.split(new RegExp(re.source.slice(4, -2))), ...from };
      }
      case "replace": {
        const re = pattern(String(a[0]!.v));
        if (!re) throw new Odd("replace");
        return { v: x.replace(new RegExp(re.source.slice(4, -2), "g"), String(a[1]!.v)), ...from };
      }
      case "matches": {
        const re = pattern(String(a[0]!.v));
        if (!re) throw new Odd("matches");
        return { v: re.test(x) };
      }
    }
    throw new Odd(name);
  }
  if (x instanceof Diff) {
    const changed = Object.keys(x.after).filter((k) => Object.hasOwn(x.before, k) && !sameValue(x.after[k]!, x.before[k]!));
    const added = Object.keys(x.after).filter((k) => !Object.hasOwn(x.before, k));
    const removed = Object.keys(x.before).filter((k) => !Object.hasOwn(x.after, k));
    const keys: Record<string, string[]> = { affectedKeys: [...changed, ...added, ...removed], changedKeys: changed, addedKeys: added, removedKeys: removed, unchangedKeys: Object.keys(x.after).filter((k) => !changed.includes(k) && !added.includes(k)) };
    if (keys[name]) return { v: new Bag(keys[name]) };
    throw new Odd(name);
  }
  const items = itemsOf(x);
  if (items) {
    switch (name) {
      case "size":
        return { v: items.length };
      case "hasAll":
        if (list) return { v: list.every((i) => inside(items, i)) };
        break;
      case "hasAny":
        if (list) return { v: list.some((i) => inside(items, i)) };
        break;
      case "hasOnly":
        if (list) return { v: items.every((i) => inside(list, i)) };
        break;
      case "toSet":
        return { v: new Bag(items.filter((i, n) => !inside(items.slice(0, n), i))), ...from };
      case "concat":
        if (list) return { v: [...items, ...list], ...from };
        break;
      case "removeAll":
      case "difference":
        if (list) return { v: x instanceof Bag ? new Bag(items.filter((i) => !inside(list, i))) : items.filter((i) => !inside(list, i)) };
        break;
      case "intersection":
        if (list) return { v: new Bag(items.filter((i) => inside(list, i))) };
        break;
      case "union":
        if (list) return { v: new Bag([...items, ...list.filter((i) => !inside(items, i))]) };
        break;
      case "join":
        return { v: items.map(String).join(String(a[0]?.v ?? "")) };
    }
    throw new Odd(name);
  }
  if (x instanceof Time) {
    if (name === "toMillis") return { v: x.ms };
    if (name === "date") return { v: new Time(Math.floor(x.ms / 86_400_000) * 86_400_000) };
    const d = new Date(x.ms);
    const part: Record<string, number> = { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hours: d.getUTCHours(), minutes: d.getUTCMinutes(), seconds: d.getUTCSeconds() };
    if (name in part) return { v: part[name]! };
    throw new Odd(name);
  }
  if (isData(x)) {
    if (name === "keys") return { v: Object.keys(x), ...from };
    if (name === "values") return { v: Object.values(x), ...from };
    if (name === "size") return { v: Object.keys(x).length };
    if (name === "diff" && a[0] && isData(a[0].v)) return { v: new Diff(x, a[0].v) };
    if (name === "get" && a.length === 2) {
      let at: V | undefined = x;
      for (const k of Array.isArray(a[0]!.v) ? a[0]!.v : [a[0]!.v]) at = isData(at) ? own(at, String(k)) : undefined;
      return { v: at ?? a[1]!.v, ...(at !== undefined && (who || a[0]!.who) ? { who: true } : {}) };
    }
  }
  if (x === null) throw new Stop();
  throw new Odd(name);
}

/** Is the condition true as things are? Undefined when it uses something this doesn't know. */
export function holds(e: Expr | undefined, env: Env, st: State): boolean | undefined {
  if (!e) return true;
  try {
    return read(e, env, st).v === true;
  } catch (err) {
    if (err instanceof Stop) return false;
    if (err instanceof Odd) return undefined;
    throw err;
  }
}

// ---------- the parts of a condition ----------

/** One comparison or call in a condition, with everything around it taken away. */
export interface Leaf {
  expr: Expr;
  env: Env;
  /** It has to be false. */
  not: boolean;
  /** The functions it's inside, outermost first. */
  names: string[];
}

/** The ways a condition can be true: each a list of parts that have to hold together. */
export function waysOf(e: Expr | undefined, env: Env, not = false, names: string[] = []): Leaf[][] {
  if (!e) return [[]];
  const cap = (all: Leaf[][]) => all.slice(0, 96);
  const both = (a: Leaf[][], b: Leaf[][]) => cap(a.flatMap((x) => b.map((y) => [...x, ...y])));
  if (e.k === "un" && e.op === "!") return waysOf(e.e, env, !not, names);
  if (e.k === "bin" && (e.op === "||" || e.op === "&&")) {
    const [a, b] = [waysOf(e.a, env, not, names), waysOf(e.b, env, not, names)];
    return (e.op === "||") === not ? both(a, b) : cap([...a, ...b]);
  }
  if (e.k === "if") return cap([...both(waysOf(e.c, env, false, names), waysOf(e.t, env, not, names)), ...both(waysOf(e.c, env, true, names), waysOf(e.e, env, not, names))]);
  if (names.length < 30) {
    const mine = callsOwn(e, env);
    if (mine) return waysOf(mine.result, mine.env, not, [...names, e.k === "call" && e.fn.k === "id" ? e.fn.name : ""]);
    const b = e.k === "id" ? env.bound?.get(e.name) : undefined;
    if (b) return waysOf(b.expr, b.env, not, [...names, e.k === "id" ? e.name : ""]);
  }
  if (e.k === "lit" && typeof e.v === "boolean") return e.v !== not ? [[]] : [];
  return [[{ expr: e, env, not, names }]];
}

// ---------- making a condition true ----------

export interface Wishes {
  /** The caller may be written into the record: it's their own. */
  own?: boolean;
  /** Places that have to stay as they are. */
  frozen?: (ref: Ref) => boolean;
  /** Places that hold a list, going by what the rest of the condition does with them. By placeOf(). */
  lists?: Set<string>;
}

const clone = (v: V): V => (Array.isArray(v) ? v.map(clone) : isData(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) : v);
export const copyData = (d: Data): Data => clone(d) as Data;
export const copyState = (st: State): State => ({
  ...st,
  vars: { ...st.vars },
  old: st.old && copyData(st.old),
  fresh: st.fresh && copyData(st.fresh),
  // There may be many, and few ever change: put() copies the one it writes in.
  docs: { ...st.docs },
});

const GONE = Symbol("gone");

/** The same state with one place changed. Undefined when that isn't this caller's to decide. */
export function put(st: State, ref: Ref, v: V | typeof GONE, wish: Wishes, who = false): State | undefined {
  if (ref.in === "token" || wish.frozen?.(ref)) return undefined;
  if ((who || ref.who) && !wish.own) return undefined;
  const out = copyState(st);
  if (ref.in === "var") {
    if (typeof v !== "string" || !v || v.includes("/")) return undefined;
    const was = out.vars[ref.path[0]!];
    out.vars[ref.path[0]!] = v;
    out.path = out.path.split("/").map((p) => (p === was ? v : p)).join("/");
    return out;
  }
  if (ref.in === "limit") {
    if (typeof v !== "number" || v < 1) return undefined;
    out.limit = v;
    return out;
  }
  if (ref.in === "doc" && isMine(st, ref.doc!)) {
    // Who the caller is stays as it is. Only what nothing is known about yet can be made up.
    if (!wish.own || valueAt(st, ref) !== undefined) return undefined;
  }
  if (ref.in === "old" && !st.old && st.op === "create") return undefined;
  if (ref.in === "fresh" && !st.fresh) return undefined;
  let at: Data = (ref.in === "old" ? (out.old ??= {}) : ref.in === "fresh" ? (out.fresh ??= {}) : (out.docs[ref.doc!] = st.docs[ref.doc!] ? copyData(st.docs[ref.doc!]!) : {})) as Data;
  if (!ref.path.length) return undefined;
  for (const p of ref.path.slice(0, -1)) {
    if (!isData(own(at, p))) at[p] = {};
    at = at[p] as Data;
  }
  const last = ref.path.at(-1)!;
  if (v === GONE) delete at[last];
  else at[last] = clone(v);
  return out;
}

const SAID_TIME = /(_at|At|[dD]ate|[tT]ime(stamp)?|_on|On|[eE]xpires\w*|[dD]eadline)$/;
/** Something a field of this name could hold. */
export function sample(name: string, type?: string): V {
  const filled = (v: unknown): V => (typeof v === "string" ? fillDays(v).replaceAll("{unique}", "a1b2c3d4") : (v as V));
  switch (type) {
    case "string":
      return filled(valuesFor(name, { type: "string" }, false)[0]);
    case "int":
    case "number":
      return 1;
    case "float":
      return 1.5;
    case "bool":
      return false;
    case "timestamp":
      return new Time(NOW, true);
    case "list":
    case "set":
      return ["sentinly"];
    case "map":
      return { sentinly: "sentinly" };
    case "path":
      return new DocPath("sentinly/sentinly");
    case "latlng":
      return new LatLng(1, 1);
    case "null":
      return null;
    default:
      if (SAID_TIME.test(name)) return new Time(NOW, true);
      // Firestore's ids are text.
      if (/(^id|[a-z]I[dD]|_id|^uid)$/.test(name)) return "sentinly-1";
      return filled(valuesFor(name, undefined, true)[0]);
  }
}

/** A text the pattern accepts. Only as much of a pattern's language as rules use. */
export function textFor(re: string, name = "text", most = 200): string | undefined {
  const wanted = pattern(re);
  if (!wanted) return undefined;
  for (const v of valuesFor(name, { type: "string" }, false)) {
    const s = fillDays(String(v)).replaceAll("{unique}", "a1b2c3d4");
    if (wanted.test(s)) return s;
  }
  for (const s of ["sentinly", "sentinly@example.com", "https://example.com/sentinly", fillDays(SAMPLE_DAY), "+14155550123", "Sentinly", "12345678", "a1b2c3"]) if (wanted.test(s)) return s;
  let i = 0;
  const src = re.replace(/^\(\?[imsU]+\)/, "");
  const setOf = (): string => {
    // Past the "[": the first ordinary character the set has, or one it doesn't rule out.
    const not = src[i] === "^";
    if (not) i++;
    let body = "";
    for (let first = true; i < src.length && (src[i] !== "]" || first); first = false) {
      if (src[i] === "[" && src[i + 1] === ":") {
        const stop = src.indexOf(":]", i);
        body += { alpha: "a", digit: "1", alnum: "a" }[src.slice(i + 2, stop)] ?? "a";
        i = stop + 2;
        continue;
      }
      if (src[i] === "\\") body += src[i++];
      body += src[i++];
    }
    i++;
    const one = new RegExp(`^[${not ? "^" : ""}${body.replace(/([^\\]|^)\[/g, "$1\\[")}]$`);
    return [..."sentinly1A-_@. /+#!0"].find((c) => one.test(c)) ?? (body[0] === "\\" ? body[1]! : (body[0] ?? "a"));
  };
  const alternatives = (): string => {
    let out = "";
    let first: string | undefined;
    while (i < src.length && src[i] !== ")") {
      if (src[i] === "|") {
        first ??= out;
        out = "";
        i++;
        continue;
      }
      out += piece();
    }
    return first ?? out;
  };
  const piece = (): string => {
    const c = src[i++]!;
    let one: string;
    if (c === "(") {
      if (src[i] === "?") i = src[i + 1] === ":" ? i + 2 : src.indexOf(">", i) + 1 || i + 2;
      one = alternatives();
      i++;
    } else if (c === "[") one = setOf();
    else if (c === "\\") {
      const n = src[i++]!;
      one = { d: "1", w: "a", s: " ", D: "a", W: "-", S: "a", b: "", B: "" }[n] ?? n;
    } else if (c === ".") one = "s";
    else if (c === "^" || c === "$") one = "";
    else one = c;
    let [low, high] = [1, 1];
    const times = /^\{(\d+)(?:(,)(\d*))?\}/.exec(src.slice(i));
    if (src[i] === "*") [low, high] = [0, most];
    else if (src[i] === "+") [low, high] = [1, most];
    else if (src[i] === "?") [low, high] = [0, 1];
    else if (times) [low, high] = [Number(times[1]), times[2] ? Number(times[3] || most) : Number(times[1])];
    else return one;
    i += times ? times[0].length : 1;
    if (src[i] === "?") i++;
    return one.repeat(Math.min(Math.max(low, Math.min(high, 1)), most));
  };
  const made = alternatives();
  return wanted.test(made) ? made : undefined;
}

const NOT: Partial<Record<string, string>> = { "==": "!=", "!=": "==", "<": ">=", "<=": ">", ">": "<=", ">=": "<" };
const FLIP: Record<string, string> = { "<": ">", ">": "<", "<=": ">=", ">=": "<=", "==": "==", "!=": "!=" };

/** States where this one part holds, made from this state by changing as little as can be. */
function mend({ expr: e, env, not, names }: Leaf, st: State, wish: Wishes): State[] {
  const now = safely(() => read(e, env, st).v);
  if (now === !not) return [st];
  const out: Array<State | undefined> = [];
  const set = (ref: Ref | undefined, v: V | typeof GONE | undefined, who?: boolean) => ref && v !== undefined && out.push(put(st, ref, v, wish, who));
  const val = (x: Expr) => safely(() => read(x, env, st));
  const nameOf = (r: Ref) => r.path.at(-1) ?? "value";

  if (e.k === "bin" && e.op in FLIP) {
    const op = not ? NOT[e.op]! : e.op;
    for (const [left, right, does] of [[e.a, e.b, op], [e.b, e.a, FLIP[op]!]] as Array<[Expr, Expr, string]>) {
      const to = val(right);
      const ref = refOf(left, env, st);
      if (does === "==" && to) {
        set(ref, to.v, to.who);
        // lower() of it, or the like: the plain text is as good.
        if (!ref && left.k === "call" && left.fn.k === "get" && ["lower", "upper", "trim"].includes(left.fn.name)) set(refOf(left.fn.of, env, st), to.v, to.who);
      }
      // A question answered with true or false, like (x in y) == false.
      if ((does === "==" || does === "!=") && to && typeof to.v === "boolean" && !ref && left.k !== "lit") out.push(...mend({ expr: left, env, names, not: to.v === (does === "!=") }, st, wish).filter((s) => s !== st));
      if (does === "==" && !to && ref) {
        // Neither side has anything yet: the same made-up value for both.
        const other = refOf(right, env, st);
        if (other) {
          const both = put(st, other, `sentinly-${st.me?.uid ?? "anyone"}`, wish, other.in === "doc" && isMine(st, other.doc!));
          if (both) out.push(put(both, ref, `sentinly-${st.me?.uid ?? "anyone"}`, wish, other.in === "doc" && isMine(st, other.doc!)));
        }
      }
      if (does === "!=" && ref) set(ref, to && typeof to.v === "string" ? `${to.v || "sentinly"}-other` : to && typeof to.v === "number" ? to.v + 1 : to && typeof to.v === "boolean" ? !to.v : sample(nameOf(ref)));
      if (does !== "==" && does !== "!=" && to && ref) set(ref, beside(to.v, does));
      // size() of something, against a number.
      if (to && typeof to.v === "number" && left.k === "call" && left.fn.k === "get" && left.fn.name === "size") {
        const n = does === "==" ? to.v : does === "!=" ? to.v + 1 : beside(to.v, does);
        if (typeof n === "number" && n >= 0 && n <= 100_000) out.push(resized(left.fn.of, n, env, st, wish, does));
      }
    }
  } else if (e.k === "bin" && e.op === "in") {
    const [x, list] = [val(e.a), val(e.b)];
    const ref = refOf(e.a, env, st);
    const holder = refOf(e.b.k === "call" && e.b.fn.k === "get" && e.b.fn.name === "keys" ? e.b.fn.of : e.b, env, st);
    if (!not) {
      if (list && ref) for (const v of itemsOf(list.v) ?? (isData(list.v) ? Object.keys(list.v) : [])) set(ref, v, list.who);
      if (x && holder) {
        const at = holder.path.length ? valueAt(st, holder) : baseOf(st, holder);
        const asMap = isData(at) || !holder.path.length || e.b.k === "call";
        if (asMap && typeof x.v === "string") set({ ...holder, path: [...holder.path, x.v], ...(x.who ? { who: true } : {}) }, sample(x.v));
        else if (!asMap) set(holder, [...(Array.isArray(at) ? at.filter((i) => i !== "sentinly") : []), x.v], x.who);
      }
    } else if (x && holder) {
      const at = holder.path.length ? valueAt(st, holder) : baseOf(st, holder);
      if (Array.isArray(at)) set(holder, at.filter((i) => !sameValue(i, x.v)));
      else if (typeof x.v === "string") set({ ...holder, path: [...holder.path, x.v] }, GONE);
    }
  } else if (e.k === "is") {
    const ref = refOf(e.e, env, st);
    if (ref) set(ref, not ? GONE : sample(nameOf(ref), e.type));
  } else if (e.k === "call" && e.fn.k === "id" && (e.fn.name === "exists" || e.fn.name === "existsAfter")) {
    const at = safely(() => docPath(e.args[0]!, env, st));
    if (at && !(at.who && !wish.own) && !(isMine(st, at.path) && at.path.split("/").length === 2)) {
      const made = copyState(st);
      made.docs[at.path] = not ? null : { sentinly: "sentinly" };
      if (!wish.frozen?.({ in: "doc", doc: at.path, path: [] })) out.push(made);
    }
  } else if (e.k === "call" && e.fn.k === "get" && ["hasAll", "hasAny", "hasOnly"].includes(e.fn.name)) {
    const list = e.args[0] && val(e.args[0]);
    const wanted = list ? itemsOf(list.v) : undefined;
    if (wanted && not) out.push(...withoutKeys(e.fn.of, e.fn.name, wanted, env, st, wish));
    if (wanted && !not) out.push(...keysMended(e.fn.of, e.fn.name, wanted, Boolean(list!.who), env, st, wish));
  } else if (e.k === "call" && e.fn.k === "get" && e.fn.name === "matches" && e.args[0]) {
    const re = val(e.args[0]);
    const ref = refOf(e.fn.of, env, st);
    if (ref && re && typeof re.v === "string") set(ref, not ? "~" : textFor(re.v, nameOf(ref)), re.who);
  } else {
    const ref = refOf(e, env, st);
    if (ref) set(ref, !not);
  }
  const made = out.filter((s): s is State => s !== undefined);
  if (made.length || now !== undefined) return made;
  // It reads something that isn't there, which is an error to Firestore. Filled in, the emulator can
  // answer. Only for what can't be worked out here: the rest is known not to hold.
  const filled = missingIn(e, env, st).reduce<State | undefined>((s, { ref, type }) => s && (put(s, ref, sample(nameOf(ref), wish.lists?.has(placeOf(ref)) ? "list" : type), wish) ?? s), st);
  if (!filled || filled === st) return [];
  const then = holds(e, env, filled);
  if (then === undefined) return [filled];
  // A length can be made right once there's something to go by: a list as long as two numbers multiplied.
  const sized = (x: Expr) => x.k === "call" && x.fn.k === "get" && x.fn.name === "size";
  return e.k === "bin" && e.op in FLIP && (sized(e.a) || sized(e.b)) ? mend({ expr: e, env, not, names }, filled, wish) : [];
}

const placeOf = (r: Ref): string => [r.in, r.doc ?? "", ...r.path].join("|");
const LIST_ONLY = new Set(["join", "toSet", "concat", "removeAll", "hasAll", "hasAny", "hasOnly"]);

/** Every expression in this one, and in the functions it calls, with where its names come from. */
function within(e: Expr, env: Env, see: (e: Expr, env: Env) => void, deep = 0): void {
  if (deep > 40) return;
  see(e, env);
  const on = (...all: Array<Expr | undefined>) => all.forEach((x) => x && within(x, env, see, deep + 1));
  const mine = callsOwn(e, env);
  if (mine) return within(mine.result, mine.env, see, deep + 1);
  switch (e.k) {
    case "id": {
      const b = env.bound?.get(e.name);
      if (b) within(b.expr, b.env, see, deep + 1);
      return;
    }
    case "bin":
      return on(e.a, e.b);
    case "if":
      return on(e.c, e.t, e.e);
    case "un":
    case "is":
      return on(e.e);
    case "get":
      return on(e.of);
    case "idx":
      return on(e.of, e.i);
    case "slice":
      return on(e.of, e.from, e.to);
    case "call":
      return on(e.fn.k === "get" ? e.fn.of : undefined, ...e.args);
    case "list":
      return on(...e.items);
    case "map":
      return on(...e.entries.map((x) => x.value));
    case "path":
      return on(...e.parts.filter((p): p is Expr => typeof p !== "string"));
  }
}

function listsIn(way: Leaf[], st: State): Set<string> {
  const out = new Set<string>();
  for (const l of way) {
    within(l.expr, l.env, (e, env) => {
      if (e.k !== "call" || e.fn.k !== "get" || !LIST_ONLY.has(e.fn.name)) return;
      const ref = refOf(e.fn.of, env, st);
      if (ref?.path.length) out.add(placeOf(ref));
    });
  }
  return out;
}

/**
 * Can this way never let anybody through for this operation, whatever the records hold? There's nothing in
 * request.resource when deleting or reading, and nothing in resource when adding: looking in it is refused.
 */
export function neverFor(way: Leaf[], st: State): boolean {
  const gone = (["delete", "get", "list"].includes(st.op) ? "fresh" : st.op === "create" ? "old" : undefined) as Ref["in"] | undefined;
  if (!gone) return false;
  return way.some((l) => reads(l.expr, l.env, gone, st));
}
/** Does working this out always look inside that document? What's only looked at sometimes doesn't count. */
function reads(e: Expr, env: Env, where: Ref["in"], st: State, deep = 0): boolean {
  if (deep > 40) return false;
  const on = (x: Expr | undefined): boolean => x !== undefined && reads(x, env, where, st, deep + 1);
  const mine = callsOwn(e, env);
  if (mine) return reads(mine.result, mine.env, where, st, deep + 1);
  switch (e.k) {
    case "id": {
      const b = env.bound?.get(e.name);
      return b !== undefined && reads(b.expr, b.env, where, st, deep + 1);
    }
    case "bin":
      return e.op === "&&" || e.op === "||" ? false : on(e.a) || on(e.b);
    case "if":
      return on(e.c);
    case "un":
    case "is":
      return on(e.e);
    case "get": {
      if (e.name === "data" || e.name === "id") {
        const doc = safely(() => wholeDoc(e.of, env, st));
        if (doc && doc.in !== "doc") return doc.in === where;
      }
      return on(e.of);
    }
    case "idx":
      return on(e.of) || on(e.i);
    case "slice":
      return on(e.of) || on(e.from) || on(e.to);
    case "call":
      return (e.fn.k === "get" && on(e.fn.of)) || e.args.some(on);
    case "list":
      return e.items.some(on);
    case "path":
      return e.parts.some((p) => typeof p !== "string" && on(p));
    default:
      return false;
  }
}

/** The fields a condition reads that aren't in the records, and a type where what's done with them says. */
function missingIn(e: Expr, env: Env, st: State, type?: string): Array<{ ref: Ref; type?: string }> {
  const ref = refOf(e, env, st);
  if (ref && ref.path.length && ref.in !== "var" && ref.in !== "token") return valueAt(st, ref) === undefined ? [{ ref, ...(type ? { type } : {}) }] : [];
  const on = (x: Expr | undefined, t?: string) => (x ? missingIn(x, env, st, t) : []);
  const mine = callsOwn(e, env);
  if (mine) return missingIn(mine.result, mine.env, st, type);
  const b = e.k === "id" ? env.bound?.get(e.name) : undefined;
  if (b) return missingIn(b.expr, b.env, st, type);
  switch (e.k) {
    case "bin": {
      const number = (x: Expr): boolean => (x.k === "lit" && typeof x.v === "number") || (x.k === "bin" && /^[-*/%]$/.test(x.op)) || (x.k === "bin" && x.op === "+" && (number(x.a) || number(x.b)));
      const t = e.op !== "in" && (/^[-*/%]$/.test(e.op) || number(e.a) || number(e.b) || (e.op === "+" && type === "number")) ? "number" : undefined;
      return [...on(e.a, t), ...on(e.b, t)];
    }
    case "un":
    case "is":
      return on(e.e);
    case "get":
      return on(e.of);
    case "idx":
      return [...on(e.of), ...on(e.i)];
    case "slice":
      return on(e.of, "string");
    case "call":
      return [...(e.fn.k === "get" ? on(e.fn.of, /^(split|matches|replace|lower|upper|trim)$/.test(e.fn.name) ? "string" : undefined) : []), ...e.args.flatMap((a) => on(a))];
    case "list":
      return e.items.flatMap((x) => on(x));
    case "path":
      return e.parts.flatMap((x) => (typeof x === "string" ? [] : on(x)));
    default:
      return [];
  }
}

/** A value on the wanted side of this one. */
function beside(v: V, op: string): V | undefined {
  const by = op === "<" ? -1 : op === ">" ? 1 : 0;
  if (typeof v === "number") return v + by;
  if (v instanceof Time) return op === "<=" || op === ">=" ? v : new Time(v.ms + by * 86_400_000);
  if (typeof v === "string") return by < 0 ? "" : `${v}${by ? "z" : ""}`;
  return undefined;
}

/** What a chain like request.resource.data.tags.toSet() starts from. */
const under = (e: Expr): Expr => (e.k === "call" && e.fn.k === "get" && ["toSet", "keys", "values", "trim", "lower"].includes(e.fn.name) ? under(e.fn.of) : e);

function resized(of: Expr, n: number, env: Env, st: State, wish: Wishes, op: string): State | undefined {
  const diff = diffIn(of, env, st);
  if (diff) return op === "==" && n > 0 ? undefined : unchanged(diff, () => n > 0, st, wish);
  const ref = refOf(under(of), env, st);
  if (!ref) return undefined;
  const at = ref.path.length ? valueAt(st, ref) : baseOf(st, ref);
  const size = Math.max(0, n);
  if (Array.isArray(at)) return put(st, ref, Array.from({ length: size }, (_, i) => at[i] ?? `sentinly-${i}`), wish);
  if (isData(at)) {
    if (!ref.path.length || Object.keys(at).length <= size) return undefined;
    return put(st, ref, Object.fromEntries(Object.entries(at).slice(0, size)), wish);
  }
  if (at === undefined && wish.lists?.has(placeOf(ref))) return put(st, ref, Array.from({ length: size }, (_, i) => `sentinly${i || ""}`), wish);
  const text = typeof at === "string" ? at : String(sample(ref.path.at(-1) ?? "text", "string"));
  return put(st, ref, text.length >= size ? text.slice(0, size) : text.padEnd(size, "x"), wish);
}

/** request.resource.data.diff(resource.data).affectedKeys(): which two are compared. */
function diffIn(e: Expr, env: Env, st: State): { after: Ref; before: Ref; which: string } | undefined {
  if (e.k === "id" && env.bound?.has(e.name)) return diffIn(env.bound.get(e.name)!.expr, env.bound.get(e.name)!.env, st);
  const mine = callsOwn(e, env);
  if (mine) return diffIn(mine.result, mine.env, st);
  if (e.k !== "call" || e.fn.k !== "get" || !/^(affected|changed|added|removed)Keys$/.test(e.fn.name)) return undefined;
  const which = e.fn.name;
  let [at, seen] = [e.fn.of, env];
  while (at.k === "id" && seen.bound?.has(at.name)) ({ expr: at, env: seen } = seen.bound.get(at.name)!);
  if (at.k !== "call" || at.fn.k !== "get" || at.fn.name !== "diff" || !at.args[0]) return undefined;
  const [after, before] = [refOf(at.fn.of, seen, st), refOf(at.args[0], seen, st)];
  return after && before ? { after, before, which } : undefined;
}

/** Take back the changes nobody allowed. */
function unchanged({ after, before }: { after: Ref; before: Ref }, allowed: (k: string) => boolean, st: State, wish: Wishes): State | undefined {
  const [now, was] = [after.path.length ? valueAt(st, after) : baseOf(st, after), before.path.length ? valueAt(st, before) : baseOf(st, before)];
  if (!isData(now ?? undefined) || !isData(was ?? undefined)) return undefined;
  let out: State | undefined = st;
  for (const k of new Set([...Object.keys(now as Data), ...Object.keys(was as Data)])) {
    if (allowed(k) || !out) continue;
    const old = own(was as Data, k);
    if (old !== undefined && own(now as Data, k) !== undefined && sameValue(old, own(now as Data, k)!)) continue;
    out = put(out, { ...after, path: [...after.path, k] }, old ?? GONE, wish);
  }
  return out;
}

/** A record without the fields a rule opens up for the lack of: none of them for !hasAny, any one of them for !hasAll. */
function withoutKeys(of: Expr, does: string, wanted: V[], env: Env, st: State, wish: Wishes): Array<State | undefined> {
  if (does === "hasOnly" || diffIn(of, env, st)) return [];
  const ref = refOf(under(of), env, st);
  if (!ref) return [];
  const at = ref.path.length ? valueAt(st, ref) : baseOf(st, ref);
  if (!isData(at ?? undefined)) return [];
  const names = wanted.filter((w): w is string => typeof w === "string" && w in (at as Data));
  const drop = (from: State | undefined, k: string) => from && put(from, { ...ref, path: [...ref.path, k] }, GONE, wish);
  return does === "hasAny" ? [names.reduce<State | undefined>(drop, st)] : names.map((k) => drop(st, k));
}
function keysMended(of: Expr, does: string, wanted: V[], who: boolean, env: Env, st: State, wish: Wishes): Array<State | undefined> {
  const names = wanted.filter((w): w is string => typeof w === "string");
  const diff = diffIn(of, env, st);
  if (diff) {
    if (does === "hasOnly") return [unchanged(diff, (k) => names.includes(k), st, wish)];
    // One of these has to change.
    const change = (from: State | undefined, k: string) => from && put(from, { ...diff.after, path: [...diff.after.path, k] }, other(valueAt(from, { ...diff.after, path: [...diff.after.path, k] }), k), wish);
    if (does === "hasAny") return names.map((k) => change(st, k));
    return [names.reduce<State | undefined>(change, st)];
  }
  const keys = of.k === "call" && of.fn.k === "get" && of.fn.name === "keys";
  const ref = refOf(under(of), env, st);
  if (!ref) return [];
  const at = ref.path.length ? valueAt(st, ref) : baseOf(st, ref);
  if (keys || isData(at)) {
    const have = isData(at ?? undefined) ? Object.keys(at as Data) : [];
    const add = (from: State | undefined, k: string) => from && put(from, { ...ref, path: [...ref.path, k] }, sample(k), wish);
    if (does === "hasAny") return names.map((k) => add(st, k));
    if (does === "hasAll") return [names.filter((k) => !have.includes(k)).reduce<State | undefined>(add, st)];
    return [have.filter((k) => !names.includes(k)).reduce<State | undefined>((from, k) => from && put(from, { ...ref, path: [...ref.path, k] }, GONE, wish), st)];
  }
  const items = Array.isArray(at) ? at : [];
  if (does === "hasAny") return wanted.map((w) => put(st, ref, [...items, w], wish, who));
  if (does === "hasAll") return [put(st, ref, [...items, ...wanted.filter((w) => !inside(items, w))], wish, who)];
  return [put(st, ref, wanted.slice(0, 1), wish, who)];
}

/** Another value of the same kind. */
export function other(v: V | undefined, name: string): V {
  if (typeof v === "string") return v.endsWith("-changed") ? `${v}2` : `${v}-changed`;
  if (typeof v === "number") return v + 1;
  if (typeof v === "boolean") return !v;
  if (v instanceof Time) return v.now ? new Time(NOW - 86_400_000) : new Time(v.ms + 60_000);
  if (Array.isArray(v)) return [...v, "sentinly-changed"];
  if (isData(v)) return { ...v, sentinly: "changed" };
  return sample(name);
}

function safely<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch (err) {
    if (err instanceof Stop || err instanceof Odd) return undefined;
    throw err;
  }
}

/** The parts of a way that aren't known to hold in this state. */
export const unmet = (way: Leaf[], st: State): Leaf[] => way.filter((l) => safely(() => read(l.expr, l.env, st).v) !== !l.not);

/** Change one state until every part of one way holds. */
export function mendAll(way: Leaf[], st: State, wishes: Wishes, most: number): { state: State; left: number; open: boolean }[] {
  const wish = { ...wishes, lists: listsIn(way, st) };
  let front: State[] = [st];
  for (let round = 0; round < 3; round++) {
    let moved = false;
    for (const leaf of way) {
      const next: State[] = [];
      for (const s of front) {
        const made = mend(leaf, s, wish);
        if (made.length && !(made.length === 1 && made[0] === s)) moved = true;
        next.push(...(made.length ? made : [s]));
      }
      front = next.slice(0, most);
    }
    if (!moved) break;
  }
  return front
    .map((state) => {
      const missing = unmet(way, state);
      return { state, left: missing.length, open: missing.length > 0 && missing.every((l) => holds(l.expr, l.env, state) === undefined) };
    })
    .sort((a, b) => a.left - b.left);
}

/**
 * States where the condition holds for this caller, nearest first, or as near to it as can be.
 * "sure" says every part of it is known to hold. "open" says the only parts that aren't are ones this
 * can't work out at all: whoever does know the rules' language may still say yes.
 */
export function solve(e: Expr | undefined, env: Env, st: State, wish: Wishes = {}, most = 6): Array<{ state: State; sure: boolean; open?: boolean }> {
  if (!e || holds(e, env, st)) return [{ state: st, sure: true }];
  const all = waysOf(e, env).flatMap((way) => mendAll(way, st, wish, most).slice(0, 2));
  const seen = new Set<string>();
  return all
    .sort((a, b) => a.left - b.left)
    .filter(({ state }) => {
      const key = JSON.stringify([state.vars, state.old, state.fresh, state.docs, state.limit]);
      return seen.has(key) ? false : seen.add(key);
    })
    .slice(0, most)
    .map(({ state, left, open }) => ({ state, sure: left === 0, ...(open ? { open } : {}) }));
}
