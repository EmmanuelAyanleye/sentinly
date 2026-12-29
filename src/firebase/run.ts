// Tries everything the rules decide about: reading, listing, adding, changing and deleting a record
// of every collection, as each kind of user and signed out, on their own records and on others'.
// It all happens in the emulator. What the emulator answers is the result, whatever this expected.
import { compareActions } from "../actions/types.js";
import { TEST_EMAIL_DOMAIN } from "../auth/test-email.js";
import { ANONYMOUS } from "../run/main-pass.js";
import type { RuleRef, Try } from "../run/results.js";
import { SHARED_WORD } from "../lock/entries.js";
import { actionInScope, type Scope } from "../lock/scope.js";
import { claimsOf, type Emulator, type Answer, type Filter, type Write } from "./emulator.js";
import { fixFor, namesSender, sayRule, sayStricter, type Hole } from "./fixes.js";
import { withoutSecrets } from "./hidden.js";
import { aboutCaller, envOf, fieldsIn, fillIn, rulesFor, singular, tiesAt, type Collection, type Fact, type Kind, type Model, type OwnerField, type Part, type Tie } from "./model.js";
import { heldIn, type Held } from "./held.js";
import { neverTrue, OPS, spanOf, type Allow, type Op } from "./rules.js";
import { stricterThan, type Locked } from "./stricter.js";
import { copyData, holds, isData, mendAll, neverFor, other, refOf, sameValue, sample, solve, Time, unmet, valueAt, waysOf, type Data, type Leaf, type Me, type Ref, type State, type V, type Wishes } from "./solve.js";

export interface Person {
  label: string;
  role: string;
  me: Me;
}

export interface Tries {
  tries: Try[];
  people: Person[];
  partly: Array<{ action: string; reason: string }>;
  /** The parts of rules that nobody got through by, as Sentinly couldn't work out what they ask for. */
  halves: string[];
  /** Rules that let somebody into any collection at all, by ruleKey. */
  wild: string[];
  /** What a stricter rule is about too, by action: "line 8 is stricter about /settings/stripe". */
  locked: Map<string, string>;
  /** Which fields each collection's records have, and whether they belong to anybody, by its shown path. */
  about: Map<string, { fields: string[]; owned: boolean; /** What in them the rules tell by who may get in, when that doesn't say whose they are. */ tiedBy?: string; checksWhatsSent: boolean; /** Nobody but staff got to write, or to read. */ staffWrites: boolean; staffReads: boolean; comments: Map<Op, string[]> }>;
}

/** One rule, where two may be on the same line. */
export const ruleKey = (r: Pick<RuleRef, "line" | "match" | "allow">): string => `${r.line} ${r.match} ${r.allow}`;

const slug = (label: string) => label.replace(/[^a-z0-9]+/gi, "-");
const setIn = (d: Data, path: string[], v: V) => {
  let at = d;
  for (const p of path.slice(0, -1)) {
    if (!isData(at[p])) at[p] = {};
    at = at[p] as Data;
  }
  at[path.at(-1)!] = v;
};
const segments = (path: string) => path.split("/");
/** What a record of this person's is called when nothing says. */
const plainId = (collection: string, p: Person): string => `sentinly-${collection.replace(/_/g, "-")}-${slug(p.label)}`;
/** In what a hole needs: a value that only has to be the same as what's sent. */
const KNOWN = "(known)";
const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/"));

export const actionsOf = (c: Collection): Array<{ op: Op; action: string }> => [
  // One document by its own id isn't something to list.
  ...(c.ids.at(-1) ? [] : [{ op: "list" as const, action: `GET ${c.shownList}` }]),
  { op: "create", action: `POST ${c.ids.at(-1) ? c.shown : c.shownList}` },
  { op: "get", action: `GET ${c.shown}` },
  { op: "update", action: `PATCH ${c.shown}` },
  { op: "delete", action: `DELETE ${c.shown}` },
];

const valueIn = (d: Data | null | undefined, path: string[]): V | undefined => path.reduce<V | undefined>((v, k) => (isData(v) ? v[k] : undefined), d ?? undefined);
/** Write in a document what makes this caller somebody of a kind. In a list for everybody, they join who's there. */
function factIn(doc: Data, f: Fact, me: Me): void {
  if (f.in !== "doc") return;
  const [path, v] = [f.path.map((p) => fillIn(p, me)), typeof f.value === "string" ? fillIn(f.value, me) : f.value];
  const now = aboutCaller(f.doc) ? undefined : valueIn(doc, path);
  setIn(doc, path, !f.list ? v : Array.isArray(now) ? (now.some((x) => sameValue(x, v)) ? now : [...now, v]) : [v]);
}

/** Two accounts of a kind, or as many as the rules name when it's about certain accounts. */
export function peopleOf(role: string, kind: Kind | undefined, common: Fact[], groups: Model["groups"] = [], docs: Record<string, Data> = {}): { people: Person[]; docs: Record<string, Data> } {
  const people: Person[] = [];
  const named = [...(kind?.uids ?? []).map((uid) => ({ uid })), ...(kind?.emails ?? []).map((email) => ({ email }))] as Array<{ uid?: string; email?: string }>;
  for (let i = 1; i <= 2; i++) {
    const as = named[i - 1];
    if (!as && kind && !kind.open) break;
    const label = `${role} ${i}`;
    const uid = as?.uid ?? `sentinly-${slug(label)}`;
    const token: Data = { email: as?.email ?? `sentinly-${slug(label)}@${TEST_EMAIL_DOMAIN}`, email_verified: true, name: `Sentinly ${label}`, firebase: { sign_in_provider: "password" } };
    const me = { uid, token };
    for (const f of [...common, ...(kind?.facts ?? [])]) {
      if (f.in === "token") setIn(token, f.path, f.list ? [f.value] : f.value);
      if (f.in === "doc" || f.in === "exists") factIn((docs[fillIn(f.doc, me)] ??= {}), f, me);
    }
    // One name for all of theirs: rules may look for the same group in two places.
    const mine = `sentinly-group-${slug(label)}`;
    for (const g of groups) {
      if (g.in === "doc") setIn((docs[fillIn(g.doc, me)] ??= {}), g.path, g.list ? [mine] : mine);
      else setIn(token, g.path, g.list ? [mine] : mine);
    }
    people.push({ label, role, me });
  }
  return { people, docs };
}

interface Found {
  person: Person;
  path: string;
  /** The record as its owner made it, with times the database fills in. */
  sent: Data;
}

/** One way of sending something: the state it needs, and what's sent. */
interface Attempt {
  state: State;
  allow: Allow | undefined;
  sure: boolean;
  /** All but what only the emulator can tell. */
  open?: boolean;
}

export interface Going {
  rulesText: string;
  file: string;
  model: Model;
  roles: string[];
  /** Roles that may see and change other people's records. */
  staff: string[];
  emulator: Emulator;
  scope: Scope;
  log: (line: string) => void;
  keepAnswers?: boolean;
}

export class RulesRun {
  readonly tries: Try[] = [];
  readonly people: Person[] = [];
  private readonly db: Record<string, Data | null> = {};
  private readonly records = new Map<string, Found>();
  private readonly factPlaces = new Set<string>();
  private readonly locked = new Map<string, string>();
  /** Parts of conditions Sentinly can't work out, by action, that the emulator said yes to. */
  private readonly saidYes = new Set<string>();
  /** The documents that say who everybody is, as they were made. */
  private readonly made: Record<string, Data> = {};

  constructor(private readonly go: Going) {
    for (const role of go.roles) {
      const { people } = peopleOf(role, go.model.kinds.find((k) => k.name === role), go.model.common, go.model.groups, this.made);
      this.people.push(...people);
    }
    Object.assign(this.db, this.made);
    for (const { me } of this.people) {
      for (const f of [...go.model.facts, ...go.model.groups]) {
        if (f.in === "doc") this.factPlaces.add(`${fillIn(f.doc, me)}|${fillIn(f.path[0]!, me)}`);
        else if (f.in === "exists") this.factPlaces.add(`${fillIn(f.doc, me)}|`);
      }
    }
  }

  /** What a record of this person's holds, where the rules compare it with something about them. */
  private partOf(of: Part, p: Person): string {
    if (of.in === "uid") return p.me.uid;
    if (of.in === "email") return String(p.me.token.email);
    if (of.in === "record") {
      const c = this.go.model.collections.find((x) => x.key === of.key);
      return c ? this.idFor(c, c.names.length - 1, p) : plainId(of.key.split("/{}/").at(-1)!, p);
    }
    const from = of.in === "token" ? p.me.token : this.made[fillIn(of.doc, p.me)];
    const v = of.path.reduce<V | undefined>((d, k) => (isData(d) ? d[k] : undefined), from);
    return String(Array.isArray(v) ? v[0] : v);
  }

  // ---------- the database, and what's known to be in it ----------

  private async admin(writes: Write[]): Promise<void> {
    if (!writes.length) return;
    const res = await this.go.emulator.write(writes, "admin");
    if (res.status !== 200) throw new Error(`The emulator refused Sentinly's own records: ${res.text.slice(0, 300)}`);
  }

  private async keep(path: string, data: Data): Promise<void> {
    // Times are written out, so reading them back gives the same.
    const real = (v: V): V => (v instanceof Time ? new Time(v.ms) : Array.isArray(v) ? v.map(real) : isData(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, real(x)])) : v);
    this.db[path] = real(data) as Data;
    await this.admin([{ set: path, data: this.db[path]! }]);
  }

  /** Put a document back as it was. */
  private async restore(paths: Iterable<string>): Promise<void> {
    await this.admin([...new Set(paths)].map((p) => (this.db[p] ? { set: p, data: this.db[p]! } : { remove: p })));
  }

  // ---------- whose is whose ----------

  private idFor(c: Collection, i: number, p: Person): string {
    if (c.ids[i]) return c.ids[i];
    return c.byUser[i] ? this.partOf(c.byUser[i], p) : plainId(c.names[i]!, p);
  }
  private pathFor(c: Collection, p: Person): string {
    // A record's parents are the ones its owner has already.
    return c.names.flatMap((n, i) => [n, this.idFor((c.ids[i] ? undefined : this.go.model.collections.find((x) => x.key === c.names.slice(0, i + 1).join("/{}/"))) ?? c, i, p)]).join("/");
  }
  private ownerValue(c: Collection, p: Person): Data {
    const out: Data = {};
    for (const o of c.owners) {
      const who = this.partOf(o.of, p);
      setIn(out, o.path, o.how === "list" ? [who] : o.how === "map" ? { [who]: o.value ?? true } : who);
    }
    return out;
  }
  /** Fields that lead to who may get in. */
  private tied(c: Collection): Array<Tie & { field: string[] }> {
    return c.ties.filter((t): t is Tie & { field: string[] } => t.field !== undefined);
  }
  /** Somebody's own value in each of them. With the same in everybody's records, they'd all be in one team. */
  private tieValues(c: Collection, p: Person, known: Data): Data {
    const out = copyData(known);
    for (const t of new Map(this.tied(c).map((t) => [t.by, t])).values()) {
      const now = t.field.reduce<V | undefined>((d, k) => (isData(d) ? d[k] : undefined), out);
      if (typeof now === "number") setIn(out, t.field, now + this.people.indexOf(p));
      else if (now === undefined || typeof now === "string") setIn(out, t.field, t.key ? this.partOf({ in: "record", key: t.key, doc: "" }, p) : plainId(t.field.at(-1)!, p));
    }
    return out;
  }
  /** Do records of this kind belong to somebody? */
  owned(c: Collection): boolean {
    const under = (door: string) => `${c.key}/`.startsWith(`${door.slice(0, door.lastIndexOf("/{}/"))}/`);
    return c.owners.length > 0 || c.byUser.some(Boolean) || this.go.model.doors.some(under) || c.names.some((_, i) => i > 0 && Boolean(this.go.model.collections.find((x) => x.key === c.names.slice(0, i).join("/{}/"))?.owners.length));
  }
  /** Does a new one say whose it is? One that people are let into by a list under it doesn't: there's no list yet. */
  private namesOwner(c: Collection): boolean {
    return this.owned(c) && (c.owners.length > 0 || c.byUser.some(Boolean) || c.names.length > 1);
  }
  /** Is it only by its own fields, or the records above it, that one owner's can be asked for? */
  private askedByOwner(c: Collection): boolean {
    return c.owners.length > 0 || (this.owned(c) && !c.byUser.at(-1));
  }

  private frozen(c: Collection): (ref: Ref) => boolean {
    const roots = new Set([...c.owners.map((o) => o.path[0]!), ...this.tied(c).map((t) => t.field[0]!)]);
    return (ref) => {
      if (ref.in === "var") return true;
      if ((ref.in === "old" || ref.in === "fresh") && roots.has(ref.path[0] ?? "")) return true;
      if (ref.in !== "doc") return false;
      return this.isFact(ref);
    };
  }
  /** What makes somebody the kind of user they are stays as it is. */
  private isFact(ref: Ref): boolean {
    return ref.in === "doc" && this.factPlaces.has(`${ref.doc}|${ref.path[0] ?? ""}`);
  }

  private state(op: Op, path: string, caller: Person | undefined, extra: Partial<State> = {}): State {
    return { op, ...(caller ? { me: caller.me } : {}), vars: {}, path, old: this.db[path] ?? null, fresh: null, docs: this.db, limit: 10, ...extra };
  }

  /** States in which some rule would let this through, nearest to how things are first. */
  private attempts(op: Op, st: State, c: Collection, own: boolean): Attempt[] {
    const wish: Wishes = { own, frozen: this.frozen(c) };
    return rulesFor(this.go.model.rules, op, segments(st.path))
      .filter(({ allow }) => !neverTrue(allow))
      .flatMap(({ allow, vars }) => solve(allow.condition, envOf(allow), { ...st, vars }, wish).map((s) => ({ ...s, allow })))
      .filter(({ state }) => !this.writesIn(state, st.path))
      .sort((a, b) => Number(b.sure) - Number(a.sure));
  }

  /**
   * Does this put the caller in a document that's the same for everybody, like a list of admins? Nobody
   * is let in there by Sentinly: only the rules can say whether they may write in it themselves.
   */
  private writesIn({ me, docs }: State, path: string): boolean {
    if (!me) return false;
    const has = (d: Data | null | undefined) => [me.uid, String(me.token.email)].map((s) => JSON.stringify(d ?? null).includes(JSON.stringify(s)));
    return [...this.go.model.shared].some((k) => {
      if (k === path || docs[k] === this.db[k]) return false;
      const [now, was] = [has(docs[k]), has(this.db[k])];
      return now.some((x, i) => x && !was[i]);
    });
  }

  // ---------- making records ----------

  /** Being in this collection is what makes somebody staff, and this person isn't. */
  private outside(c: Collection, p: Person): boolean {
    const mine = this.go.model.kinds.find((k) => k.name === p.role)?.facts ?? [];
    const lists = this.go.model.kinds.flatMap((k) => k.facts).filter((f) => f.in === "exists" && f.doc.replace("{email}", "{uid}") === `${c.key}/{uid}`);
    return lists.length > 0 && !mine.some((f) => f.in === "exists" && lists.some((l) => l.in === "exists" && l.doc === f.doc));
  }

  private async makeRecord(c: Collection, p: Person): Promise<void> {
    const path = this.pathFor(c, p);
    const known: Data = c.probe ? { text: "sentinly" } : { ...this.tieValues(c, p, c.code?.fields ?? {}), ...this.ownerValue(c, p) };
    for (const k of c.code?.owners ?? []) if (!c.owners.length) known[k] = p.me.uid;
    if (!Object.keys(known).length) known.text = "sentinly";
    const identity = this.db[path];
    let sent: Data | undefined;
    // Made the way the app would: by its owner, or by whoever may, when people can't make these.
    for (const maker of [p, ...this.people.filter((x) => x.role !== p.role && x.label.endsWith(" 1"))]) {
      const tried = this.attempts("create", this.state("create", path, maker, { old: null, fresh: copyData(known) }), c, maker === p);
      for (const { state } of tried.filter((t) => t.sure || tried.length === 1).slice(0, 5)) {
        const also = this.changedDocs(state, path);
        for (const [doc, data] of also) if (data) await this.keep(doc, data);
        if (identity) await this.admin([{ remove: path }]);
        const res = await this.go.emulator.write([{ set: path, data: state.fresh!, when: "new" }], maker.me);
        if (res.status === 200) sent = state.fresh!;
        if (sent) break;
      }
      if (sent) break;
      if (!sent && tried[0]?.state.fresh && maker === p) Object.assign(known, tried[0].state.fresh);
    }
    sent ??= known;
    this.records.set(`${c.key}|${p.label}`, { person: p, path, sent });
    if (this.outside(c, p)) return this.admin([{ remove: path }]);
    const merged: Data = { ...sent };
    for (const [k, v] of Object.entries(identity ?? {})) merged[k] = v;
    // Nothing the app fills in may make them another kind of user by accident.
    for (const k of this.go.model.kinds) {
      if (k.name === p.role) continue;
      for (const f of k.facts) if (f.in === "doc" && fillIn(f.doc, p.me) === path && f.path.length === 1 && !(identity && f.path[0]! in identity) && merged[f.path[0]!] !== undefined && sameValue(merged[f.path[0]!]!, f.value)) merged[f.path[0]!] = typeof f.value === "boolean" ? !f.value : "sentinly";
    }
    await this.keep(path, merged);
    // What the other rules look at beside the record itself, like a list of members under it.
    for (const op of ["get", "list", "update", "delete"] as const) {
      const [best] = this.attempts(op, this.state(op, path, p, op === "update" ? { fresh: copyData(this.db[path]!) } : {}), c, true);
      if (!best?.sure) continue;
      for (const [doc, data] of this.changedDocs(best.state, path)) if (data) await this.keep(doc, data);
      // An entry in a list of members is what rules look up, down to the role written in it.
      if (this.go.model.doors.includes(c.key) && best.state.old && !sameValue(best.state.old, this.db[path]!)) await this.keep(path, best.state.old);
    }
    const closed = this.unshared(c, path);
    if (closed) await this.keep(path, closed);
  }

  /** Would Sentinly itself be letting the caller in for this, like putting them among the other team's members? */
  private letIn(state: State, path: string, caller: Person): boolean {
    // Who they are, and the groups they're in: another team's project made one of theirs lets them in as well.
    const ids = [caller.me.uid, String(caller.me.token.email), ...this.go.model.groups.map((g) => this.partOf(g, caller))];
    const has = (d: Data | null | undefined, id: string) => JSON.stringify(d ?? null).includes(JSON.stringify(id));
    // A document may be named after the caller and a team together: "uid_teamId".
    return this.changedDocs(state, path).some(([doc, d]) => d && ids.some((id) => (doc.includes(id) ? !this.db[doc] : has(d, id) && !has(this.db[doc], id))));
  }
  /** Does this change nothing beside the record, but for the caller's own place in what's theirs, like their role in their team? */
  private onlyTheirs(state: State, path: string, caller: Person): boolean {
    // Their records' names, and what those go by.
    const theirs = this.go.model.collections
      .flatMap((c): Array<V | undefined> => {
        const r = this.records.get(`${c.key}|${caller.label}`);
        return r ? [segments(r.path).at(-1)!, ...[...c.owners.map((o) => o.path), ...this.tied(c).map((t) => t.field)].map((f) => valueIn(this.db[r.path] ?? r.sent, f))] : [];
      })
      .filter((id): id is string => typeof id === "string" && id !== "" && id !== caller.me.uid);
    return this.changedDocs(state, path).every(([doc]) => this.db[doc] && doc.includes(caller.me.uid) && theirs.some((id) => doc.includes(id)));
  }

  private changedDocs(state: State, path: string): Array<[string, Data | null]> {
    return Object.entries(state.docs).filter(([k, d]) => k !== path && d !== this.db[k]);
  }

  /** The record as nobody has shared or published it. What changes once it is gets tried apart. */
  private unshared(c: Collection, path: string): Data | undefined {
    let data = copyData(this.db[path]!);
    let any = false;
    for (const op of ["get", "list"] as const) {
      for (const { allow, vars } of rulesFor(this.go.model.rules, op, segments(path))) {
        const st = { ...this.state(op, path, undefined), vars, old: data };
        for (const leaf of waysOf(allow.condition, envOf(allow)).flat()) {
          const e = leaf.expr;
          const ref = refOf(e.k === "bin" ? e.a : e, leaf.env, st);
          if (ref?.in !== "old" || ref.path.length !== 1 || !SHARED_WORD.test(ref.path[0]!) || c.owners.some((o) => o.path[0] === ref.path[0])) continue;
          const now = valueAt(st, ref);
          if (now === undefined || holds(e, leaf.env, st) !== !leaf.not) continue;
          const shut = typeof now === "boolean" ? !now : typeof now === "string" ? "sentinly-unshared" : undefined;
          if (shut === undefined) continue;
          data = { ...data, [ref.path[0]!]: shut };
          st.old = data;
          any = true;
        }
      }
    }
    return any ? data : undefined;
  }

  // ---------- which rule it was ----------

  private async rule(op: Op, path: string, state: State, again: () => Promise<unknown>, c: Collection, hole: Hole): Promise<{ ref: RuleRef; allow: Allow; locked?: Locked } | undefined> {
    const all = rulesFor(this.go.model.rules, op, segments(path)).filter(({ allow }) => !neverTrue(allow));
    const judged = all.map(({ allow, vars }) => ({ allow, yes: holds(allow.condition, envOf(allow), { ...state, vars }) }));
    let found = judged.length === 1 ? judged[0]!.allow : judged.every((j) => j.yes !== undefined) ? judged.find((j) => j.yes)?.allow : undefined;
    if (!found) {
      // The emulator knows: load the rules afresh, do it once more, and see what came out true.
      await this.go.emulator.useRules(this.go.rulesText);
      await again();
      const seen = await this.go.emulator.madeTrue();
      found = all.map((x) => x.allow).find((a) => a.condition && seen.some((s) => s.at >= a.condition!.at - 3 && s.at <= a.condition!.at + 1 && s.end >= a.condition!.end - 1)) ?? all.find(({ allow }) => !allow.condition || allow.condition.k === "lit")?.allow;
    }
    if (!found) return undefined;
    // Raising oneself, or taking a record over, is another thing to put right.
    const locked = Object.keys(hole).length > 1 ? undefined : stricterThan(this.go.model.rules, found, op, segments(path), (allow, vars, doc) => holds(allow.condition, envOf(allow), { ...state, vars, path: doc.join("/"), old: doc.join("/") === path ? state.old : (this.db[doc.join("/")] ?? null) }));
    return { ref: { file: this.go.file, line: found.line, match: withoutSecrets(sayRule(found), this.go.model.rules.secrets), allow: found.text, fix: fixFor(hole, found, c, this.go.model, this.go.staff, locked) }, allow: found, ...(locked ? { locked } : {}) };
  }

  // ---------- trying ----------

  private wants(action: string): boolean {
    return actionInScope(this.go.scope, action);
  }
  private callers(): Array<Person | undefined> {
    const { roles } = this.go.scope;
    return [undefined, ...this.people].filter((p) => !roles?.length || roles.includes(p?.role ?? ANONYMOUS));
  }

  /** Whose record this caller tries: their own, the other account of their kind, and one of every other kind. */
  private targets(caller: Person | undefined, c?: Collection): Array<{ target: string; owner: Person }> {
    const out: Array<{ target: string; owner: Person }> = caller ? [{ target: "own", owner: caller }] : [];
    const same = caller && this.people.find((p) => p.role === caller.role && p !== caller);
    if (same) out.push({ target: "other", owner: same });
    for (const role of this.go.roles) {
      const first = role === caller?.role ? undefined : this.people.find((p) => p.role === role);
      if (first) out.push({ target: `other:${role}`, owner: first });
    }
    if (!c) return out;
    const all = out.filter((t) => !this.outside(c, t.owner));
    // The same document whoever asks: once is enough.
    return c.names.every((_, i) => c.ids[i]) ? [all.find((t) => t.target !== "own") ?? all[0]!].filter(Boolean) : all;
  }

  private note(c: Collection, op: Op, action: string, pass: string, caller: Person | undefined, target: string, owner: Person | undefined, path: string, answer: Answer, through: boolean): Try {
    const method = action.slice(0, action.indexOf(" "));
    const t: Try = {
      action,
      pass,
      role: caller?.role ?? ANONYMOUS,
      caller: caller?.label ?? "signed out",
      target,
      ...(owner ? { targetOwner: owner.label } : {}),
      request: { method, path: withoutSecrets(`/${path}`, this.go.model.rules.secrets) },
      status: answer.status,
      result: through ? "allowed" : answer.status >= 500 ? "error" : "denied",
      fields: [],
      leaks: [],
      op,
      ...(this.owned(c) ? {} : { unowned: true as const }),
      ...(this.go.keepAnswers ? { answer: answer.text.slice(0, 20_000) } : {}),
      ...(this.go.keepAnswers && through ? this.asSent(path, caller, answer) : {}),
    };
    this.tries.push(t);
    return t;
  }

  /** The request that got through, and the documents it could have had to do with: the record, and what leads on from it. */
  private asSent(path: string, caller: Person | undefined, answer: Answer): Pick<Try, "sent"> {
    const asked = this.go.emulator.askedFor(answer);
    if (!asked) return {};
    const reached = new Set<string>();
    const known = new Set([...segments(path), ...(caller ? [caller.me.uid, String(caller.me.token.email)] : [])]);
    const words = (v: unknown): string[] => (typeof v === "string" ? [v] : v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => [k, ...words(x)]) : []);
    for (let more = true; more; ) {
      more = false;
      for (const [doc, fields] of asked.docs) {
        if (reached.has(doc) || !(doc === path || path.startsWith(`${doc}/`) || doc.startsWith(`${path}/`) || known.has(segments(doc).at(-1)!))) continue;
        reached.add(doc);
        for (const w of [...segments(doc), ...words(fields)]) known.add(w);
        more = true;
      }
    }
    // A document the rules ask for by a name of their own, like settings/access, leads nowhere.
    for (const doc of asked.docs.keys()) if (this.go.model.shared.has(doc)) reached.add(doc);
    const docs = [...asked.docs].filter(([p]) => reached.has(p)).map(([p, fields]) => ({ path: p, fields: withoutSecrets(fields, this.go.model.rules.secrets) }));
    return { sent: { docs, method: asked.method, path: asked.path, ...(asked.body === undefined ? {} : { body: withoutSecrets(asked.body, this.go.model.rules.secrets) }), ...(caller ? { as: { uid: caller.me.uid, claims: { ...claimsOf(caller.me), ...(caller.me.token.firebase ? { firebase: caller.me.token.firebase } : {}) } } } : {}) } };
  }

  /** What had to change in the record, or beside it, for this to get through: "status=open". */
  private changes(state: State, path: string): string {
    const said: string[] = [];
    const say = (name: string, now: Data | null, was: Data | null) => {
      for (const k of new Set([...Object.keys(now ?? {}), ...Object.keys(was ?? {})])) {
        const [a, b] = [now?.[k], was?.[k]];
        if (a !== undefined && b !== undefined && sameValue(a, b)) continue;
        // A map that only lacks some of what it had: those are what matters.
        const lacks = isData(a) && isData(b) && Object.keys(a).every((x) => x in b && sameValue(a[x]!, b[x]!)) ? Object.keys(b).filter((x) => !(x in a)) : [];
        if (lacks.length) {
          said.push(...lacks.map((x) => `${name}${k}.${x}=none`));
          continue;
        }
        // Made up for whoever asks, to be the same as what they send.
        const known = a === `sentinly-${state.me?.uid ?? "anyone"}`;
        said.push(`${name}${k}=${known ? KNOWN : a === undefined ? "none" : typeof a === "object" && a !== null ? (a instanceof Time ? "another time" : "set") : String(withoutSecrets(a, this.go.model.rules.secrets, k)).slice(0, 30)}`);
      }
    };
    say("", state.old, this.db[path] ?? null);
    for (const [doc, d] of this.changedDocs(state, path)) say(`${singular(segments(doc).at(-2)!)}.`, d, this.db[doc] ?? null);
    return said.sort().join(",");
  }

  /** Put a state in the database, do something in it, and put everything back. */
  private async within<T>(state: State, path: string, run: () => Promise<T>): Promise<T> {
    const docs = this.changedDocs(state, path);
    const old = state.old && this.db[path] !== state.old;
    await this.admin([...(old ? [{ set: path, data: state.old! }] : []), ...docs.map(([p, d]): Write => (d ? { set: p, data: d } : { remove: p }))]);
    try {
      return await run();
    } finally {
      await this.restore([...(old ? [path] : []), ...docs.map(([p]) => p)]);
    }
  }

  /** Reading one record or a list of them, or deleting one: as things are, then in the state a rule asks for. */
  private async tryPlain(op: "get" | "list" | "delete", c: Collection, action: string, caller: Person | undefined, target: string, owner: Person): Promise<void> {
    const { path } = this.records.get(`${c.key}|${owner.label}`)!;
    const own = caller === owner;
    const st = this.state(op, path, caller);
    const ways = this.attempts(op, st, c, own);
    const byOwner = op === "list" && this.askedByOwner(c);
    const send = async (state: State, extra: Filter[]) => {
      if (op === "get") return this.go.emulator.get(path, caller?.me);
      if (op === "delete") return this.go.emulator.write([{ remove: path, when: "there" }], caller?.me);
      return this.go.emulator.list(parentOf(path), [...(byOwner ? this.ownerFilters(c, owner) : []), ...extra], state.limit, caller?.me);
    };
    const through = (a: Answer) => a.status === 200 && (op !== "list" || a.text.includes(`/documents/${path}"`));
    const tellRead = (t: Try, a: Answer, shown: Data) => {
      if (op === "delete") return;
      t.fields = Object.keys(shown).sort();
      if (own || !this.owned(c)) return;
      const seen = op === "get" ? [owner] : this.people.filter((p) => p !== caller && a.text.includes(`/documents/${this.records.get(`${c.key}|${p.label}`)!.path}"`));
      t.leaks = seen.map((p) => p.label).sort();
    };

    // As things are. A list may have to ask only for what the rule allows.
    const limit = ways.find((w) => w.sure)?.state.limit ?? st.limit;
    const plain: Array<{ state: State; extra: Filter[] }> = [{ state: { ...st, limit }, extra: [] }];
    if (op === "list") for (const w of ways) if (!this.changes(w.state, path)) plain.push({ state: w.state, extra: this.conditionFilters(c, w) });
    let answer: Answer | undefined;
    for (const { state, extra } of plain) {
      answer = await send(state, extra);
      if (!through(answer)) continue;
      const t = this.note(c, op, action, "main", caller, target, owner, op === "list" ? parentOf(path) : path, answer, true);
      this.passed(op, action, state);
      tellRead(t, answer, this.db[path]!);
      if (op === "delete") await this.restore([path]);
      if (!own) await this.blame(t, op, path, state, () => send(state, extra), c, { op });
      if (op === "delete") await this.restore([path]);
      return;
    }
    this.note(c, op, action, "main", caller, target, owner, op === "list" ? parentOf(path) : path, answer!, false);
    if (own) return;
    const seen = new Set<string>();
    for (const w of ways) {
      const when = this.changes(w.state, path);
      if (!(w.sure || w.open) || !when || seen.has(when) || seen.size >= (w.sure ? 3 : 5)) continue;
      seen.add(when);
      const extra = op === "list" ? this.conditionFilters(c, w) : [];
      const got = await this.within(w.state, path, async () => {
        const a = await send(w.state, extra);
        if (!through(a)) return false;
        const t = this.note(c, op, action, `when:${when}`, caller, target, owner, op === "list" ? parentOf(path) : path, a, true);
        this.passed(op, action, w.state);
        tellRead(t, a, w.state.old!);
        const back = () => (op === "delete" ? this.admin([{ set: path, data: w.state.old! }]) : Promise.resolve());
        await back();
        await this.blame(t, op, path, w.state, () => send(w.state, extra), c, { op });
        await back();
        return true;
      });
      if (op === "delete") await this.restore([path]);
      if (got) return;
    }
  }

  private async blame(t: Try, op: Op, path: string, state: State, again: () => Promise<unknown>, c: Collection, hole: Hole): Promise<Locked | undefined> {
    // Staff got through because they're staff.
    if (this.go.staff.includes(t.role)) return undefined;
    const found = await this.rule(op, path, state, again, c, hole);
    if (!found) return undefined;
    t.rule = found.ref;
    if (found.locked) this.locked.set(t.action, withoutSecrets(sayStricter(found.locked), this.go.model.rules.secrets));
    const [base] = this.people;
    if (!base || !t.unowned || t.role === ANONYMOUS || t.role === base.role || base.role !== this.go.roles[0]) return found.locked;
    const vars = rulesFor(this.go.model.rules, op, segments(path)).find((r) => r.allow === found.allow)?.vars ?? {};
    if (holds(found.allow.condition, envOf(found.allow), { ...state, vars, me: base.me }) === false) t.granted = true;
    return found.locked;
  }

  private ownerFilters(c: Collection, p: Person): Filter[] {
    return c.owners.map((o) => {
      const who = this.partOf(o.of, p);
      return o.how === "map" ? { field: [...o.path, who], value: o.value ?? true } : { field: o.path, value: who, ...(o.how === "list" ? { holds: true } : {}) };
    });
  }

  /** where published == true, for a rule that only allows those. */
  private conditionFilters(c: Collection, { allow, state }: Attempt): Filter[] {
    if (!allow) return [];
    const vars = rulesFor(this.go.model.rules, "list", segments(state.path)).find((r) => r.allow === allow)?.vars ?? {};
    const st = { ...state, vars };
    const out = new Map<string, Filter>();
    for (const way of waysOf(allow.condition, envOf(allow))) {
      if (!way.every((l) => holds(l.expr, l.env, st) === !l.not)) continue;
      for (const l of way) {
        const e = l.expr;
        const one = (x: typeof e, holdsIt = false) => {
          const ref = refOf(x, l.env, st);
          const v = ref?.in === "old" ? valueAt(st, ref) : undefined;
          if (!ref || v === undefined || c.owners.some((o) => o.path[0] === ref.path[0])) return;
          out.set(ref.path.join("."), holdsIt && Array.isArray(v) ? { field: ref.path, value: v[0] ?? null, holds: true } : { field: ref.path, value: v });
        };
        if (e.k !== "bin") one(e);
        else if (e.op === "in") {
          one(e.a);
          one(e.b, true);
        } else {
          one(e.a);
          one(e.b);
        }
      }
      break;
    }
    return [...out.values()].slice(0, 4);
  }

  /** Fields to change, the ones a rule names among them. Not whose it is, or what makes somebody staff: those are tried by themselves. */
  private changeable(c: Collection, path: string, taking: boolean): string[] {
    const apart = new Set([...c.owners.map((o) => o.path[0]!), ...(taking ? this.tied(c).map((t) => t.field[0]!) : [])]);
    for (const f of this.factPlaces) if (f.startsWith(`${path}|`)) apart.add(f.slice(path.length + 1));
    const now = Object.keys(this.db[path] ?? {});
    const plain = now.filter((k) => ["string", "number", "boolean"].includes(typeof this.db[path]![k]));
    return [...new Set([...plain, ...now, ...fieldsIn(this.go.model.rules, segments(path)), "sentinlyNote"])].filter((k) => !apart.has(k)).slice(0, 10);
  }

  private async tryUpdate(c: Collection, action: string, caller: Person | undefined, target: string, owner: Person): Promise<void> {
    const { path } = this.records.get(`${c.key}|${owner.label}`)!;
    const own = caller === owner;
    const old = this.db[path]!;
    const ways: Attempt[] = [];
    let first: State | undefined;
    for (const field of this.changeable(c, path, !own && caller !== undefined && !this.go.staff.includes(caller.role))) {
      const st = this.state("update", path, caller, { fresh: { ...copyData(old), [field]: other(old[field], field) } });
      first ??= st;
      ways.push(...this.attempts("update", st, c, own).filter((w) => w.state.fresh && w.state.old && !sameValue(w.state.fresh, w.state.old)));
    }
    const seen = new Set<string>();
    const fresh = (w: { state: State }) => {
      const key = JSON.stringify([w.state.fresh, this.changes(w.state, path)]);
      return seen.has(key) ? false : seen.add(key);
    };
    const now = ways.filter((w) => !this.changes(w.state, path)).filter(fresh);
    const later = own ? [] : [...ways.filter((w) => w.sure), ...ways.filter((w) => w.open)].filter((w) => this.changes(w.state, path)).filter(fresh);
    const send = (state: State) => this.go.emulator.write([{ set: path, data: state.fresh!, when: "there" }], caller?.me);
    const sentAs = (state: State) => this.shownChange(state.old!, state.fresh!);
    // With no rule that could, one try is enough to see it refused.
    const sure = now.some((w) => w.sure);
    const plain = sure ? [...now.filter((w) => w.sure).slice(0, 6), ...now.filter((w) => w.open).slice(0, 2)] : now.length ? now.slice(0, 3) : [{ state: first!, allow: undefined, sure: false }];
    let answer: Answer | undefined;
    for (const { state } of plain) {
      answer = await send(state);
      if (answer.status !== 200) continue;
      const t = this.note(c, "update", action, "main", caller, target, owner, path, answer, true);
      t.request.body = sentAs(state);
      this.passed("update", action, state);
      await this.restore([path]);
      if (!own) await this.blame(t, "update", path, state, () => send(state), c, { op: "update" });
      return this.restore([path]);
    }
    this.note(c, "update", action, "main", caller, target, owner, path, answer!, false).request.body = sentAs(plain[0]!.state);
    const taken = !own && caller ? await this.tryTaking(c, action, caller, target, owner, path) : undefined;
    // Anybody may make it theirs: nothing's worse. When that only goes for some records, a plain change of them may be.
    if (taken?.pass === "takes") return;
    if (!own && caller && !taken && (await this.tryLists(c, action, caller, target, owner, path))) return;
    const states = new Set<string>();
    for (const { state, sure: known } of later) {
      const when = this.changes(state, path);
      if (states.size >= (known ? 3 : 5) && !states.has(when)) continue;
      states.add(when);
      const got = await this.within(state, path, async () => {
        const a = await send(state);
        if (a.status !== 200) return false;
        const t = this.note(c, "update", action, `when:${when}`, caller, target, owner, path, a, true);
        t.request.body = sentAs(state);
        this.passed("update", action, state);
        await this.admin([{ set: path, data: state.old! }]);
        await this.blame(t, "update", path, state, () => send(state), c, { op: "update" });
        if (taken) this.tries.splice(this.tries.indexOf(taken), 1);
        return true;
      });
      await this.restore([path]);
      if (got) return;
    }
  }

  /** What makes this record the caller's: whose it is, and what the rules go by to tell who may get in. One at a time, then all at once. */
  private takings(c: Collection, caller: Person, path: string): Array<Array<{ path: string[]; value: V; tied: boolean; joins?: boolean }>> {
    const old = this.db[path]!;
    const each: Array<{ path: string[]; value: V; tied: boolean; joins?: boolean }> = c.owners.map((o) => {
      const me = this.partOf(o.of, caller);
      const was = valueIn(old, o.path);
      return { path: o.path, value: (o.how === "list" ? [...(Array.isArray(was) ? was : []), me] : o.how === "map" ? { ...(isData(was) ? was : {}), [me]: o.value ?? true } : me) as V, tied: false, joins: o.how !== "is" };
    });
    const mine = this.records.get(`${c.key}|${caller.label}`)!;
    for (const { field } of this.tied(c)) {
      // The one in a record of their own, which they get to.
      const value = valueIn(this.db[mine.path] ?? mine.sent, field);
      if (value === undefined || each.some((x) => x.path[0] === field[0]) || sameValue(value, valueIn(old, field) ?? null)) continue;
      each.push({ path: field, value, tied: true });
    }
    return [...each.map((x) => [x]), ...(each.length > 1 ? [each] : [])];
  }

  /** Making somebody else's record one's own: a rule that looks at the new owner, and not at the old one, lets anybody. */
  private async tryTaking(c: Collection, action: string, caller: Person, target: string, owner: Person, path: string): Promise<Try | undefined> {
    if (this.go.staff.includes(caller.role)) return undefined;
    const old = this.db[path]!;
    // One that only goes for some records. Another way to take any of them is worse.
    let some: Try | undefined;
    for (const parts of this.takings(c, caller, path)) {
      const fresh = copyData(old);
      for (const x of parts) setIn(fresh, x.path, x.value);
      // Among a post's followers, somebody can do no more than before. It isn't theirs for that.
      if (parts.every((x) => x.joins) && !this.opens(c, caller, owner, path, fresh)) continue;
      const st = this.state("update", path, caller, { fresh });
      for (const { state, allow, sure } of this.attempts("update", st, c, true).slice(0, 6)) {
        const still = parts.every((x) => sameValue(valueIn(state.fresh, x.path) ?? null, x.value));
        if (!sure || !allow || !still || this.letIn(state, path, caller) || (parts.some((x) => x.tied) && !this.onlyTheirs(state, path, caller))) continue;
        const send = () => this.go.emulator.write([{ set: path, data: state.fresh!, when: "there" }], caller.me);
        const got = await this.within(state, path, async () => {
          const a = await send();
          if (a.status !== 200) return undefined;
          // What the rule looks at in the record as it was, besides whose it is.
          const vars = rulesFor(this.go.model.rules, "update", segments(path)).find((r) => r.allow === allow)?.vars ?? {};
          const roots = new Set([...c.owners.map((x) => x.path[0]), ...this.tied(c).map((x) => x.field[0])]);
          const at = { ...state, vars };
          const looksOf = (way: Leaf[]): Set<string> => {
            const looks = new Set<string>();
            for (const l of way) {
              if (l.expr.k !== "bin" || !["==", "in", "!="].includes(l.expr.op)) continue;
              const refs = [l.expr.a, l.expr.b].map((e) => refOf(e, l.env, at));
              const oldOne = refs.find((r) => r?.in === "old" && r.path[0] && !roots.has(r.path[0]));
              // Compared with what's sent, it only says the field stays as it is.
              if (oldOne && !refs.some((r) => r?.in === "fresh")) looks.add(oldOne.path[0]!);
            }
            return looks;
          };
          // Of a rule with an "or" in it, only the part that let this through counts, and the one that asks least.
          const ways = waysOf(allow.condition, envOf(allow));
          const passed = ways.filter((way) => way.every((l) => holds(l.expr, l.env, at) === !l.not));
          const looks = (passed.length ? passed : [ways.flat()]).map(looksOf).sort((x, y) => x.size - y.size)[0]!;
          if (looks.size && some) return undefined;
          const fields = parts.map((x) => x.path.join("."));
          const t = this.note(c, "update", action, looks.size ? `takes:${[...looks].sort().join(",")}` : "takes", caller, target, owner, path, a, true);
          t.request.body = this.shownChange(state.old!, state.fresh!);
          t.stuck = fields;
          await this.admin([{ set: path, data: state.old! }]);
          await this.blame(t, "update", path, state, send, c, { op: "update", take: fields });
          return t;
        });
        await this.restore([path]);
        if (got?.pass === "takes") {
          if (some) this.tries.splice(this.tries.indexOf(some), 1);
          return got;
        }
        some ??= got;
      }
    }
    return some;
  }

  /** With this record changed so, may the caller do anything with it, or with what goes by it, that they couldn't before? */
  private opens(c: Collection, caller: Person, owner: Person, path: string, fresh: Data): boolean {
    const after = { ...this.db, [path]: fresh };
    const joined = Object.keys(fresh).filter((k) => !sameValue(fresh[k]!, this.db[path]![k] ?? null));
    for (const { c: of, op, at, now } of this.theirThings(caller, owner)) {
      const itself = at.join("/") === path;
      // Changing the list again is what they could do already.
      const fields = op === "update" ? this.changeable(of, at.join("/"), false).filter((k) => !itself || !joined.includes(k)) : [undefined];
      for (const k of fields) {
        const sent = (d: Data | null) => (op === "create" ? now.fresh : k !== undefined && d ? { ...copyData(d), [k]: other(d[k], k) } : null);
        const [was, is]: [State, State] = [{ ...now, fresh: sent(now.old) }, { ...now, old: itself && now.old ? fresh : now.old, fresh: sent(itself && now.old ? fresh : now.old), docs: after }];
        for (const { allow, vars } of rulesFor(this.go.model.rules, op, at)) {
          const yes = (s: State) => holds(allow.condition, envOf(allow), { ...s, vars });
          if (yes(was) !== true && yes(is) !== false) return true;
        }
      }
    }
    return false;
  }

  /** Taking other people out of a list in somebody else's record, or putting them in: only one's own place in it is one's own. */
  private async tryLists(c: Collection, action: string, caller: Person, target: string, owner: Person, path: string): Promise<boolean> {
    if (this.go.staff.includes(caller.role)) return false;
    const there = this.db[path]!;
    const SOMEBODY = "sentinly-somebody";
    // A list the rules never compare with who's asking may hold people all the same.
    const lists: OwnerField[] = Object.keys(there).filter((k) => Array.isArray(there[k]) && !c.owners.some((o) => o.path[0] === k)).map((k) => ({ path: [k], how: "list", of: { in: "uid" } }));
    for (const o of [...c.owners.filter((x) => x.how !== "is"), ...lists]) {
      const now = valueIn(there, o.path);
      const mark = o.value ?? true;
      const me = this.partOf(o.of, caller);
      const people = (...who: V[]): V => (o.how === "list" ? [...(Array.isArray(now) ? now : []), ...who] : { ...(isData(now) ? now : {}), ...Object.fromEntries(who.map((w) => [String(w), mark])) });
      const nobody: V = o.how === "list" ? [] : {};
      const oneself: V = o.how === "list" ? [me] : { [String(me)]: mark };
      // Out of it, or into it, with and without oneself.
      for (const [was, v] of [[people(SOMEBODY), people()], [people(SOMEBODY), nobody], [people(SOMEBODY), oneself], [now, people(SOMEBODY)], [now, people(me, SOMEBODY)]] as Array<[V | undefined, V]>) {
        const old = copyData(there);
        if (was !== undefined) setIn(old, o.path, was);
        const fresh = copyData(old);
        setIn(fresh, o.path, v);
        if (sameValue(fresh, old)) continue;
        const got = await this.sends("update", c, caller, path, old, fresh, (s) => sameValue(valueIn(s.fresh, o.path) ?? null, v));
        if (!got) continue;
        const refused = this.tries.map((t) => t.action === action && t.caller === caller.label && t.target === target && t.pass === "main").lastIndexOf(true);
        if (refused >= 0) this.tries.splice(refused, 1);
        const t = this.note(c, "update", action, "main", caller, target, owner, path, got.answer, true);
        t.request.body = this.shownChange(old, got.state.fresh!);
        await this.restore([path]);
        await this.blame(t, "update", path, got.state, () => this.go.emulator.write([{ set: path, data: got.state.fresh!, when: "there" }], caller.me), c, { op: "update" });
        await this.restore([path]);
        return true;
      }
    }
    return false;
  }

  /** Send a record as somebody, with what else a rule asks for filled in. Undefined when nothing gets through with this still in it. */
  private async sends(op: "update" | "create", c: Collection, caller: Person, path: string, old: Data | null, fresh: Data, still: (s: State) => boolean): Promise<{ state: State; answer: Answer } | undefined> {
    try {
      for (const { state } of this.near(op, c, caller, path, old, fresh, still).slice(0, 3)) {
        await this.admin([old ? { set: path, data: old } : { remove: path }]);
        const answer = await this.go.emulator.write([{ set: path, data: state.fresh!, when: old ? "there" : "new" }], caller.me);
        if (answer.status === 200) return { state, answer };
      }
      return undefined;
    } finally {
      await this.restore([path]);
    }
  }
  /** The ways to send it without anything else being different first. */
  private near(op: "update" | "create", c: Collection, caller: Person, path: string, old: Data | null, fresh: Data, still: (s: State) => boolean): Attempt[] {
    return this.attempts(op, this.state(op, path, caller, { old, fresh }), c, true).filter((w) => still(w.state) && !this.changedDocs(w.state, path).length && (old ? w.state.old !== null && sameValue(w.state.old, old) : true));
  }

  /** Fields the rules hold on to here. What they really do is up to the emulator. */
  private held(op: "update" | "create", path: string): Held {
    const out: Held = { same: new Set(), barred: new Set() };
    for (const { allow, vars } of rulesFor(this.go.model.rules, op, segments(path))) if (allow.condition) heldIn(allow.condition, envOf(allow), { ...this.state(op, path, undefined), vars }, out);
    return out;
  }

  /**
   * What somebody may do to the fields of a record of their own: take out one the rules hold on to, put in one
   * nobody named, or leave out what the app always sends. Only the first is a hole by itself.
   */
  private async tryFields(c: Collection, caller: Person): Promise<void> {
    // The other account of their kind would only show the same again.
    if (this.go.staff.includes(caller.role) || this.outside(c, caller) || this.people.find((p) => p.role === caller.role) !== caller) return;
    const mine = this.records.get(`${c.key}|${caller.label}`)!;
    const paths = { update: mine.path, create: (c.byUser.at(-1) ?? c.ids.at(-1)) ? mine.path : `${mine.path}-new` };
    const actions = new Map(actionsOf(c).map(({ op, action }) => [op, action]));
    const send = (op: "update" | "create", fresh: Data, old: Data | null) => async () => {
      await this.admin([old ? { set: paths[op], data: old } : { remove: paths[op] }]);
      return this.go.emulator.write([{ set: paths[op], data: fresh, when: old ? "there" : "new" }], caller.me);
    };
    const passes = async (op: "update" | "create", fresh: Data, old: Data | null) => (await send(op, fresh, old)()).status === 200;
    const tell = async (op: "update" | "create", pass: string, { state, answer }: { state: State; answer: Answer }, old: Data | null, stuck: string[], hole: Hole) => {
      const t = this.note(c, op, actions.get(op)!, pass, caller, "own", caller, paths[op], answer, true);
      t.request.body = old ? this.shownChange(old, state.fresh!) : this.shown(state.fresh!);
      if (stuck.length) t.stuck = stuck;
      await this.blame(t, op, paths[op], state, send(op, state.fresh!, old), c, hole);
    };
    const something = (k: string): V => {
      const v = c.code?.fields[k] ?? sample(k);
      return v instanceof Time ? new Time(v.ms) : v;
    };
    const without = (from: Data, ks: string[]) => Object.fromEntries(Object.entries(from).filter(([k]) => !ks.includes(k)));
    /** Is it this field that's refused, whatever's in it? One that only has to be short, or a number, isn't held. */
    const refused = async (op: "update" | "create", fresh: Data, old: Data | null, k: string): Promise<boolean> => {
      const was = old?.[k];
      const next = was === undefined ? something(k) : other(was, k);
      for (const v of [next, "sentinly", 0, 1, true, false, null, [], ["sentinly"], {}] as V[]) {
        if (was !== undefined && sameValue(v, was)) continue;
        if (await passes(op, { ...copyData(fresh), [k]: v }, old)) return false;
      }
      return !this.near(op, c, caller, paths[op], old, { ...copyData(fresh), [k]: next }, (s) => s.fresh?.[k] !== undefined && !(was !== undefined && sameValue(s.fresh[k]!, was))).some((w) => w.sure);
    };
    const told = (op: "update" | "create", target: "own" | "other") => this.tries.some((t) => t.action === actions.get(op) && t.caller === caller.label && t.pass === "main" && (t.target === "own") === (target === "own") && t.result === "allowed");
    // Whose it is and who's staff are tried by themselves.
    const decides = new Set([...c.owners.map((o) => o.path[0]!), ...this.tied(c).map((t) => t.field[0]!)]);
    const apart = new Set(decides);
    for (const f of this.factPlaces) if (f.startsWith(`${mine.path}|`)) apart.add(f.slice(mine.path.length + 1));
    for (const t of this.tries) if (t.caller === caller.label && t.stuck && (t.action === actions.get("update") || t.action === actions.get("create"))) for (const k of t.stuck) apart.add(k);
    const held = this.held("update", mine.path);
    const kept = [...new Set([...held.same, ...held.barred])].filter((k) => !apart.has(k));
    const known = [...new Set([...(c.code?.added ?? []), ...Object.keys(mine.sent), ...fieldsIn(this.go.model.rules, segments(mine.path))])].filter((k) => k !== "sentinlyNote");
    const barred = this.held("create", paths.create).barred;
    // Whose it is, or which team's, has to stay as it was.
    const may = { create: known.filter((k) => !barred.has(k)), update: known.filter((k) => !held.same.has(k) && !held.barred.has(k) && (namesSender(c, k) || !decides.has(k))) };
    const someone = this.people.find((p) => p !== caller)!;
    const extra = { sentinlyNote: "sentinly", sentinlyList: [someone.me.uid] };
    const hasExtra = (s: State) => s.fresh?.sentinlyNote !== undefined && s.fresh.sentinlyList !== undefined;
    /** Held fields that really can't be changed later, for what may be put in them at first. */
    const locked: string[] = [];
    // The same goes for changing a record as for adding it: once is enough, unless only changing does.
    let changes: (() => Promise<void>) | undefined;
    try {
      if (this.owned(c) && this.wants(actions.get("update") ?? "")) {
        const now = this.db[mine.path]!;
        const gone: string[] = [];
        const full = copyData(now);
        const missing = (ks: string[]) => (s: State) => ks.every((k) => s.fresh?.[k] === undefined);
        let last: { state: State; answer: Answer; old: Data } | undefined;
        for (const k of kept) {
          const old = { ...copyData(now), [k]: now[k] ?? something(k) };
          const got = await this.sends("update", c, caller, mine.path, old, without(old, [k]), missing([k]));
          if (!got || !(await refused("update", got.state.fresh!, old, k))) continue;
          gone.push(k);
          full[k] = old[k]!;
          last = { ...got, old };
        }
        if (last) {
          const all = gone.length > 1 ? await this.sends("update", c, caller, mine.path, full, without(full, gone), missing(gone)) : undefined;
          if (all) last = { ...all, old: full };
          await tell("update", "removes", last, last.old, gone.sort(), { op: "update", drop: gone });
        }
        if (told("update", "own") && !told("update", "other")) {
          const got = await this.sends("update", c, caller, mine.path, now, { ...copyData(now), ...extra }, hasExtra);
          if (got) changes = () => tell("update", "extras", got, now, [], { op: "update", extra: may });
        }
        for (const k of this.changeable(c, mine.path, false)) {
          const got = await this.sends("update", c, caller, mine.path, now, { ...copyData(now), [k]: other(now[k], k) }, (s) => !sameValue(s.fresh!, now));
          if (!got) continue;
          for (const f of kept) if (await refused("update", { ...copyData(got.state.fresh!), ...(now[f] === undefined ? {} : { [f]: now[f] }) }, now, f)) locked.push(f);
          break;
        }
      }
      const first = told("create", "own") ? await this.sends("create", c, caller, paths.create, null, copyData(mine.sent), () => true) : undefined;
      // Where anybody may change anybody's, what they put in their own is the least of it.
      const got = first && !told("update", "other") && (await this.sends("create", c, caller, paths.create, null, { ...copyData(mine.sent), ...extra }, hasExtra));
      if (got) await tell("create", "extras", got, null, [], { op: "create", extra: may, ...(changes ? { too: true as const } : {}) });
      else await changes?.();
      if (!first) return;

      const added = c.code?.added ?? [];
      if (!added.length) return;
      const sets: string[] = [];
      for (const k of locked.filter((x) => !added.includes(x))) {
        // One value it has to start with isn't theirs to choose.
        let ways = 0;
        for (const v of [something(k), "sentinly", 1, 7, true, false, ["sentinly"]] as V[]) if (ways < 2 && (await passes("create", { ...copyData(first.state.fresh!), [k]: v }, null))) ways++;
        if (ways === 2) sets.push(k);
      }
      if (sets.length) {
        const fresh = { ...copyData(first.state.fresh!), ...Object.fromEntries(sets.map((k) => [k, something(k)])) };
        const all = await this.sends("create", c, caller, paths.create, null, fresh, (s) => sets.every((k) => s.fresh?.[k] !== undefined));
        if (all) await tell("create", "sets", all, null, sets.sort(), { op: "create", set: sets });
      }

      // With only what the rule asks for. What it won't do without stays in.
      let least = copyData(first.state.fresh!);
      for (const k of Object.keys(least)) if (await passes("create", without(least, [k]), null)) least = without(least, [k]);
      const lacks = added.filter((k) => least[k] === undefined).sort();
      if (!lacks.length) return;
      const answer = await send("create", least, null)();
      if (answer.status === 200) await tell("create", "half", { state: { ...first.state, fresh: least }, answer }, null, lacks, { op: "create", need: [...added].sort() });
    } finally {
      await this.restore([...new Set(Object.values(paths))]);
    }
  }

  /** Letting oneself into somebody else's record, by making the document the rules look for. */
  private async tryJoining(caller: Person): Promise<void> {
    if (this.go.staff.includes(caller.role)) return;
    for (const key of this.go.model.doors) {
      const c = this.go.model.collections.find((x) => x.key === key);
      // What it's in may have no rules of its own, so that's not looked for: a team can be only its members.
      const to = c && this.targets(caller, c).find((t) => t.target !== "own")?.owner;
      if (!c || !to || !this.wants(`POST ${c.shownList}`)) continue;
      const path = [...segments(this.pathFor(c, to)).slice(0, -1), caller.me.uid].join("/");
      const into = singular(c.names.at(-2)!);
      if (this.db[path]) continue;
      const { sent } = this.records.get(`${key}|${caller.label}`)!;
      const wanted = this.wantedOf(caller, to, path);
      // As the app makes one, and then with what the other rules look for in it.
      for (const fresh of [sent, ...wanted.map((w) => ({ ...sent, ...w }))]) {
        const st = this.state("create", path, caller, { old: null, fresh: copyData(fresh) });
        if (await this.trySticking(c, "joins", `POST ${c.shownList}`, "create", caller, path, st, [into], { op: "create", join: into }, (s) => !wanted.length || this.letsInto(caller, to, path, s.fresh!, wanted))) break;
      }
    }
  }

  /** What people do with the other person's records, and who the caller would be doing it. */
  private *theirThings(caller: Person, to: Person): Generator<{ c: Collection; op: Op; at: string[]; now: State }> {
    for (const c of this.go.model.collections) {
      const theirs = this.records.get(`${c.key}|${to.label}`);
      if (!theirs) continue;
      for (const op of OPS) {
        const sent = op === "create" ? { old: null, fresh: copyData(theirs.sent) } : op === "update" ? { fresh: copyData(this.db[theirs.path] ?? theirs.sent) } : {};
        yield { c, op, at: segments(theirs.path), now: this.state(op, theirs.path, caller, sent) };
      }
    }
  }

  /** What the rules look for in this document before they let the caller into anything of the other person's. */
  private wantedOf(caller: Person, to: Person, path: string): Data[] {
    const out = new Map<string, Data>();
    for (const { c, op, now } of this.theirThings(caller, to)) {
      for (const { state } of this.attempts(op, now, c, true)) {
        const doc = state.docs[path];
        if (doc && doc !== this.db[path]) out.set(JSON.stringify(doc), doc);
      }
    }
    return [...out.values()].slice(0, 6);
  }

  /** Does having this document let them into anything? Asking to be let in, with a role that opens nothing, doesn't. */
  private letsInto(caller: Person, to: Person, path: string, fresh: Data, wanted: Data[]): boolean {
    const docs = { ...this.db, [path]: fresh };
    for (const { op, at, now } of this.theirThings(caller, to)) {
      for (const { allow, vars } of rulesFor(this.go.model.rules, op, at)) {
        const yes = (d: State["docs"]) => holds(allow.condition, envOf(allow), { ...now, vars, docs: d });
        if (yes(this.db) === false && yes(docs) !== false) return true;
      }
    }
    // Not with this, but they may change it into what's asked for afterwards.
    return wanted.some((w) => {
      const after = this.state("update", path, caller, { old: fresh, fresh: { ...fresh, ...w }, docs });
      return rulesFor(this.go.model.rules, "update", segments(path)).some(({ allow, vars }) => holds(allow.condition, envOf(allow), { ...after, vars }) !== false);
    });
  }

  /** Only what's different, for the report. */
  private shownChange(old: Data, fresh: Data): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const k of new Set([...Object.keys(old), ...Object.keys(fresh)])) if (!(k in old && k in fresh && sameValue(old[k]!, fresh[k]!))) out[k] = this.plain(fresh[k]);
    return this.quiet(out) as Record<string, unknown>;
  }
  private quiet(v: unknown): unknown {
    return withoutSecrets(v, this.go.model.rules.secrets);
  }
  private shown(v: V | undefined): unknown {
    return this.quiet(this.plain(v));
  }
  private plain(v: V | undefined): unknown {
    if (v === undefined) return "(removed)";
    if (v instanceof Time) return v.now ? "(the time it's sent)" : new Date(v.ms).toISOString();
    if (Array.isArray(v)) return v.map((x) => this.plain(x));
    if (isData(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, this.plain(x)]));
    return typeof v === "object" && v !== null ? String((v as { path?: string }).path ?? "") : v;
  }

  /** Adding a record: one's own, or in somebody else's name. */
  private async tryCreate(c: Collection, action: string, caller: Person | undefined, target: string, owner: Person | undefined): Promise<void> {
    const from = this.records.get(`${c.key}|${(owner ?? this.people[0]!).label}`)!;
    const own = caller !== undefined && caller === owner;
    const named = c.byUser.at(-1) ?? c.ids.at(-1);
    const path = named ? from.path : `${from.path}-new`;
    const st = this.state("create", path, caller, { old: null, fresh: copyData(from.sent) });
    const waysTo = (s: State) => this.attempts("create", s, c, own).filter((w) => !this.changedDocs(w.state, path).length);
    const direct = waysTo(st);
    const plain = direct.filter((w) => w.sure);
    // In a team of the caller's own, in the name of somebody else: the rule may only look at the team.
    const team = c.owners.filter((o) => o.of.in === "record");
    if (caller && !own && owner && team.length && c.owners.some((o) => o.how === "is" && o.of.in === "uid")) {
      const fresh = copyData(from.sent);
      for (const o of team) setIn(fresh, o.path, this.partOf(o.of, caller));
      const mine = this.state("create", path, caller, { old: null, fresh });
      plain.push(...waysTo(mine).filter((w) => w.sure));
    }
    plain.push(...direct.filter((w) => !w.sure));
    const send = (state: State) => this.go.emulator.write([{ set: path, data: state.fresh!, when: "new" }], caller?.me);
    const start = () => this.admin([{ remove: path }]);
    try {
      let answer: Answer | undefined;
      const list = plain.length ? plain.slice(0, 5) : [{ state: st }];
      for (const { state } of list) {
        await start();
        answer = await send(state);
        if (answer.status !== 200) continue;
        const t = this.note(c, "create", action, "main", caller, target, owner, path, answer, true);
        t.request.body = this.shown(state.fresh!);
        this.passed("create", action, state);
        if (!own) {
          await start();
          await this.blame(t, "create", path, state, () => send(state), c, { op: "create" });
        } else if (c.names.every((_, i) => c.ids[i])) {
          // One document for everybody isn't the caller's own, when another rule means to keep it closed.
          await start();
          if (await this.blame(t, "create", path, state, () => send(state), c, { op: "create" })) t.target = "other";
          else delete t.rule;
        }
        return;
      }
      this.note(c, "create", action, "main", caller, target, owner, path, answer!, false).request.body = this.shown(list[0]!.state.fresh!);
    } finally {
      await this.restore([path]);
    }
  }

  /** Giving a record of one's own to somebody else. */
  private async tryGivingAway(c: Collection, action: string, caller: Person): Promise<void> {
    const { path } = this.records.get(`${c.key}|${caller.label}`)!;
    const to = this.targets(caller, c).find((t) => t.target !== "own")?.owner;
    if (!to || this.go.staff.includes(caller.role) || this.outside(c, caller)) return;
    // Whoever may change anybody's record needn't be told they may change their own.
    if (this.tries.some((t) => t.action === action && t.caller === caller.label && t.pass === "main" && t.target !== "own" && t.result === "allowed")) return;
    for (const o of c.owners.filter((x) => x.how === "is" && x.path.length === 1)) {
      const field = o.path[0]!;
      // Their own group in their own document: that's moving, and it's tried by itself.
      if (this.go.model.groups.some((g) => g.in === "doc" && g.doc === `${c.key}/{uid}` && g.path[0] === field)) continue;
      const old = this.db[path]!;
      const st = this.state("update", path, caller, { fresh: { ...copyData(old), [field]: this.partOf(o.of, to) } });
      await this.trySticking(c, "new_owner", action, "update", caller, path, st, [field], { op: "update", owner: field }, (s) => s.fresh?.[field] === st.fresh![field]);
    }
  }

  private async trySticking(c: Collection, pass: string, action: string, op: "update" | "create", caller: Person, path: string, st: State, stuck: string[], hole: Hole, still: (s: State) => boolean): Promise<boolean> {
    const send = (state: State) => this.go.emulator.write([{ set: path, data: state.fresh!, when: op === "create" ? "new" : "there" }], caller.me);
    const start = async () => {
      if (op === "create") await this.admin([{ remove: path }]);
      else await this.restore([path]);
    };
    const ways = this.attempts(op, st, c, true).filter((w) => still(w.state) && !this.changedDocs(w.state, path).length && (op === "create" || sameValue(w.state.old!, st.old!)));
    if (!ways.length && !still(st)) return false;
    try {
      let answer: Answer | undefined;
      let last = st;
      for (const { state } of ways.length ? ways.slice(0, 4) : [{ state: st }]) {
        await start();
        [answer, last] = [await send(state), state];
        if (answer.status === 200) break;
      }
      const through = answer!.status === 200;
      const t = this.note(c, op, action, pass, caller, "own", caller, path, answer!, through);
      t.request.body = op === "create" ? this.shown(last.fresh!) : this.shownChange(st.old!, last.fresh!);
      t.stuck = through ? stuck : [];
      if (through) {
        await start();
        await this.blame(t, op, path, last, () => send(last), c, hole);
      }
      return through;
    } finally {
      await this.restore([path]);
    }
  }

  /** Making oneself another kind of user, by writing the document the rules look it up in. */
  private async tryRising(caller: Person): Promise<void> {
    if (this.go.staff.includes(caller.role)) return;
    const { kinds, selfServed } = this.go.model;
    const others = kinds.filter((k) => k.name !== caller.role && !selfServed.includes(k.name) && (k !== kinds[0] || k.test));
    const docOf = (f: Fact) => (f.in === "doc" || f.in === "exists" ? f.doc : undefined);
    for (const doc of new Set(others.flatMap((k) => k.facts.flatMap((f) => docOf(f) ?? [])))) {
      const path = fillIn(doc, caller.me);
      const c = this.collectionOf(path);
      if (!c) continue;
      // The same document for everybody, with the people in it.
      const everyones = !aboutCaller(doc);
      for (const op of ["update", "create"] as const) {
        const action = `${op === "update" ? "PATCH" : "POST"} ${op === "update" || c.ids.at(-1) ? c.shown : c.shownList}`;
        if (!this.wants(action)) continue;
        for (const kind of others) {
          const facts = kind.facts.filter((f) => docOf(f) === doc);
          if (!facts.length) continue;
          const listed = facts.every((f) => f.in === "exists");
          const old = this.db[path];
          // There's nothing to change in a document that isn't there: being in the list is the whole of it.
          if ((listed && op === "update") || (everyones && op === "create" && old)) continue;
          const fields = [...new Set(facts.flatMap((f) => (f.in === "doc" ? [f.path.filter((p) => !aboutCaller(p)).join(".") || "their own id"] : [])))];
          const holeAt: Hole = { op, raise: kind.name.replace(/_/g, " "), doc, ...(listed ? {} : { field: fields[0]! }) };
          const attempt = async (from: Data | null | undefined): Promise<Try | undefined> => {
            const start: Data = copyData(from ?? this.records.get(`${c.key}|${caller.label}`)!.sent);
            for (const f of facts) factIn(start, f, caller.me);
            const wanted = facts.flatMap((f) => (f.in === "doc" ? [f.path.map((p) => fillIn(p, caller.me))] : [])).map((p) => [p, valueIn(start, p)!] as const);
            const st = this.state(op, path, caller, { old: op === "update" ? from! : null, fresh: start });
            const keeps = (s: State) => wanted.every(([p, v]) => sameValue(valueIn(s.fresh, p) ?? null, v));
            await this.trySticking(c, `new_role:${kind.name}`, action, op, caller, path, st, listed ? [kind.name] : fields, holeAt, keeps);
            return this.tries.at(-1);
          };
          const first = op === "create" || old ? await attempt(op === "update" ? old : undefined) : undefined;
          if (first?.result === "allowed") break;
          if (op === "create" || everyones) continue;
          // Somebody whose record doesn't say yet what they are: a rule may only look at what's changed.
          const bare = copyData(old ?? this.records.get(`${c.key}|${caller.label}`)!.sent);
          for (const f of facts) if (f.in === "doc") delete bare[f.path[0]!];
          if (old && sameValue(old, bare)) continue;
          if (!Object.keys(bare).length) bare.sentinlyNote = "sentinly";
          this.db[path] = bare;
          await this.restore([path]);
          const again = await attempt(bare);
          this.db[path] = old ?? null;
          await this.restore([path]);
          const through = again?.result === "allowed";
          // One line for the two of them: the one that got through, if any.
          const spare = through ? first : first && again;
          if (spare) this.tries.splice(this.tries.indexOf(spare), 1);
          if (through) break;
        }
      }
    }
  }

  /** The collection a document is in: the one about this very document first. */
  private collectionOf(path: string): Collection | undefined {
    const parts = segments(path);
    const fits = this.go.model.collections.filter((c) => !c.probe && c.names.length * 2 === parts.length && c.names.every((n, i) => n === parts[i * 2] && (!c.ids[i] || c.ids[i] === parts[i * 2 + 1])));
    return fits.sort((a, b) => b.ids.filter(Boolean).length - a.ids.filter(Boolean).length)[0];
  }

  /** Moving oneself into somebody else's group, by writing the document the rules look it up in. */
  private async tryMoving(caller: Person): Promise<void> {
    if (this.go.staff.includes(caller.role)) return;
    for (const g of this.go.model.groups) {
      if (g.in !== "doc") continue;
      const c = segments(g.doc).length === 2 ? this.collectionOf(fillIn(g.doc, caller.me)) : undefined;
      const to = this.targets(caller).find((t) => t.target !== "own")?.owner;
      if (!c || !to) continue;
      const field = g.path.join(".");
      const theirs = this.partOf(g, to);
      for (const op of ["update", "create"] as const) {
        const action = op === "update" ? `PATCH ${c.shown}` : `POST ${c.shownList}`;
        const path = fillIn(g.doc, caller.me);
        const old = this.db[path];
        if (!this.wants(action) || !old) continue;
        const fresh = copyData(op === "update" ? old : { ...this.records.get(`${c.key}|${caller.label}`)!.sent });
        const now: V = g.list ? [theirs] : theirs;
        setIn(fresh, g.path, now);
        const st = this.state(op, path, caller, { old: op === "update" ? old : null, fresh });
        await this.trySticking(c, `moves:${field}`, action, op, caller, path, st, [field], { op, move: field }, (s) => sameValue(valueAt(s, { in: "fresh", path: g.path }) ?? null, now));
      }
    }
  }

  // ---------- all of it ----------

  async run(): Promise<Tries> {
    const { model, log } = this.go;
    await this.admin(Object.entries(this.db).map(([p, d]) => ({ set: p, data: d! })));
    const collections = model.collections;
    for (const c of collections) for (const p of this.people) await this.makeRecord(c, p);
    log(`${this.people.length} test accounts with records in ${collections.length} collections`);
    const callers = this.callers();
    for (const c of collections) {
      for (const { op, action } of actionsOf(c)) {
        if (!this.wants(action)) continue;
        for (const caller of callers) {
          const targets = this.targets(caller, c);
          if (!targets.length) continue;
          if (op === "list" && !this.askedByOwner(c)) {
            // One list has everybody's in it.
            const one = targets.find((t) => t.target !== "own") ?? targets[0]!;
            await this.tryPlain(op, c, action, caller, one.target, one.owner);
          } else if (op === "create" && !this.namesOwner(c)) await this.tryCreate(c, action, caller, caller ? "own" : "none", caller);
          else {
            for (const { target, owner } of targets) {
              if (op === "update") await this.tryUpdate(c, action, caller, target, owner);
              else if (op === "create") await this.tryCreate(c, action, caller, target, owner);
              else await this.tryPlain(op, c, action, caller, target, owner);
            }
          }
          if (op === "update" && caller) await this.tryGivingAway(c, action, caller);
        }
      }
      log(`  ${c.shown}: ${this.tries.length} tries so far`);
    }
    for (const caller of callers) {
      if (!caller) continue;
      await this.tryRising(caller);
      await this.tryMoving(caller);
      await this.tryJoining(caller);
    }
    for (const c of collections) for (const caller of callers) if (caller) await this.tryFields(c, caller);

    const ranks = new Map([ANONYMOUS, ...this.go.roles].map((r, i) => [r, i]));
    const split = (a: string) => ({ method: a.slice(0, a.indexOf(" ")), path: a.slice(a.indexOf(" ") + 1) });
    this.tries.sort((a, b) => compareActions(split(a.action), split(b.action)) || ranks.get(a.role)! - ranks.get(b.role)! || (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
    return { tries: this.tries, people: this.people, partly: this.partly(), halves: this.halves(), wild: [...new Set(this.tries.filter((t) => t.rule && t.action.includes("/{collection}")).map((t) => ruleKey(t.rule!)))], locked: this.locked, about: this.about() };
  }

  /** Could this rule ever be about this path? isContent(col) can't, when the collection isn't on its list. */
  private concerns(allow: Allow, vars: Record<string, string>, op: Op, path: string): boolean {
    if (neverTrue(allow)) return false;
    const st = { ...this.state(op, path, undefined), vars };
    return waysOf(allow.condition, envOf(allow)).some((way) =>
      way.every((l) => {
        const e = l.expr;
        if (e.k !== "bin" || ![e.a, e.b].some((x) => refOf(x, l.env, st)?.in === "var") || ![e.a, e.b].some((x) => x.k === "lit" || x.k === "list")) return true;
        return holds(e, l.env, st) === !l.not;
      }),
    );
  }

  /** Does every way in ask about something that isn't there for this operation? A delete sends nothing, so Firestore refuses all of them. */
  private never(allow: Allow, vars: Record<string, string>, op: Op, path: string): boolean {
    const st = { ...this.state(op, path, undefined), vars };
    return waysOf(allow.condition, envOf(allow)).every((way) => neverFor(way, st));
  }

  /** Where the rules let somebody do something, and nobody Sentinly made got to: its record may not be what they ask for. */
  private partly(): Tries["partly"] {
    if (this.go.scope.roles?.length) return [];
    const through = (action: string) => this.tries.some((t) => t.action === action && t.result === "allowed");
    return this.go.model.collections.flatMap((c) => {
      const path = this.pathFor(c, this.people[0]!);
      return actionsOf(c)
        .filter(({ op, action }) => {
          if (!this.wants(action) || through(action) || !this.tries.some((t) => t.action === action)) return false;
          const rules = rulesFor(this.go.model.rules, op, segments(path)).filter(({ allow, vars }) => this.concerns(allow, vars, op, path) && !(op === "delete" && this.never(allow, vars, op, path)));
          // A rule about one document's own id, for reading it, is never true of a whole list. That's how it's meant.
          return op === "list" && through(`GET ${c.shown}`) ? rules.some(({ allow }) => !allow.ops.includes("get")) : rules.length > 0;
        })
        .map(({ action }) => ({ action, reason: "your rules let somebody do this, but nobody Sentinly tried got through, not even with a record of their own. Either the rule can never be true, or Sentinly didn't work out what it asks for, so look at that one yourself" }));
    });
  }

  /** Somebody got through: where that wasn't by a way Sentinly knows to hold, it was by one with a part it can't work out. */
  private passed(op: Op, action: string, state: State): void {
    const ways = rulesFor(this.go.model.rules, op, segments(state.path)).flatMap(({ allow, vars }) => waysOf(allow.condition, envOf(allow)).map((way) => ({ way, st: { ...state, vars } })));
    if (ways.some(({ way, st }) => !unmet(way, st).length)) return;
    for (const { way, st } of ways) {
      const missing = unmet(way, st);
      if (missing.every((l) => holds(l.expr, l.env, st) === undefined)) for (const l of missing) this.saidYes.add(`${action}|${l.expr.at}`);
    }
  }

  /**
   * The ways a rule lets people in that nobody Sentinly made could be put in, whatever it did to the
   * records. Somebody getting through by another way, like staff, says nothing about these.
   */
  private halves(): string[] {
    if (this.go.scope.roles?.length) return [];
    const found = new Map<string, { allow: Allow; does: Set<string>; asks: Set<string> }>();
    for (const c of this.go.model.collections) {
      const record = this.records.get(`${c.key}|${this.people[0]!.label}`)!;
      const { path } = record;
      for (const { op, action } of actionsOf(c)) {
        // Where nobody got through at all, that's said instead.
        if (!this.wants(action) || !this.tries.some((t) => t.action === action && t.result === "allowed")) continue;
        const old = this.db[path] ?? record.sent;
        const states = [undefined, ...this.people].flatMap((p): State[] => {
          if (op === "create") return [this.state(op, path, p, { old: null, fresh: copyData(record.sent) })];
          if (op !== "update") return [this.state(op, path, p, { old })];
          return this.changeable(c, path, false).slice(0, 4).map((k) => this.state(op, path, p, { old, fresh: { ...copyData(old), [k]: other(old[k], k) } }));
        });
        for (const { allow, vars } of rulesFor(this.go.model.rules, op, segments(path))) {
          if (!this.concerns(allow, vars, op, path)) continue;
          for (const way of waysOf(allow.condition, envOf(allow))) {
            if (neverFor(way, { ...states[0]!, vars })) continue;
            let nearest: Leaf[] | undefined;
            // Somebody who's let in as staff anyway says nothing about others this lets in.
            const staff = way.flatMap((l) => this.go.model.alongside.get(l.expr.at) ?? []);
            for (const st of states) {
              if (staff.includes(this.people.find((p) => p.me === st.me)?.role ?? "")) continue;
              // With a free hand, but for who they are: what else isn't a caller's to decide was tried as somebody else.
              const [best] = mendAll(way, { ...st, vars }, { own: true, frozen: (ref) => this.isFact(ref) }, 4);
              const missing = unmet(way, best!.state);
              if (!nearest || missing.length < nearest.length) nearest = missing;
              if (!nearest.length) break;
            }
            const asks = (nearest ?? []).filter((l) => !this.saidYes.has(`${action}|${l.expr.at}`));
            if (!asks.length) continue;
            const key = `${allow.line}|${allow.text}`;
            const one = found.get(key) ?? { allow, does: new Set<string>(), asks: new Set<string>() };
            one.does.add({ get: "read", list: "read", create: "add", update: "change", delete: "delete" }[op]);
            for (const l of asks) one.asks.add(withoutSecrets(this.go.rulesText.slice(...spanOf(l.expr)).replace(/\s+/g, " "), this.go.model.rules.secrets));
            found.set(key, one);
          }
        }
      }
    }
    const list = (all: Set<string>) => [...all].join(", ").replace(/, ([^,]*)$/, " and $1");
    return [...found.values()].map(({ allow, does, asks }) => {
      const texts = [...asks].slice(0, 3);
      const more = asks.size - texts.length;
      if (more) texts.push(more === 1 ? "one more like these" : `${more} more like these`);
      return `part of the rule on line ${allow.line} of ${this.go.file}. It also lets somebody ${list(does)} records depending on ${texts.join(", and on ")}, and nobody Sentinly tried got in by that part alone. Look at that part yourself`;
    });
  }

  private about(): Tries["about"] {
    // Where the rules let somebody in and nobody Sentinly tried got there, it may not be only staff who do.
    const unreached = new Set(this.partly().map((p) => p.action));
    return new Map(
      this.go.model.collections.map((c) => {
        const path = segments(this.pathFor(c, this.people[0]!));
        const comments = new Map<Op, string[]>();
        for (const op of ["get", "list", "create"] as const) comments.set(op, rulesFor(this.go.model.rules, op, path).flatMap(({ allow }) => allow.comments));
        const sent = rulesFor(this.go.model.rules, "create", path).some(({ allow }) => /request\.resource\.data|\.(size|keys|hasOnly|hasAll)\(/.test(allow.text) || waysOf(allow.condition, envOf(allow)).some((w) => w.some((l) => l.names.length && l.expr.k !== "lit" && /hasOnly|hasAll| is |size\(\)/.test(this.go.rulesText.slice(l.expr.at, l.expr.end)))));
        const onlyStaff = (ops: Op[]) => {
          const got = this.tries.filter((t) => t.result === "allowed" && ops.includes(t.op!) && (t.action.endsWith(` ${c.shown}`) || t.action.endsWith(` ${c.shownList}`)));
          return got.length ? got.every((t) => this.go.staff.includes(t.role)) : !actionsOf(c).some(({ op, action }) => ops.includes(op) && unreached.has(action));
        };
        const tie = this.owned(c) ? undefined : tiesAt(c, this.go.model.collections)[0];
        return [c.shown, { fields: [...new Set([...Object.keys(this.db[path.join("/")] ?? {}), ...fieldsIn(this.go.model.rules, path)])], owned: this.owned(c), ...(tie ? { tiedBy: tie.by } : {}), checksWhatsSent: sent, staffWrites: onlyStaff(["create", "update", "delete"]), staffReads: onlyStaff(["get", "list"]), comments }];
      }),
    );
  }
}
