// What there is to try: the kinds of user the rules tell apart, the collections they're about, and
// what makes a record somebody's own. All of it from the rules and the app's code.
import { looksOwned, PEOPLE, valuesOf, type CodeCollection } from "./code.js";
import { alwaysTrue, covers, neverTrue, type Allow, type Op, type Rules, type Segment } from "./rules.js";
import { read, refOf, textFor, waysOf, type Env, type Leaf, type Ref, type State, type V } from "./solve.js";

/** Stands for the caller while the rules are read, and for any record. */
const UID = "\u0001uid";
const ANY = "\u0002";

/** One thing that sets a kind of user apart. */
export type Fact = { value: V } & (
  | { in: "token"; path: string[]; list?: boolean }
  /** A field of a document named after the user: users/{uid}. */
  | { in: "doc"; doc: string; path: string[]; list?: boolean }
  /** There is such a document. */
  | { in: "exists"; doc: string }
  /** This very account, by its id or email. */
  | { in: "uid" }
  | { in: "email" }
);

export interface Kind {
  name: string;
  facts: Fact[];
  /** Ids and emails the rules name. There are only as many of these accounts as that, unless something else makes one too. */
  uids: string[];
  emails: string[];
  /** Something besides a named account makes one, so there can be as many as anyone likes. */
  open: boolean;
  /** How the rules ask for it, like isAdmin(). */
  test?: string;
}

/** What group somebody is in, like an organisation. A list when they can be in several. */
export type Group =
  /** From their sign-in: request.auth.token.orgId. */
  | { in: "token"; path: string[]; list?: boolean }
  /** From a document of theirs: users/{uid}.orgId. */
  | { in: "doc"; doc: string; path: string[]; list?: boolean };
/** Something about the caller that a record, or its name, is compared with. */
export type Part = { in: "uid" } | { in: "email" } | Group;

const partKey = (p: Part): string => ("path" in p ? `${p.in}|${p.in === "doc" ? p.doc : ""}|${p.path.join(".")}` : p.in);
const isGroup = (p: Part): p is Group => "path" in p;

export interface OwnerField {
  path: string[];
  /** Holds the id itself, a list with it, or a map keyed by it. */
  how: "is" | "list" | "map";
  /** Which part of the caller: their id, their email, or the group they're in. */
  of: Part;
  /** For a map: what the caller's own entry holds. */
  value?: V;
}

export interface Collection {
  /** Every other part is a document's: "orders/{}/items". */
  key: string;
  /** The names of the collections in it. */
  names: string[];
  /** The path in the report: /orders/{orderId}. */
  shown: string;
  /** The path without its last part. */
  shownList: string;
  owners: OwnerField[];
  /** For each document on the path: what about its user it's named after, if it is. */
  byUser: Array<Part | undefined>;
  /** Stands for every collection the rules don't name, under a rule for all of them. */
  probe?: true;
  code?: CodeCollection;
}

export interface Model {
  rules: Rules;
  /** Any signed-in user first. */
  kinds: Kind[];
  /** Kinds of user past the first few. */
  moreKinds: string[];
  /** What every account has, for rules that ask for it, like a verified email. */
  common: Fact[];
  /** Role names the rules let people pick for themselves when they sign up. */
  selfServed: string[];
  collections: Collection[];
  /** Collections where a document named after a user is what lets them in: "teams/{}/members". */
  doors: string[];
  /** The groups people are in, like an organisation: every account is given one of its own. */
  groups: Group[];
}

const MOST_KINDS = 5;
/** What every ordinary account has, sooner or later. */
const ORDINARY = /^(is_?)?(active|enabled|verified|approved|confirmed|email_?verified|onboarded|registered|completed?|accepted|disabled|banned|blocked|suspended|deleted|locked)$/i;
const SIGN_IN = new Set(["email", "email_verified", "phone_number", "name", "firebase"]);

export const singular = (w: string): string => (/(sses|shes|ches|xes)$/.test(w) ? w.slice(0, -2) : /ies$/.test(w) ? `${w.slice(0, -3)}y` : /[^s]s$/.test(w) ? w.slice(0, -1) : w);
export const envOf = (a: Allow): Env => ({ scope: a.scope });

/** A state with nobody in particular in it, to see where each part of a rule reads from. */
function blank(op: Op, vars: Record<string, string>): State {
  return { op, me: { uid: UID, token: {} }, vars, path: `${ANY}`, old: {}, fresh: {}, docs: {}, limit: 10 };
}
const varsOf = (path: Segment[]): Record<string, string> => Object.fromEntries(path.flatMap((s, i) => ("name" in s ? [[s.name, `${ANY}${i}`]] : [])));

const valueIn = (l: Leaf, e: Leaf["expr"], st: State): { v: V; who?: boolean } | undefined => {
  try {
    return read(e, l.env, st);
  } catch {
    return undefined;
  }
};

/** A role's name from what a rule calls it: isAdmin, hasEditorRole, "Super Admin". */
export function roleName(said: string): string | undefined {
  const name = said
    .replace(/^(is|has|can|must_?be|require|check)_?(?=[A-Z_])/i, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/_(role|permission|access|privileges?|rights?)$/i, "")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  return /^[a-z][a-z0-9_]{0,40}$/.test(name) && !["anonymous", "broken_token", "signed_in", "authenticated", "logged_in", "auth", "valid", "allowed"].includes(name) ? name : undefined;
}

/** Is this a document that only the caller's own id leads to? */
const ownDoc = (path: string): string | undefined => (path.includes(UID) && !path.includes(ANY) && path.split("/").length % 2 === 0 ? path.replaceAll(UID, "{uid}") : undefined);

const madeUp = (v: V): boolean => (typeof v === "string" ? v.includes(ANY) || v.includes(UID) : Array.isArray(v) && v.some(madeUp));

/** What one part of a rule asks of the caller. Several when any of them will do. */
function factsIn(l: Leaf, st: State): Fact[] {
  const e = l.expr;
  const at = (ref: Ref | undefined, value: V, list?: boolean): Fact[] => {
    if (!ref || (value === null && !list)) return [];
    if (ref.in === "token" && ref.path[0] === "uid") return typeof value === "string" ? [{ in: "uid", value }] : [];
    if (ref.in === "token" && ref.path.length === 1 && ref.path[0] === "email") return typeof value === "string" ? [{ in: "email", value }] : [];
    if (ref.in === "token" && ref.path.length) return [{ in: "token", path: ref.path, value, ...(list ? { list } : {}) }];
    const doc = ref.in === "doc" ? ownDoc(ref.doc!) : undefined;
    return doc && ref.path.length ? [{ in: "doc", doc, path: ref.path, value, ...(list ? { list } : {}) }] : [];
  };
  const literal = (x: Leaf["expr"]) => {
    const v = valueIn(l, x, st);
    return v && !v.who && !madeUp(v.v) ? v.v : undefined;
  };
  if (e.k === "bin" && ["==", ">=", ">", "<=", "<"].includes(e.op) && !l.not) {
    for (const [x, y, op] of [[e.a, e.b, e.op], [e.b, e.a, e.op.replace(/[<>]/, (c) => (c === "<" ? ">" : "<"))]] as const) {
      const [ref, v] = [refOf(x, l.env, st), literal(y)];
      if (!ref || v === undefined) continue;
      return at(ref, typeof v === "number" && op !== "==" ? v + (op === ">" ? 1 : op === "<" ? -1 : 0) : v);
    }
  }
  // Not false is true.
  if (e.k === "bin" && ((e.op === "!=" && !l.not) || (e.op === "==" && l.not))) {
    const ref = refOf(e.a, l.env, st);
    return literal(e.b) === false ? at(ref, true) : [];
  }
  if (l.not) return [];
  if (e.k === "bin" && e.op === "in") {
    const [ref, list] = [refOf(e.a, l.env, st), literal(e.b)];
    if (ref && Array.isArray(list)) return list.flatMap((v) => at(ref, v));
    const [holder, v] = [refOf(e.b, l.env, st), literal(e.a)];
    return holder && v !== undefined ? at(holder, v, true) : [];
  }
  if (e.k === "call" && e.fn.k === "id" && e.fn.name === "exists") {
    const path = e.args[0] && valueIn(l, e.args[0], st)?.v;
    const doc = path && typeof path === "object" && "path" in path ? ownDoc(String(path.path)) : undefined;
    return doc ? [{ in: "exists", doc, value: true }] : [];
  }
  if (e.k === "call" && e.fn.k === "get" && ["hasAny", "hasAll", "hasOnly"].includes(e.fn.name)) {
    const [ref, list] = [refOf(e.fn.of, l.env, st), e.args[0] && literal(e.args[0])];
    return ref && Array.isArray(list) ? list.flatMap((v) => at(ref, v, true)) : [];
  }
  if (e.k === "call" && e.fn.k === "get" && e.fn.name === "matches") {
    const [ref, re] = [refOf(e.fn.of, l.env, st), e.args[0] && literal(e.args[0])];
    const text = typeof re === "string" ? textFor(re, "email") : undefined;
    return ref && text ? at(ref, text) : [];
  }
  return at(refOf(e, l.env, st), true);
}

const last = (path: string[]): string => path.at(-1) ?? "";
/** Asked of everybody, so it doesn't make a kind of its own. */
function isCommon(f: Fact): boolean {
  if (f.in === "token") return SIGN_IN.has(f.path[0]!) || ORDINARY.test(last(f.path));
  if (f.in === "exists") return PEOPLE.test(f.doc.split("/").at(-2)!);
  return f.in === "doc" && (ORDINARY.test(last(f.path)) || (typeof f.value === "string" && ORDINARY.test(f.value)));
}
const place = (f: Fact): string => (f.in === "doc" ? `${f.doc}|${f.path.join(".")}` : f.in === "exists" ? `${f.doc}|` : f.in === "token" ? `token|${f.path.join(".")}` : f.in);

function nameFor(facts: Fact[], names: string[]): string {
  const named = facts.find((f) => typeof f.value === "string" && (f.in === "token" || f.in === "doc") && roleName(f.value) && f.value.length <= 24);
  if (named) return roleName(String(named.value))!;
  const flag = facts.find((f) => (f.in === "token" || f.in === "doc") && f.value === true);
  if (flag && "path" in flag && roleName(last(flag.path))) return roleName(last(flag.path))!;
  const listed = facts.find((f) => f.in === "exists");
  if (listed && "doc" in listed) return roleName(singular(listed.doc.split("/").at(-2)!)) ?? "admin";
  return [...names].reverse().map(roleName).find(Boolean) ?? "admin";
}

function kindsOf(rules: Rules, files: Map<string, string>) {
  const kinds = new Map<string, Kind>();
  const common = new Map<string, Fact>();
  for (const a of rules.allows) {
    for (const op of a.ops) {
      const st = blank(op, varsOf(a.path));
      for (const way of waysOf(a.condition, envOf(a))) {
        // Each part may be met in several ways: role in ["admin", "editor"] is two kinds.
        let sets: Array<{ facts: Fact[]; leaf?: Leaf }> = [{ facts: [] }];
        for (const l of way) {
          const some = factsIn(l, st);
          if (some.length) sets = sets.flatMap((s) => some.map((f) => ({ facts: [...s.facts, f], leaf: isCommon(f) ? s.leaf : (s.leaf ?? l) }))).slice(0, 40);
        }
        for (const { facts, leaf } of sets) {
          const special = facts.filter((f) => !isCommon(f));
          if (!special.length || !leaf) {
            for (const f of facts) if (!common.has(place(f))) common.set(place(f), f);
            continue;
          }
          const name = nameFor(special, leaf.names);
          const kind = kinds.get(name) ?? { name, facts: [], uids: [], emails: [], open: false };
          kinds.set(name, kind);
          if (!special.some((f) => f.in === "uid" || f.in === "email")) kind.open = true;
          for (const f of facts) {
            if (f.in === "uid") {
              if (!kind.uids.includes(String(f.value))) kind.uids.push(String(f.value));
            } else if (f.in === "email") {
              if (!kind.emails.includes(String(f.value))) kind.emails.push(String(f.value));
            } else if (!kind.facts.some((x) => place(x) === place(f) && !("list" in x && x.list))) kind.facts.push(f);
          }
          const outer = leaf.names.find((n) => roleName(n) === name) ?? leaf.names[0];
          const written = rules.text.slice(leaf.expr.at, leaf.expr.end).replace(/\s+/g, " ");
          kind.test ??= outer && !takesArgs(a, outer) ? `${outer}()` : leaf.names.length ? undefined : written;
        }
      }
    }
  }
  return { kinds, common: [...common.values()], files };
}

function takesArgs(a: Allow, name: string): boolean {
  for (let s: Allow["scope"] | undefined = a.scope; s; s = s.parent) if (s.functions.has(name)) return s.functions.get(name)!.params.length > 0;
  return true;
}

/** Values the rules let people put in a field of their own document when they make or change it. */
function offered(rules: Rules, doc: string, field: string[]): string[] {
  const out: string[] = [];
  const parts = doc.split("/");
  for (const a of rules.allows) {
    if (!covers(a.path, parts) || !a.ops.some((o) => o === "create" || o === "update")) continue;
    const st = blank("create", varsOf(a.path));
    for (const way of waysOf(a.condition, envOf(a))) {
      // Not where only staff may do it.
      if (way.some((l) => factsIn(l, st).some((f) => !isCommon(f)))) continue;
      for (const l of way) {
        const e = l.expr;
        if (l.not || e.k !== "bin" || (e.op !== "==" && e.op !== "in")) continue;
        const ref = refOf(e.a, l.env, st);
        if (ref?.in !== "fresh" || ref.path.join(".") !== field.join(".")) continue;
        const v = valueIn(l, e.b, st)?.v;
        for (const x of Array.isArray(v) ? v : [v]) if (typeof x === "string" && !out.includes(x)) out.push(x);
      }
    }
  }
  return out;
}

// ---------- collections ----------

/** Which names a part of a path may have, when it isn't written in the path: match /{col}/{id} with col in ["posts", "pages"]. */
function namesFor(a: Allow, name: string): string[] {
  const out = new Set<string>();
  const st = blank(a.ops[0]!, varsOf(a.path));
  for (const way of waysOf(a.condition, envOf(a))) {
    for (const l of way) {
      const e = l.expr;
      if (l.not || e.k !== "bin" || (e.op !== "==" && e.op !== "in")) continue;
      for (const [x, y] of [[e.a, e.b], [e.b, e.a]] as const) {
        const ref = refOf(x, l.env, st);
        if (ref?.in !== "var" || ref.path[0] !== name) continue;
        const v = valueIn(l, y, st)?.v;
        for (const one of Array.isArray(v) ? v : [v]) if (typeof one === "string" && /^[\w-]+$/.test(one)) out.add(one);
      }
    }
  }
  return [...out];
}

const OTHER = "sentinly_other";
const toKey = (names: string[]) => names.join("/{}/");

function collectionKeys(rules: Rules, code: CodeCollection[]): Map<string, true | undefined> {
  const keys = new Map<string, true | undefined>();
  const add = (names: string[], probe = false) => {
    const key = toKey(names);
    if (!probe) keys.set(key, undefined);
    else if (!keys.has(key)) keys.set(key, true);
  };
  for (const c of code) add(c.path.split("/{}/"));
  for (const a of rules.allows) {
    let ways: Array<{ names: string[]; probe: boolean }> = [{ names: [], probe: false }];
    const { path } = a;
    let at = 0;
    for (; at < path.length; at += 2) {
      const s = path[at]!;
      if ("rest" in s && s.rest) break;
      if ("lit" in s) ways = ways.map((w) => ({ ...w, names: [...w.names, s.lit] }));
      else {
        const known = namesFor(a, s.name);
        ways = known.length ? ways.flatMap((w) => known.map((n) => ({ ...w, names: [...w.names, n] }))) : ways.map((w) => ({ names: [...w.names, OTHER], probe: true }));
      }
      const id = path[at + 1];
      if (id && "rest" in id && id.rest) break;
    }
    if (at >= path.length) {
      if (path.length % 2 === 0) for (const w of ways) add(w.names, w.probe && !neverTrue(a));
      continue;
    }
    if (neverTrue(a)) continue;
    // {path=**}/comments/{id}: comments, wherever they are. {document=**}: everything from here on.
    const after = path.slice(at + 1).filter((s): s is { lit: string } => "lit" in s);
    for (const w of ways) {
      if (after.length) {
        const ends = after.map((s) => s.lit);
        if (![...keys.keys()].some((k) => k.split("/{}/").slice(-ends.length).join() === ends.join())) add([...w.names, ...ends]);
      } else add([...w.names, OTHER], true);
    }
  }
  return keys;
}

const docParts = (names: string[]): string[] => names.flatMap((n) => [n, `${ANY}id`]);

/** Rules for this operation on this collection's documents, with what their names stand for. */
export function rulesFor(rules: Rules, op: Op, doc: string[]): Array<{ allow: Allow; vars: Record<string, string> }> {
  return rules.allows.flatMap((allow) => {
    const vars = allow.ops.includes(op) ? covers(allow.path, doc) : undefined;
    return vars ? [{ allow, vars: Object.fromEntries(vars) }] : [];
  });
}

function ownersOf(rules: Rules, names: string[], code: CodeCollection | undefined, facts: Set<string>): { owners: OwnerField[]; byUser: Array<Part | undefined> } {
  const owners = new Map<string, OwnerField>();
  const parts = docParts(names).map((p, i) => (i % 2 ? `${ANY}${i}` : p));
  const byUser = names.map((): Part | undefined => undefined);
  const add = (o: OwnerField) => {
    if (o.path.length && !owners.has(o.path.join("."))) owners.set(o.path.join("."), o);
  };
  for (const op of ["get", "list", "create", "update", "delete"] as const) {
    for (const { allow, vars } of rulesFor(rules, op, parts)) {
      const st = { ...blank(op, vars), path: parts.join("/") };
      for (const l of waysOf(allow.condition, envOf(allow)).flat()) {
        const e = l.expr;
        const field = (r: Ref | undefined) => (r?.in === "old" || r?.in === "fresh" ? r : undefined);
        const part = (r: Ref | undefined): Part | undefined => {
          if (r?.in === "token" && r.path.length === 1 && (r.path[0] === "uid" || r.path[0] === "email")) return { in: r.path[0] };
          if (!r?.path.length || r.path.some((p) => p === UID || p.startsWith(ANY))) return undefined;
          const doc = r.in === "doc" ? ownDoc(r.doc!) : undefined;
          const group: Part | undefined = doc ? { in: "doc", doc, path: r.path } : r.in === "token" && !SIGN_IN.has(r.path[0]!) ? { in: "token", path: r.path } : undefined;
          // What makes somebody staff isn't a group they're in.
          return group && !facts.has(partKey(group)) ? group : undefined;
        };
        const named = (r: Ref | undefined, of: Part) => {
          const i = r?.in === "var" ? parts.indexOf(vars[r.path[0]!] ?? "") : -1;
          if (i > 0) byUser[(i - 1) / 2] ??= of;
        };
        // members[request.auth.uid], alone or against a role in this record.
        const keyed = (x: Leaf["expr"], value: V) => {
          const r = field(refOf(x, l.env, st));
          const i = r?.path.indexOf(UID) ?? -1;
          if (r && i > 0) add({ path: r.path.slice(0, i), how: "map", of: { in: "uid" }, value });
        };
        if (l.not) continue;
        if (e.k !== "bin") {
          keyed(e, true);
          if (e.k === "call" && e.fn.k === "get" && ["hasAny", "hasAll", "hasOnly"].includes(e.fn.name) && e.args[0]) {
            const [r, v] = [field(refOf(e.fn.of, l.env, st)), valueIn(l, e.args[0], st)];
            if (r && Array.isArray(v?.v) && v.v.includes(UID)) add({ path: r.path, how: "list", of: { in: "uid" } });
          }
          continue;
        }
        const [ra, rb] = [refOf(e.a, l.env, st), refOf(e.b, l.env, st)];
        if (e.op === "==") {
          for (const [x, y, other] of [[ra, rb, e.b], [rb, ra, e.a]] as const) {
            const of = part(x);
            if (of && field(y)) add({ path: y!.path, how: "is", of });
            if (of) named(y, of);
            const v = valueIn(l, other, st);
            if (v && !v.who) keyed(x === ra ? e.a : e.b, v.v);
          }
        } else if (e.op === "in") {
          const of = part(ra);
          const asMap = e.b.k === "call" && e.b.fn.k === "get" && e.b.fn.name === "keys";
          const r = field(asMap && e.b.k === "call" && e.b.fn.k === "get" ? refOf(e.b.fn.of, l.env, st) : rb);
          if (of && r) add({ path: r.path, how: asMap ? "map" : "list", of, ...(asMap ? { value: true } : {}) });
          // orgId in request.auth.token.orgs
          const group = asMap ? undefined : part(rb);
          if (group && isGroup(group)) {
            const of: Part = { ...group, list: true };
            if (field(ra)) add({ path: ra!.path, how: "is", of });
            named(ra, of);
          }
          const v = valueIn(l, e.b, st);
          if (Array.isArray(v?.v)) keyed(e.a, v.v[0] ?? true);
        }
      }
    }
  }
  // Used as a map somewhere and looked in as if it could be a list elsewhere: it's a map.
  for (const o of owners.values()) if (o.how === "list" && [...owners.values()].some((x) => x !== o && x.how === "map" && x.path.join() === o.path.join())) owners.delete(o.path.join("."));
  // Whose it is comes before which group's it is.
  const found = [...owners].sort(([, a], [, b]) => Number(isGroup(a.of)) - Number(isGroup(b.of)));
  owners.clear();
  for (const [k, o] of found) owners.set(k, o);
  for (const name of code?.owners ?? []) add({ path: name.split("."), how: Array.isArray(code!.fields[name]) ? "list" : "is", of: { in: "uid" } });
  if (code?.byUser) byUser[names.length - 1] ??= { in: "uid" };
  // Nothing says whose it is, but a field's name does.
  if (!owners.size && !byUser.at(-1)) for (const f of [...Object.keys(code?.fields ?? {}), ...fieldsIn(rules, parts)]) if (looksOwned(f)) add({ path: [f], how: "is", of: { in: "uid" } });
  names.forEach((n, i) => {
    if (PEOPLE.test(n) && !(i === names.length - 1 && [...owners.values()].some((o) => !isGroup(o.of)))) byUser[i] ??= { in: "uid" };
  });
  return { owners: [...owners.values()], byUser };
}

/** Fields of a collection's records that its rules mention. */
export function fieldsIn(rules: Rules, doc: string[]): string[] {
  const out = new Set<string>();
  for (const op of ["get", "list", "create", "update", "delete"] as const) {
    for (const { allow, vars } of rulesFor(rules, op, doc)) {
      const st = { ...blank(op, vars), path: doc.join("/") };
      for (const l of waysOf(allow.condition, envOf(allow)).flat()) {
        const look = (e: Leaf["expr"]): void => {
          const r = refOf(e, l.env, st);
          if ((r?.in === "old" || r?.in === "fresh") && r.path[0] && r.path[0] !== UID) out.add(r.path[0]);
          if (e.k === "bin") [e.a, e.b].forEach(look);
          else if (e.k === "is" || e.k === "un") look(e.e);
          else if (e.k === "call") {
            if (e.fn.k === "get") look(e.fn.of);
            const list = e.fn.k === "get" && /^has(All|Any|Only)$/.test(e.fn.name) && e.fn.of.k === "call" && e.args[0] ? valueIn(l, e.args[0], st)?.v : undefined;
            if (Array.isArray(list)) for (const v of list) if (typeof v === "string" && v !== UID) out.add(v);
          }
        };
        look(l.expr);
      }
    }
  }
  return [...out];
}

/** /orders/{orderId}, with the names the rules use. */
function shownPath(rules: Rules, names: string[], probe: boolean): { shown: string; shownList: string } {
  const parts = docParts(names);
  const rule = rules.allows.find((a) => a.path.length === parts.length && a.path.every((s, i) => ("lit" in s ? s.lit === parts[i] : !s.rest && i % 2 === 1)));
  const ids = names.map((n, i) => {
    const s = rule?.path[i * 2 + 1];
    return s && "name" in s ? s.name : `${singular(n).replace(/[-_](\w)/g, (_, c: string) => c.toUpperCase())}Id`;
  });
  const shownNames = names.map((n) => (probe && n === OTHER ? "{collection}" : n));
  const list = `/${shownNames.map((n, i) => (i ? `{${ids[i - 1]}}/${n}` : n)).join("/")}`;
  return { shown: `${list}/{${probe ? "id" : ids.at(-1)}}`, shownList: list };
}

/** Documents under another record, named by the caller's id, that some rule looks for. */
function doorsOf(rules: Rules): string[] {
  const out = new Set<string>();
  for (const a of rules.allows) {
    const st = blank(a.ops[0]!, varsOf(a.path));
    for (const l of waysOf(a.condition, envOf(a)).flat()) {
      const seen: string[] = [];
      const look = (e: Leaf["expr"]): void => {
        if (e.k === "call" && e.fn.k === "id" && ["exists", "get"].includes(e.fn.name) && e.args[0]) {
          const path = valueIn(l, e.args[0], st)?.v;
          if (path && typeof path === "object" && "path" in path) seen.push(String(path.path));
        }
        const ref = refOf(e, l.env, st);
        if (ref?.in === "doc") seen.push(ref.doc!);
        if (e.k === "bin") [e.a, e.b].forEach(look);
        else if (e.k === "is" || e.k === "un") look(e.e);
        else if (e.k === "get") look(e.of);
        else if (e.k === "call" && e.fn.k === "get") look(e.fn.of);
      };
      look(l.expr);
      for (const doc of seen) {
        const parts = doc.split("/");
        if (parts.length >= 4 && parts.length % 2 === 0 && parts.at(-1) === UID) out.add(parts.filter((_, i) => i % 2 === 0).join("/{}/"));
      }
    }
  }
  return [...out];
}

export function modelOf(rules: Rules, code: CodeCollection[], files: Map<string, string>): Model {
  const { kinds, common } = kindsOf(rules, files);

  // What an ordinary user's role is called, when roles are written down somewhere.
  const roleFacts = [...kinds.values()].flatMap((k) => k.facts.filter((f): f is Fact & { in: "doc" } => f.in === "doc" && typeof f.value === "string" && !f.list));
  const role = roleFacts[0];
  const selfServed = role ? offered(rules, role.doc.replace("{uid}", UID), role.path) : [];
  const inCode = role ? valuesOf(files, last(role.path)) : [];
  const plainRole = [...selfServed, ...inCode].find((v) => roleName(v) && !kinds.has(roleName(v)!)) ?? selfServed.find((v) => roleName(v));
  const baseName = (plainRole && roleName(plainRole)) || "user";
  // The rules may ask for the ordinary role by name too. It's the same kind of user.
  const same = kinds.get(baseName);
  kinds.delete(baseName);
  const base: Kind = { name: baseName, facts: same?.facts ?? (role ? [{ ...role, value: plainRole ?? "user" }] : []), uids: [], emails: [], open: true };
  const all = [base, ...kinds.values()];

  const facts = new Set(all.flatMap((k) => k.facts).flatMap((f) => (f.in === "token" || f.in === "doc" ? [partKey(f)] : [])));
  const collections = [...collectionKeys(rules, code)].map(([key, probe]): Collection => {
    const names = key.split("/{}/");
    const known = code.find((c) => c.path === key);
    return { key, names, ...shownPath(rules, names, Boolean(probe)), ...(probe ? { owners: [], byUser: names.map((n): Part | undefined => (PEOPLE.test(n) ? { in: "uid" } : undefined)), probe } : ownersOf(rules, names, known, facts)), ...(known ? { code: known } : {}) };
  });
  // A document has one name, whichever rule says what it's named after.
  for (const c of collections) {
    c.names.forEach((_, i) => {
      const same = c.names.slice(0, i + 1).join();
      c.byUser[i] ??= collections.find((x) => x.byUser[i] && x.names.slice(0, i + 1).join() === same)?.byUser[i];
    });
  }
  const parts = collections.flatMap((c) => [...c.owners.map((o) => o.of), ...c.byUser]).filter((p): p is Group => p !== undefined && isGroup(p));
  const groups = [...new Map(parts.map((p) => [partKey(p), p])).values()];
  collections.sort((a, b) => Number(Boolean(a.probe)) - Number(Boolean(b.probe)) || a.names.length - b.names.length || (a.key < b.key ? -1 : 1));
  return { rules, doors: doorsOf(rules), groups, kinds: all.slice(0, MOST_KINDS + 1), moreKinds: all.slice(MOST_KINDS + 1).map((k) => k.name), common, selfServed: selfServed.flatMap((v) => roleName(v) ?? []), collections };
}

export { alwaysTrue };
