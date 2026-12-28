// What there is to try: the kinds of user the rules tell apart, the collections they're about, and
// what makes a record somebody's own. All of it from the rules and the app's code.
import { looksOwned, PEOPLE, valuesOf, type CodeCollection } from "./code.js";
import { hideSecrets, isSecretId, isSecretName, withoutSecrets } from "./hidden.js";
import { alwaysTrue, covers, neverTrue, type Allow, type Expr, type Op, type Rules, type Segment } from "./rules.js";
import { callsOwn, read, refOf, textFor, waysOf, type Data, type Env, type Leaf, type Me, type Ref, type State, type V } from "./solve.js";

/** Stands for the caller while the rules are read, and for any record. */
const UID = "\u0001uid";
const EMAIL = "\u0001email";
const ANY = "\u0002";
/** The same in what's kept: users/{uid}. */
const mark = (s: string): string => s.replaceAll(UID, "{uid}").replaceAll(EMAIL, "{email}");
const isSelf = (v: unknown): v is typeof UID | typeof EMAIL => v === UID || v === EMAIL;
/** Is there a caller's id or email to fill in here? */
export const aboutCaller = (s: string): boolean => /\{(uid|email)\}/.test(s);
/** With a caller's own id and email in it. */
export const fillIn = (s: string, me: Me): string => s.replaceAll("{uid}", me.uid).replaceAll("{email}", String(me.token.email));

/** One thing that sets a kind of user apart. */
export type Fact = { value: V } & (
  | { in: "token"; path: string[]; list?: boolean }
  /**
   * A field of a document named after the user: users/{uid}, or {email}. Or one document for everybody,
   * with the user in it: a list that holds "{uid}", or a map with {uid} in its path.
   */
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
/**
 * A record of theirs that others name, by its id: the team a project says it's in. The rules look something
 * up there to see who's in it: "teams/{id}/members/{uid}" itself, or a field of "teams/{id}".
 */
export interface Through {
  in: "record";
  /** The collection it's in: "teams". */
  key: string;
  /** What's looked up. {id} is the record's, and {data.orgId} another field beside it. */
  doc: string;
  /** Where in it the caller has to be. Without one, it's enough that it's there. */
  field?: { path: string[]; how: OwnerField["how"]; of: Exclude<Part, Through> };
}
/** Something about the caller that a record, or its name, is compared with. */
export type Part = { in: "uid" } | { in: "email" } | Group | Through;

const partKey = (p: Part): string => (p.in === "record" ? `record|${p.key}` : "path" in p ? `${p.in}|${p.in === "doc" ? p.doc : ""}|${p.path.join(".")}` : p.in);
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

/**
 * Some rule asks about the caller and the record together, like whether they're in the project a task names.
 * How it does may be past what Sentinly works out, and then nothing says whose the record is. It isn't nobody's, though.
 */
export interface Tie {
  allow: Allow;
  /** The field, or the name in the path: "projectId". */
  by: string;
  /** The field, when something is looked up by it: a document it's in the path of, or an entry in a map or a list. */
  field?: string[];
  /** The collection it leads to, when it's the whole id of a document there. */
  key?: string;
  /** It's asked about the record as it is, and not only about what's sent. */
  old?: true;
  /** What's asked, as the rule has it. Missing when that can't be repeated somewhere else. */
  ask?: string;
}

export interface Collection {
  /** Every other part is a document's: "orders/{}/items". */
  key: string;
  /** The names of the collections in it. */
  names: string[];
  /** For each of them, the document's own id where the rules write it out: settings/global. */
  ids: Array<string | undefined>;
  /** The path in the report: /orders/{orderId}. */
  shown: string;
  /** The path without its last part. */
  shownList: string;
  owners: OwnerField[];
  /** For each document on the path: what about its user it's named after, if it is. */
  byUser: Array<Part | undefined>;
  ties: Tie[];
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
  /**
   * Parts of rules about somebody no rule has a name for, by where they're written, with the kind of user
   * that was given what they ask for. That kind gets in by something else too.
   */
  alongside: Map<number, string>;
  /** What every account has, for rules that ask for it, like a verified email. */
  common: Fact[];
  /** Role names the rules let people pick for themselves when they sign up. */
  selfServed: string[];
  collections: Collection[];
  /** Collections where a document named after a user is what lets them in: "teams/{}/members". */
  doors: string[];
  /** The groups people are in, like an organisation: every account is given one of its own. */
  groups: Group[];
  /** What makes somebody any kind of user, the kinds past the first few too. */
  facts: Fact[];
  /** Where the rules look up what somebody may do in one record or team only: /teams/{teamId}/members. */
  innerRoles: string[];
  /** Single documents the rules look things up in, the same one for every record and every caller. */
  shared: Set<string>;
}

const MOST_KINDS = 5;
/** What every ordinary account has, sooner or later. */
const ORDINARY = /^(is_?)?(active|enabled|verified|approved|confirmed|email_?verified|onboarded|registered|completed?|accepted|disabled|banned|blocked|suspended|deleted|locked)$/i;
const SIGN_IN = new Set(["email", "email_verified", "phone_number", "name", "firebase"]);

export const singular = (w: string): string => (/(sses|shes|ches|xes)$/.test(w) ? w.slice(0, -2) : /ies$/.test(w) ? `${w.slice(0, -3)}y` : /[^s]s$/.test(w) ? w.slice(0, -1) : w);
export const envOf = (a: Allow): Env => ({ scope: a.scope });

/** A state with nobody in particular in it, to see where each part of a rule reads from. */
function blank(op: Op, vars: Record<string, string>): State {
  return { op, me: { uid: UID, token: { email: EMAIL } }, vars, path: `${ANY}`, old: {}, fresh: {}, docs: {}, limit: 10 };
}
const varsOf = (path: Segment[]): Record<string, string> => Object.fromEntries(path.flatMap((s, i) => ("name" in s ? [[s.name, `${ANY}${i}`]] : [])));

/** Holds something in every field, that says which field it is. So a path with a field in it can be read before there's any record. */
const FIELD = `${ANY}.`;
function markedFields(text: string, under = ""): Data {
  const at = (k: string): V => {
    const path = `${under}${k}`;
    return new RegExp(String.raw`\.${k.replace(/\W/g, "\\$&")}\.\w+\b(?!\s*\()`).test(text) && !under ? markedFields(text, `${path}.`) : `${FIELD}${path}`;
  };
  return new Proxy({} as Data, {
    get: (_, k) => (typeof k === "string" ? at(k) : undefined),
    getOwnPropertyDescriptor: (_, k) => (typeof k === "string" ? { value: at(k), configurable: true, enumerable: true, writable: true } : undefined),
  });
}
const marked = (st: State, text: string): State => ({ ...st, old: markedFields(text), fresh: markedFields(text) });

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

const isDoc = (path: string): boolean => !path.includes(ANY) && path.split("/").length % 2 === 0;
/** Is this a document that only the caller's own id or email leads to? */
const ownDoc = (path: string): string | undefined => (isDoc(path) && aboutCaller(mark(path)) ? mark(path) : undefined);

const madeUp = (v: V): boolean => (typeof v === "string" ? v.includes(ANY) || mark(v) !== v : Array.isArray(v) && v.some(madeUp));

/** What one part of a rule asks of the caller. Several when any of them will do. */
function factsIn(l: Leaf, st: State): Fact[] {
  const e = l.expr;
  const at = (ref: Ref | undefined, value: V, list?: boolean): Fact[] => {
    if (!ref || (value === null && !list)) return [];
    if (ref.in === "token" && ref.path[0] === "uid") return typeof value === "string" ? [{ in: "uid", value }] : [];
    if (ref.in === "token" && ref.path.length === 1 && ref.path[0] === "email") return typeof value === "string" ? [{ in: "email", value }] : [];
    if (ref.in === "token" && ref.path.length) return [{ in: "token", path: ref.path, value, ...(list ? { list } : {}) }];
    if (ref.in !== "doc" || !isDoc(ref.doc!) || !ref.path.length || ref.path.some((p) => p.includes(ANY))) return [];
    const [doc, path] = [mark(ref.doc!), ref.path.map(mark)];
    // In a document for everybody, it's about the caller only when they're in it.
    if (aboutCaller(doc) ? isSelf(value) : !isSelf(value) && !path.some(aboutCaller)) return [];
    return [{ in: "doc", doc, path, value: typeof value === "string" ? mark(value) : value, ...(list ? { list } : {}) }];
  };
  const self = (x: Leaf["expr"]) => {
    const v = valueIn(l, x, st)?.v;
    return isSelf(v) || (Array.isArray(v) && v.length > 0 && v.every(isSelf)) ? v : undefined;
  };
  /** Being one of a map's keys. */
  const keyOf = (x: Leaf["expr"], key: V | undefined): Fact[] => {
    if (x.k !== "call" || x.fn.k !== "get" || x.fn.name !== "keys" || !isSelf(key)) return [];
    const ref = refOf(x.fn.of, l.env, st);
    return ref ? at({ ...ref, path: [...ref.path, key] }, true) : [];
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
    const [ref, v] = [refOf(e.a, l.env, st), literal(e.b)];
    return v === false || (v === null && ref?.in === "doc" && ref.path.some(isSelf)) ? at(ref, true) : [];
  }
  if (l.not) return [];
  if (e.k === "bin" && e.op === "in") {
    const [ref, list] = [refOf(e.a, l.env, st), literal(e.b)];
    if (ref && Array.isArray(list)) return list.flatMap((v) => at(ref, v));
    const [holder, v] = [refOf(e.b, l.env, st), literal(e.a) ?? self(e.a)];
    return holder && v !== undefined ? at(holder, v, true) : keyOf(e.b, v);
  }
  if (e.k === "call" && e.fn.k === "id" && e.fn.name === "exists") {
    const path = e.args[0] && valueIn(l, e.args[0], st)?.v;
    const doc = path && typeof path === "object" && "path" in path ? ownDoc(String(path.path)) : undefined;
    return doc ? [{ in: "exists", doc, value: true }] : [];
  }
  if (e.k === "call" && e.fn.k === "get" && ["hasAny", "hasAll", "hasOnly"].includes(e.fn.name)) {
    const [ref, list] = [refOf(e.fn.of, l.env, st), e.args[0] && (literal(e.args[0]) ?? self(e.args[0]))];
    if (!Array.isArray(list)) return [];
    return ref ? list.flatMap((v) => at(ref, v, true)) : list.flatMap((v) => keyOf(e.fn.k === "get" ? e.fn.of : e, v));
  }
  if (e.k === "call" && e.fn.k === "get" && e.fn.name === "matches") {
    const [ref, re] = [refOf(e.fn.of, l.env, st), e.args[0] && literal(e.args[0])];
    const text = typeof re === "string" ? textFor(re, "email") : undefined;
    return ref && text ? at(ref, text) : [];
  }
  return at(refOf(e, l.env, st), true);
}

/** The last name in a path that isn't somebody's own id. */
const last = (path: string[]): string => path.filter((p) => !aboutCaller(p)).at(-1) ?? "";
/** Asked of everybody, so it doesn't make a kind of its own. */
function isCommon(f: Fact): boolean {
  if (f.in === "token") return SIGN_IN.has(f.path[0]!) || ORDINARY.test(last(f.path));
  if (f.in === "exists") return PEOPLE.test(f.doc.split("/").at(-2)!);
  if (f.in !== "doc") return false;
  // An active account is an ordinary one. An active entry among the admins isn't.
  const names = f.doc.split("/").filter((_, i) => i % 2 === 0);
  if (!aboutCaller(f.doc) || !PEOPLE.test(names[0]!) || names.slice(1).some((n) => /^(roles?|permissions?|admins?|staff)$/i.test(n))) return false;
  return ORDINARY.test(last(f.path)) || (typeof f.value === "string" && ORDINARY.test(f.value));
}
const place = (f: Fact): string => (f.in === "doc" ? `${f.doc}|${f.path.join(".")}` : f.in === "exists" ? `${f.doc}|` : f.in === "token" ? `token|${f.path.join(".")}` : f.in);

/** Names that don't say what the people in a list are. */
const PLAIN_NAME = /^(uids?|ids?|e?mails?|users?|user_?ids?|members?|accounts?|people|list|all|data|values|entries|allowed|access|config(uration)?|settings?|private|roles?|permissions?|meta|system|app)$/i;
/** The names in a path, without an id that's a key. */
const namesIn = (doc: string): string[] => doc.split("/").filter((p, i, all) => !(i % 2 && isSecretId(all[i - 1], p)));

/** What the rules call this kind of user, if they do. */
function nameFor(facts: Fact[], names: string[]): string | undefined {
  const named = facts.find((f) => typeof f.value === "string" && !aboutCaller(f.value) && (f.in === "token" || f.in === "doc") && roleName(f.value) && f.value.length <= 24 && !isSecretName(last(f.path)));
  if (named) return roleName(String(named.value))!;
  // In a list or a map for everybody: what that's called, or the document it's in.
  const roll = facts.find((f) => f.in === "doc" && !aboutCaller(f.doc));
  if (roll && "doc" in roll && "path" in roll) {
    const said = [last(roll.path), ...namesIn(roll.doc).reverse()].find((n) => n && !PLAIN_NAME.test(n) && roleName(singular(n)));
    if (said) return roleName(singular(said))!;
    return [...names].reverse().map(roleName).find(Boolean);
  }
  const flag = facts.find((f) => (f.in === "token" || f.in === "doc") && f.value === true);
  if (flag && "path" in flag && roleName(last(flag.path)) && !(flag.in === "doc" && ORDINARY.test(last(flag.path)))) return roleName(last(flag.path))!;
  const listed = facts.find((f) => f.in === "exists") ?? (flag?.in === "doc" ? flag : undefined);
  if (listed && "doc" in listed) {
    const parts = namesIn(listed.doc);
    // admins/{uid}, or users/{uid}/roles/admin.
    return roleName(singular(aboutCaller(parts.at(-1)!) || PLAIN_NAME.test(parts.at(-1)!) ? parts.at(-2)! : parts.at(-1)!));
  }
  return [...names].reverse().map(roleName).find(Boolean);
}

function kindsOf(rules: Rules, files: Map<string, string>) {
  const kinds = new Map<string, Kind>();
  const common = new Map<string, Fact>();
  const unnamed: Array<{ kind: Kind; facts: Fact[]; at: number[] }> = [];
  for (const a of rules.allows) {
    for (const op of a.ops) {
      const st = blank(op, varsOf(a.path));
      for (const way of waysOf(a.condition, envOf(a))) {
        // Each part may be met in several ways: role in ["admin", "editor"] is two kinds.
        let sets: Array<{ facts: Fact[]; leaf?: Leaf; at: number[] }> = [{ facts: [], at: [] }];
        for (const l of way) {
          const some = factsIn(l, st);
          if (some.length) sets = sets.flatMap((s) => some.map((f) => ({ facts: [...s.facts, f], leaf: isCommon(f) ? s.leaf : (s.leaf ?? l), at: isCommon(f) ? s.at : [...s.at, l.expr.at] }))).slice(0, 40);
        }
        for (const { facts, leaf, at } of sets) {
          const special = facts.filter((f) => !isCommon(f));
          if (!special.length || !leaf) {
            for (const f of facts) if (!common.has(place(f))) common.set(place(f), f);
            continue;
          }
          const said = nameFor(special, leaf.names);
          const name = said ?? "admin";
          const kind = kinds.get(name) ?? { name, facts: [], uids: [], emails: [], open: false };
          kinds.set(name, kind);
          if (!said) unnamed.push({ kind, facts: special, at });
          if (!special.some((f) => f.in === "uid" || f.in === "email")) kind.open = true;
          for (const f of facts) {
            if (f.in === "uid") {
              if (!kind.uids.includes(String(f.value))) kind.uids.push(String(f.value));
            } else if (f.in === "email") {
              if (!kind.emails.includes(String(f.value))) kind.emails.push(String(f.value));
            } else if (!kind.facts.some((x) => place(x) === place(f) && (x.value === f.value || !("list" in x && x.list)))) kind.facts.push(f);
          }
          const outer = leaf.names.find((n) => roleName(n) === name) ?? leaf.names[0];
          const written = rules.quote(leaf.expr.at, leaf.expr.end);
          kind.test ??= outer && !takesArgs(a, outer) ? `${outer}()` : leaf.names.length ? undefined : written;
        }
      }
    }
  }
  // Somebody the rules don't name goes with the admins. Where those are admins by something else too, that's
  // what lets them in, and it says nothing about somebody with only this.
  const alongside = new Map<number, string>();
  for (const { kind, facts, at } of unnamed) {
    const has = new Set(facts.map(place));
    const named = facts.some((f) => f.in === "uid" || f.in === "email");
    if (kind.facts.some((f) => !isCommon(f) && !has.has(place(f))) || (!named && kind.uids.length + kind.emails.length > 1)) for (const i of at) alongside.set(i, kind.name);
  }
  return { kinds, common: [...common.values()], files, alongside };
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

interface Place {
  names: string[];
  ids: Array<string | undefined>;
  probe?: true;
}

function collectionKeys(rules: Rules, code: CodeCollection[], facts: Fact[]): Map<string, Place> {
  const keys = new Map<string, Place>();
  const add = (names: string[], probe = false, ids: Place["ids"] = []) => {
    const of = names.map((_, i) => ids[i]);
    const key = of.some(Boolean) ? names.map((n, i) => (of[i] || i < names.length - 1 ? `${n}/${of[i] ?? "{}"}` : n)).join("/") : toKey(names);
    if (!probe) keys.set(key, { names, ids: of });
    else if (!keys.has(key)) keys.set(key, { names, ids: of, probe: true });
  };
  for (const c of code) add(c.path.split("/{}/"));
  // A document that says who somebody is, and that some rule lets people write in, whatever that rule calls it.
  for (const f of facts) {
    if (f.in !== "doc" && f.in !== "exists") continue;
    const parts = f.doc.split("/");
    if (rules.allows.some((a) => !neverTrue(a) && a.ops.some((o) => o === "create" || o === "update") && covers(a.path, parts))) add(parts.filter((_, i) => i % 2 === 0));
  }
  const newer = /\brules_version\s*=\s*["']2/.test(rules.text);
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
    // A document by its own id: match /settings/global.
    const ids = path.slice(0, at).flatMap((s, i) => (i % 2 ? ["lit" in s ? s.lit : undefined] : []));
    if (at >= path.length) {
      if (path.length % 2 === 0) for (const w of ways) add(w.names, w.probe && !neverTrue(a), ids);
      continue;
    }
    if (neverTrue(a)) continue;
    // {path=**}/comments/{id}: comments, wherever they are. {document=**}: everything from here on.
    const after = path.slice(at + 1).filter((s): s is { lit: string } => "lit" in s);
    for (const w of ways) {
      if (after.length) {
        const ends = after.map((s) => s.lit);
        if (![...keys.keys()].some((k) => k.split("/{}/").slice(-ends.length).join() === ends.join())) add([...w.names, ...ends]);
      } else {
        // From version 2 on, users/{uid}/{document=**} is about users/{uid} itself too.
        if (w.names.length && (newer || "lit" in path[at]!)) add(w.names, w.probe, ids);
        add([...w.names, OTHER], true, ids);
      }
    }
  }
  return keys;
}

const docParts = (names: string[], ids: Place["ids"] = []): string[] => names.flatMap((n, i) => [n, ids[i] ?? `${ANY}id`]);

/** Rules for this operation on this collection's documents, with what their names stand for. */
export function rulesFor(rules: Rules, op: Op, doc: string[]): Array<{ allow: Allow; vars: Record<string, string> }> {
  return rules.allows.flatMap((allow) => {
    const vars = allow.ops.includes(op) ? covers(allow.path, doc) : undefined;
    return vars ? [{ allow, vars: Object.fromEntries(vars) }] : [];
  });
}

/** What a rule compares with, when that's something about the caller. */
function partIn(r: Ref | undefined, facts: Set<string>): Exclude<Part, Through> | undefined {
  if (r?.in === "token" && r.path.length === 1 && (r.path[0] === "uid" || r.path[0] === "email")) return { in: r.path[0] };
  if (!r?.path.length || r.path.some((p) => isSelf(p) || p.startsWith(ANY))) return undefined;
  const doc = r.in === "doc" ? ownDoc(r.doc!) : undefined;
  const group: Group | undefined = doc ? { in: "doc", doc, path: r.path } : r.in === "token" && !SIGN_IN.has(r.path[0]!) ? { in: "token", path: r.path } : undefined;
  // What makes somebody staff isn't a group they're in.
  return group && !facts.has(partKey(group)) ? group : undefined;
}

/** The other records a part of a rule looks the caller up in, with the fields and names that lead there still marked in their paths. */
function lookedInto(l: Leaf, st: State, facts: Set<string>): Array<Pick<Through, "doc" | "field">> {
  const out: Array<Pick<Through, "doc" | "field">> = [];
  const e = l.expr;
  // Named after the caller: that it's there, or what it says of them.
  for (const doc of docsIn(l, st)) if (doc.split("/").some(isSelf)) out.push({ doc });
  const keyed = (x: Leaf["expr"]) => {
    const r = refOf(x, l.env, st);
    const i = r?.path.findIndex(isSelf) ?? -1;
    if (r?.in === "doc" && i > 0) out.push({ doc: r.doc!, field: { path: r.path.slice(0, i), how: "map", of: { in: r.path[i] === UID ? "uid" : "email" } } });
  };
  const within = (x: Leaf["expr"], how: OwnerField["how"], of: Exclude<Part, Through> | undefined) => {
    const r = refOf(x, l.env, st);
    if (of && r?.in === "doc" && r.path.length && !r.path.some(isSelf)) out.push({ doc: r.doc!, field: { path: r.path, how, of } });
  };
  if (e.k === "bin") {
    [e.a, e.b].forEach(keyed);
    const [a, b] = [partIn(refOf(e.a, l.env, st), facts), partIn(refOf(e.b, l.env, st), facts)];
    if (e.op === "==") {
      within(e.a, "is", b);
      within(e.b, "is", a);
    } else if (e.op === "in") {
      const keys = e.b.k === "call" && e.b.fn.k === "get" && e.b.fn.name === "keys" ? e.b.fn.of : undefined;
      within(keys ?? e.b, keys ? "map" : "list", a);
    }
  } else {
    keyed(e);
    if (e.k === "call" && e.fn.k === "get" && ["hasAny", "hasAll", "hasOnly"].includes(e.fn.name) && e.args[0]) {
      const list = valueIn(l, e.args[0], st)?.v;
      const me = Array.isArray(list) ? list.find(isSelf) : undefined;
      within(e.fn.of, "list", me && { in: me === UID ? "uid" : "email" });
    }
  }
  return out;
}

function ownersOf(rules: Rules, { names, ids }: Place, code: CodeCollection | undefined, facts: Set<string>): { owners: OwnerField[]; byUser: Array<Part | undefined> } {
  const owners = new Map<string, OwnerField>();
  const parts = docParts(names, ids).map((p, i) => (p.startsWith(ANY) ? `${ANY}${i}` : p));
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
        const part = (r: Ref | undefined) => partIn(r, facts);
        const named = (r: Ref | undefined, of: Part) => {
          const i = r?.in === "var" ? parts.indexOf(vars[r.path[0]!] ?? "") : -1;
          // A document by its own id isn't named after whoever another rule would name it for.
          if (i > 0 && !ids[(i - 1) / 2]) byUser[(i - 1) / 2] ??= of;
        };
        // members[request.auth.uid], alone or against a role in this record.
        const keyed = (x: Leaf["expr"], value: V) => {
          const r = field(refOf(x, l.env, st));
          const i = r?.path.findIndex(isSelf) ?? -1;
          if (r && i > 0) add({ path: r.path.slice(0, i), how: "map", of: { in: r.path[i] === UID ? "uid" : "email" }, value });
        };
        if (l.not) continue;
        if (e.k !== "bin") {
          keyed(e, true);
          if (e.k === "call" && e.fn.k === "get" && ["hasAny", "hasAll", "hasOnly"].includes(e.fn.name) && e.args[0]) {
            const [r, v] = [field(refOf(e.fn.of, l.env, st)), valueIn(l, e.args[0], st)];
            const me = Array.isArray(v?.v) ? v.v.find(isSelf) : undefined;
            if (r && me) add({ path: r.path, how: "list", of: { in: me === UID ? "uid" : "email" } });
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
  // Whose it is through another record: a project in a team belongs to whoever is in that team.
  for (const op of ["get", "list", "create", "update", "delete"] as const) {
    for (const { allow, vars } of rulesFor(rules, op, parts)) {
      const st = marked({ ...blank(op, vars), path: parts.join("/") }, rules.text);
      for (const l of waysOf(allow.condition, envOf(allow)).flat()) {
        if (l.not) continue;
        for (const { doc, field } of lookedInto(l, st, facts)) {
          const at = doc.split("/");
          at.forEach((id, i) => {
            if (i % 2 === 0 || !id.startsWith(ANY)) return;
            const key = toKey(at.slice(0, i).filter((_, n) => n % 2 === 0));
            const said = at.map((p, n) => (n === i ? "{id}" : p.startsWith(FIELD) ? `{data.${p.slice(FIELD.length)}}` : p.startsWith(ANY) ? `{${Object.keys(vars).find((v) => vars[v] === p) ?? "id"}}` : mark(p))).join("/");
            const of: Through = { in: "record", key, doc: said, ...(field ? { field } : {}) };
            // In a list of the caller's own, like what they've bought: that lets them add something about it, and it stays theirs.
            const listed = at.slice(0, i).some(isSelf);
            if (!id.startsWith(FIELD)) {
              const n = parts.indexOf(id);
              if (n > 0 && !ids[(n - 1) / 2] && key !== toKey(names.slice(0, (n + 1) / 2))) byUser[(n - 1) / 2] ??= of;
            } else if (!(listed && op === "create")) {
              const path = id.slice(FIELD.length).split(".");
              add({ path, how: "is", of: looksOwned(path.at(-1)!) ? { in: "uid" } : of });
            }
          });
        }
      }
    }
  }
  // Nothing says whose it is, but a field's name does.
  if (!owners.size && !byUser.at(-1)) for (const f of [...Object.keys(code?.fields ?? {}), ...fieldsIn(rules, parts)]) if (looksOwned(f)) add({ path: [f], how: "is", of: { in: "uid" } });
  names.forEach((n, i) => {
    if (PEOPLE.test(n) && !ids[i] && !(i === names.length - 1 && [...owners.values()].some((o) => !isGroup(o.of)))) byUser[i] ??= { in: "uid" };
  });
  // One document for everybody isn't anybody's, whoever it names.
  return { owners: ids.at(-1) && !byUser.some(Boolean) && names.every((_, i) => ids[i]) ? [] : [...owners.values()], byUser };
}

/** What one part of a rule is about: who's asking, and which fields and names in the path. */
function mentioned(l: Leaf, st: State): { caller: boolean; ties: Array<Pick<Tie, "by" | "field" | "key" | "old">> } {
  let caller = false;
  const ties: Array<Pick<Tie, "by" | "field" | "key" | "old">> = [];
  const look = (e: Expr, env: Env, inPath: boolean, key: string | undefined, deep: number): void => {
    if (deep > 60) return;
    const next = (x: Expr, path = inPath, to = env, at?: string) => look(x, to, path, at, deep + 1);
    const ref = refOf(e, env, st);
    if (ref?.in === "token") {
      caller = true;
      // token.teams[resource.data.teamId]
      for (const p of ref.path) {
        const by = p.startsWith(FIELD) ? p.slice(FIELD.length) : Object.keys(st.vars).find((v) => st.vars[v] === p);
        if (by) ties.push({ by });
      }
    } else if (ref?.in === "var") ties.push({ by: ref.path[0]! });
    else if ((ref?.in === "old" || ref?.in === "fresh") && ref.path.length) {
      // Past a field with the caller in it, like members[request.auth.uid], it's the caller too.
      const own = ref.path.findIndex((p) => isSelf(p) || p.startsWith(ANY));
      if (ref.path.some(isSelf)) caller = true;
      const field = own < 0 ? ref.path : ref.path.slice(0, own);
      if (field.length) ties.push({ by: field.join("."), ...(inPath ? { field } : {}), ...(key ? { key } : {}), ...(ref.in === "old" && !l.not ? { old: true } : {}) });
    } else {
      const mine = callsOwn(e, env);
      const bound = e.k === "id" ? env.bound?.get(e.name) : undefined;
      if (mine) next(mine.result, inPath, mine.env, key);
      else if (bound) next(bound.expr, inPath, bound.env, key);
      else if (e.k === "get") e.of.k === "id" && e.of.name === "request" && e.name === "auth" ? (caller = true) : next(e.of);
      else if (e.k === "idx") {
        next(e.of);
        // The caller's teams may be a map as well as documents: roles[resource.data.teamId].
        next(e.i, true);
      }
      else if (e.k === "slice") next(e.of);
      else if (e.k === "un" || e.k === "is") next(e.e);
      else if (e.k === "bin") {
        next(e.a, inPath || e.op === "in");
        next(e.b);
      } else if (e.k === "if") [e.c, e.t, e.e].forEach((x) => next(x));
      else if (e.k === "list") e.items.forEach((x) => next(x));
      else if (e.k === "map") e.entries.forEach((x) => next(x.value));
      else if (e.k === "call") {
        if (e.fn.k === "get") next(e.fn.of);
        const path = e.fn.k === "id" && e.fn.name === "path";
        e.args.forEach((x) => next(x, inPath || path));
      } else if (e.k === "path") {
        const from = e.parts[0] === "databases" && e.parts[2] === "documents" ? 3 : 0;
        const at = e.parts.slice(from);
        at.forEach((p, i) => {
          if (typeof p === "string") return;
          const names = at.slice(0, i).filter((_, n) => n % 2 === 0);
          next(p, true, env, i % 2 && names.every((n) => typeof n === "string") ? toKey(names as string[]) : undefined);
        });
      }
    }
  };
  look(l.expr, l.env, false, undefined, 0);
  return { caller, ties };
}

/** The parts of a condition that are joined with "and" and "or", as written. */
const partsOf = (e: Expr | undefined): Expr[] => (!e ? [] : e.k === "bin" && (e.op === "&&" || e.op === "||") ? [...partsOf(e.a), ...partsOf(e.b)] : [e]);

/** Every way the rules tie a record of this kind to who's asking. */
function tiesOf(rules: Rules, { names, ids }: Place): Tie[] {
  // One document for everybody isn't anybody's.
  if (names.every((_, i) => ids[i])) return [];
  const parts = names.flatMap((n, i) => [n, ids[i] ?? `${ANY}${i}`]);
  const out = new Map<string, Tie>();
  for (const op of ["get", "list", "create", "update", "delete"] as const) {
    for (const { allow, vars } of rulesFor(rules, op, parts)) {
      const st: State = { ...marked(blank(op, vars), rules.text), path: parts.join("/") };
      for (const part of partsOf(allow.condition)) {
        for (const l of waysOf(part, envOf(allow)).flat()) {
          const { caller, ties } = mentioned(l, st);
          if (!caller) continue;
          for (const t of ties) {
            const id = `${allow.span[0]}|${t.by}`;
            const had = out.get(id);
            const ask = l.not ? undefined : rules.text.slice(part.at, part.end).replace(/\s+/g, " ").trim();
            out.set(id, { allow, ...had, ...t, ...(had?.ask || ask ? { ask: had?.ask ?? ask! } : {}) });
          }
        }
      }
    }
  }
  return [...out.values()];
}

/** The ties of these records, or else of the ones they're under. */
export function tiesAt(c: Collection, all: Collection[]): Tie[] {
  for (let i = c.names.length; i > 0; i--) {
    const ties = i === c.names.length ? c.ties : (all.find((x) => x.key === toKey(c.names.slice(0, i)))?.ties ?? []);
    if (ties.length) return ties;
  }
  return [];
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
          if ((r?.in === "old" || r?.in === "fresh") && r.path[0] && !isSelf(r.path[0])) out.add(r.path[0]);
          if (e.k === "bin") [e.a, e.b].forEach(look);
          else if (e.k === "is" || e.k === "un") look(e.e);
          else if (e.k === "call") {
            if (e.fn.k === "get") look(e.fn.of);
            const list = e.fn.k === "get" && /^has(All|Any|Only)$/.test(e.fn.name) && e.fn.of.k === "call" && e.args[0] ? valueIn(l, e.args[0], st)?.v : undefined;
            if (Array.isArray(list)) for (const v of list) if (typeof v === "string" && !isSelf(v)) out.add(v);
          }
        };
        look(l.expr);
      }
    }
  }
  return [...out];
}

/** /orders/{orderId}, with the names the rules use. */
function shownPath(rules: Rules, { names, ids: written, probe }: Place): { shown: string; shownList: string } {
  const parts = docParts(names, written);
  const rule = rules.allows.find((a) => a.path.length === parts.length && a.path.every((s, i) => ("lit" in s ? s.lit === parts[i] : !s.rest && i % 2 === 1)));
  const ids = names.map((n, i) => {
    if (written[i]) return written[i];
    const s = rule?.path[i * 2 + 1];
    return s && "name" in s ? s.name : `${singular(n).replace(/[-_](\w)/g, (_, c: string) => c.toUpperCase())}Id`;
  });
  const shownNames = names.map((n) => (probe && n === OTHER ? "{collection}" : n));
  const id = (i: number) => (written[i] ? written[i] : `{${probe && i === names.length - 1 ? "id" : ids[i]}}`);
  const list = `/${shownNames.map((n, i) => (i ? `${id(i - 1)}/${n}` : n)).join("/")}`;
  const safe = (path: string) => withoutSecrets(path, rules.secrets);
  return { shown: safe(`${list}/${id(names.length - 1)}`), shownList: safe(list) };
}

/** The documents one part of a rule looks at beside the record itself. */
function docsIn(l: Leaf, st: State): string[] {
  const seen = new Set<string>();
  const look = (e: Leaf["expr"]): void => {
    if (e.k === "call" && e.fn.k === "id" && ["exists", "get", "existsAfter", "getAfter"].includes(e.fn.name) && e.args[0]) {
      const path = valueIn(l, e.args[0], st)?.v;
      if (path && typeof path === "object" && "path" in path) seen.add(String(path.path));
    }
    const ref = refOf(e, l.env, st);
    if (ref?.in === "doc") seen.add(ref.doc!);
    if (e.k === "bin") [e.a, e.b].forEach(look);
    else if (e.k === "is" || e.k === "un") look(e.e);
    else if (e.k === "get") look(e.of);
    else if (e.k === "call" && e.fn.k === "get") look(e.fn.of);
  };
  look(l.expr);
  return [...seen];
}

/** Every document some rule looks at. One that a field leads to is in it too, with that field marked in its path. */
function lookedUp(rules: Rules): Set<string> {
  const out = new Set<string>();
  for (const a of rules.allows) {
    const st = marked(blank(a.ops[0]!, varsOf(a.path)), rules.text);
    for (const l of waysOf(a.condition, envOf(a)).flat()) for (const doc of docsIn(l, st)) out.add(doc);
  }
  return out;
}

/** Where a rule asks what role the caller has in one record: its members map, or a document under it with their id. */
function innerRolesOf(rules: Rules): string[] {
  const out = new Set<string>();
  const shown = (doc: string) => `/${doc.split("/").map((p, i, all) => (p.includes(ANY) ? `{${singular(all[i - 1] ?? "record").replace(/\W/g, "")}Id}` : p)).join("/")}`;
  for (const a of rules.allows) {
    const vars = varsOf(a.path);
    const own = a.path.map((s, i) => ("lit" in s ? s.lit : `${ANY}${i}`)).join("/");
    const st = marked(blank(a.ops[0]!, vars), rules.text);
    for (const l of waysOf(a.condition, envOf(a)).flat()) {
      const e = l.expr;
      if (e.k !== "bin" && !(e.k === "call" && e.fn.k === "get")) continue;
      const sides = e.k === "bin" ? [[e.a, e.b], [e.b, e.a]] : e.args[0] && e.fn.k === "get" ? [[e.fn.of, e.args[0]]] : [];
      for (const [x, y] of sides) {
        const [ref, v] = [refOf(x!, l.env, st), valueIn(l, y!, st)];
        if (!ref || !v || v.who || madeUp(v.v) || !(typeof v.v === "string" || typeof v.v === "number" || Array.isArray(v.v))) continue;
        const inRecord = ref.in === "old" && ref.path.some(isSelf);
        const inOther = ref.in === "doc" && ref.doc!.includes(ANY) && (ref.path.some(isSelf) || ref.doc!.split("/").some(isSelf));
        if (!inRecord && !inOther) continue;
        const doc = inRecord ? own : ref.doc!;
        out.add(shown(doc.split("/").some(isSelf) ? doc.slice(0, doc.lastIndexOf("/")) : doc));
      }
    }
  }
  return [...out];
}

/** Documents under another record, named by the caller's id, that some rule looks for. */
const doorsOf = (docs: Set<string>): string[] => [
  ...new Set(
    [...docs].flatMap((doc) => {
      const parts = doc.split("/");
      return parts.length >= 4 && parts.length % 2 === 0 && parts.at(-1) === UID ? [parts.filter((_, i) => i % 2 === 0).join("/{}/")] : [];
    }),
  ),
];

export function modelOf(read: Rules, code: CodeCollection[], files: Map<string, string>): Model {
  const rules = hideSecrets(read);
  const { kinds, common, alongside } = kindsOf(rules, files);

  // What an ordinary user's role is called, when roles are written down somewhere.
  const roleFacts = [...kinds.values()].flatMap((k) => k.facts.filter((f): f is Fact & { in: "doc" } => f.in === "doc" && aboutCaller(f.doc) && typeof f.value === "string" && !f.list));
  const role = roleFacts[0];
  const selfServed = role ? offered(rules, role.doc.replaceAll("{uid}", UID).replaceAll("{email}", EMAIL), role.path) : [];
  const inCode = role ? valuesOf(files, last(role.path)) : [];
  const plainRole = [...selfServed, ...inCode].find((v) => roleName(v) && !kinds.has(roleName(v)!)) ?? selfServed.find((v) => roleName(v));
  const baseName = (plainRole && roleName(plainRole)) || "user";
  // The rules may ask for the ordinary role by name too. It's the same kind of user.
  const same = kinds.get(baseName);
  kinds.delete(baseName);
  const base: Kind = { name: baseName, facts: same?.facts ?? (role ? [{ ...role, value: plainRole ?? "user" }] : []), uids: [], emails: [], open: true };
  const all = [base, ...kinds.values()];

  const facts = new Set(all.flatMap((k) => k.facts).flatMap((f) => (f.in === "token" || f.in === "doc" ? [partKey(f)] : [])));
  const special = all.flatMap((k) => k.facts);
  const collections = [...collectionKeys(rules, code, special)].map(([key, place]): Collection => {
    const { names, ids, probe } = place;
    const known = code.find((c) => c.path === toKey(names));
    return { key, names, ids, ...shownPath(rules, place), ...(probe ? { owners: [], byUser: names.map((n): Part | undefined => (PEOPLE.test(n) ? { in: "uid" } : undefined)), probe, ties: [] } : { ...ownersOf(rules, place, known, facts), ties: tiesOf(rules, place) }), ...(known ? { code: known } : {}) };
  });
  // users/{email}: named by somebody's email, wherever that's said.
  for (const f of special) {
    if (f.in !== "doc" && f.in !== "exists") continue;
    const parts = f.doc.split("/");
    const i = parts.indexOf("{email}");
    if (i < 0 || !PEOPLE.test(parts[i - 1]!)) continue;
    for (const c of collections) if (!c.probe && c.names.slice(0, (i + 1) / 2).join() === parts.filter((_, n) => n % 2 === 0 && n < i).join()) c.byUser[(i - 1) / 2] = { in: "email" };
  }
  // A document has one name, whichever rule says what it's named after.
  for (const c of collections) {
    c.names.forEach((_, i) => {
      const same = c.names.slice(0, i + 1).join();
      if (!c.ids[i]) c.byUser[i] ??= collections.find((x) => x.byUser[i] && x.names.slice(0, i + 1).join() === same)?.byUser[i];
    });
  }
  // Two that are each named after the other: one of them has to have a name of its own.
  const named = (key: string) => collections.find((c) => c.key === key);
  for (const c of collections) {
    c.byUser.forEach((_, i) => {
      const seen = new Set<string>();
      for (let of = c.byUser[i]; of?.in === "record" && c.byUser[i]; of = named(of.key)?.byUser.at(-1)) {
        if (of.key === toKey(c.names.slice(0, i + 1)) || seen.has(of.key)) c.byUser[i] = undefined;
        seen.add(of.key);
      }
    });
  }
  const inside = (p: Part | undefined) => (p?.in === "record" ? p.field?.of : p);
  const parts = collections.flatMap((c) => [...c.owners.map((o) => inside(o.of)), ...c.byUser.map(inside)]).filter((p): p is Group => p !== undefined && isGroup(p));
  const groups = [...new Map(parts.map((p) => [partKey(p), p])).values()];
  collections.sort((a, b) => Number(Boolean(a.probe)) - Number(Boolean(b.probe)) || a.names.length - b.names.length || (a.key < b.key ? -1 : 1));
  const docs = lookedUp(rules);
  return { rules, alongside, doors: doorsOf(docs), innerRoles: innerRolesOf(rules).map((p) => withoutSecrets(p, rules.secrets)), shared: new Set([...docs].filter((d) => isDoc(d) && !ownDoc(d))), facts: special, groups, kinds: all.slice(0, MOST_KINDS + 1), moreKinds: all.slice(MOST_KINDS + 1).map((k) => k.name), common, selfServed: selfServed.flatMap((v) => roleName(v) ?? []), collections };
}

export { alwaysTrue };
