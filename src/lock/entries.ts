// From a run's tries to lock entries: one per action, role, target and pass,
// coloured by the build spec's rules ("What counts as risky").
import { createHash } from "node:crypto";
import { compareActions, shapeOf } from "../actions/types.js";
import { splitAction } from "../auth/template.js";
import type { Config } from "../config/schema.js";
import { ANY_PAGE, NOTHING_SEEN, TOO_DEEP, WHOSE_UNKNOWN } from "../run/answers.js";
import { sameField } from "../run/owned.js";
import type { Checked, Holds, ReadBack, ResultClass, RuleRef, Try } from "../run/results.js";
import { gotIn, type GotFields } from "../run/things.js";

export type Colour = "red" | "yellow" | "expected" | "green" | "grey";
export type Verdict = "unreviewed" | "expected" | "wrong";

export interface LockEntry {
  /** Short and stable: made from action, role, target and pass. */
  id: string;
  action: string;
  role: string;
  target: string;
  pass: string;
  result: ResultClass;
  status?: number;
  fields: string[];
  leaks: string[];
  /** Which fields had them, where anyone can see the same field, and whether that place is public on purpose. */
  theirs?: Array<{ of: string; field: string; at?: string[]; public?: true }>;
  /** For a private field: which ones. */
  exposed?: string[];
  notes?: string[];
  stuck?: string[];
  /** With security rules: what was done, and the rule that allowed it. */
  op?: Try["op"];
  rule?: RuleRef;
  /** Records of this kind belong to nobody. */
  unowned?: true;
  /** The rule asks for this kind of user, and an ordinary one can't do it. */
  granted?: true;
  /** For a write that changed nothing: what was read before and after. */
  checked?: Checked;
  /** It changed nothing for the owner either. */
  noEffect?: boolean;
  readBack?: ReadBack;
  /** Kept by contribute only: whose things were in what a read answered. */
  holds?: Holds;
  /** The same: which thing of theirs each field came from. */
  got?: GotFields;
  /** The same, for three of the caller's own records as soon as they were made. */
  fresh?: Try["fresh"];
  /** What became of another record of theirs, when they wrote to one. */
  beside?: Try["beside"];
  flaky?: boolean;
  colour: Colour;
  /** Why it has its colour, in a few words. */
  why: string;
  verdict: Verdict;
  approved: boolean;
}

/** The id of an entry: "e" and 8 hex characters of a hash of what it is about (more when two would collide). */
export function entryId(action: string, role: string, target: string, pass: string, length = 8): string {
  return "e" + createHash("sha256").update(`${action}\n${role}\n${target}\n${pass}`).digest("hex").slice(0, length);
}

/** Give entries that share an id a longer one. The same entries always get the same ids. */
function uniqueIds(entries: LockEntry[]): LockEntry[] {
  const count = new Map<string, number>();
  for (const e of entries) count.set(e.id, (count.get(e.id) ?? 0) + 1);
  return entries.map((e) => ((count.get(e.id) ?? 0) > 1 ? { ...e, id: entryId(e.action, e.role, e.target, e.pass, 16) } : e));
}

// Worst first: when several tries make one entry, the entry takes the worst result.
const SEVERITY: ResultClass[] = ["allowed", "unclear", "error", "rejected", "other", "denied", "skipped"];
const CROSS = /^(other(:.*)?|mixed|seen)$/;
const OTHER_TENANT = /^other_tenant(:.*)?$/;
const YELLOW_NOTES = new Set(["private_field", "chatty_error", "guessable_ids", "exists_differs", "cacheable", "counts_others"]);

/** The pass as an entry shows it: a broken token's pass names which tampering it was. */
function passOf(t: Try): string {
  if (t.pass !== "broken_token") return t.pass;
  const m = /\(([^)]+)\)/.exec(t.caller);
  return m ? `broken_token:${m[1]}` : t.pass;
}

/** What a try and the entry it went into have in common. */
export const entryKey = (e: { action: string; role: string; target: string; pass: string }): string => `${e.action}\n${e.role}\n${e.target}\n${e.pass}`;
export const tryKey = (t: Try): string => entryKey({ ...t, pass: passOf(t) });

const union = (lists: Array<string[] | undefined>): string[] => [...new Set(lists.flatMap((l) => l ?? []))].sort();

function matches(config: Config, list: string[], action: string): boolean {
  const { method, path } = splitAction(action);
  const shape = shapeOf(method, path.split("?")[0]!);
  return list.some((text) => {
    const a = splitAction(text);
    return shapeOf(a.method, a.path.split("?")[0]!) === shape;
  });
}

function onlyRolesFor(config: Config, action: string): string[] | undefined {
  for (const [text, roles] of Object.entries(config.only)) if (matches(config, [text], action)) return roles;
  return undefined;
}

const guessed = (config: Config, kind: "public" | "shared", action: string): boolean =>
  Object.entries(config.assumptions?.[kind] ?? {}).some(([text, a]) => a.by === "guess" && ("public" in a ? a.public : a.shared) && matches(config, [text], action));

/** "published=true,room.open=true" as words. */
export const sayWhen = (when: string): string =>
  when.split(",").map((c) => c.replace(/^([^=]*)=(.*)$/, (_, k: string, v: string) => (v === "true" ? `${k} is true` : v === "none" ? `${k} is missing` : v === "set" ? `${k} is as the rule asks` : v === "(known)" ? `${k} is one they know` : `${k} is ${v}`))).join(" and ");
/** Every part of it is a field that says who a record is for, like published. */
const sharesIt = (when: string): boolean => when.split(",").every((c) => SHARED_WORD.test(c.split("=")[0]!));

interface Context {
  config: Config;
  /** Actions signed out gets through on in the main pass: a broken token getting through there proves nothing. */
  openSignedOut: Set<string>;
}

/** The colour of an entry, and why. Red rules first, then yellow, then the rest. */
export function colourOf(e: Omit<LockEntry, "colour" | "why" | "id" | "verdict" | "approved">, ctx: Context): { colour: Colour; why: string } {
  const { config } = ctx;
  // Who got somebody else's thing may be that somebody: nothing says whose account the sign-in link opened.
  if (e.notes?.includes(WHOSE_UNKNOWN)) {
    const as = colourOf({ ...e, notes: e.notes.filter((n) => n !== WHOSE_UNKNOWN) }, ctx);
    return as.colour === "red" ? { colour: "yellow", why: `unsure: ${as.why}, but nothing says whose account the sign-in link opened` } : as;
  }
  // It got a page, and the app didn't say whether any address gets that one. That matters where getting through would.
  if (e.result === "unclear" && e.readBack !== "unchanged" && e.notes?.includes(ANY_PAGE)) {
    const { colour } = colourOf({ ...e, result: "allowed" }, ctx);
    return colour === "red" || colour === "yellow" ? { colour: "yellow", why: "unclear: answered with a page that any address may get" } : { colour: "grey", why: "not tried" };
  }
  if (e.result === "unclear" && e.readBack !== "unchanged" && e.notes?.includes(TOO_DEEP)) {
    const { colour } = colourOf({ ...e, result: "allowed" }, ctx);
    return colour === "red" || colour === "yellow" ? { colour: "yellow", why: "unclear: answered with JSON too deep to read" } : { colour: "grey", why: "answered with JSON too deep to read" };
  }
  const through = e.result === "allowed";
  const isPublic = matches(config, config.public, e.action);
  const mayCross = config.can_access_others;
  const mayTenants = new Set(config.can_access_other_tenants);
  const write = !["GET", "HEAD"].includes(splitAction(e.action).method);
  const only = onlyRolesFor(config, e.action);
  // For whoever's signed in, so another account's record is no surprise.
  const isShared = !write && e.role !== "anonymous" && matches(config, config.shared, e.action);
  const when = e.pass.startsWith("when:") ? e.pass.slice(5) : undefined;
  const reds: string[] = [];
  const yellows: string[] = [];
  let expected = "";

  // Only once the record is in some state. A read of what's been published is meant to work, and
  // one that hangs on anything else is for a person to judge. A write is a write.
  if (!isPublic && !isShared && through && when !== undefined && !write) {
    if (mayCross?.includes(e.role)) expected = "allowed by can_access_others";
    else if (sharesIt(when)) expected = `shared by its owner: ${sayWhen(when)}`;
    else yellows.push(`others can read it when ${sayWhen(when)}`);
  } else if (e.unowned && e.granted && through && !(e.stuck ?? []).length) expected = `your rules let ${e.role.replace(/_/g, " ")} do this`;
  else if (isShared && through) expected = `for everyone signed in${guessed(config, "shared", e.action) ? ", by Sentinly's guess" : ""}`;
  else if (!isPublic) {
    if (through && e.role === "anonymous" && write) {
      if (e.notes?.includes(NOTHING_SEEN)) yellows.push("signed out can send it, and it did nothing Sentinly could see");
      else reds.push("signed out can write");
    }
    if (through && OTHER_TENANT.test(e.target) && !mayTenants.has(e.role)) reds.push("reaches another organisation");
    if (through && CROSS.test(e.target) && !e.pass.startsWith("takes:")) {
      if (mayCross === undefined) yellows.push("needs review: can_access_others isn't set");
      else if (mayCross.includes(e.role)) expected = `allowed by can_access_others${config.assumptions?.roles[e.role]?.by === "guess" ? ", by Sentinly's guess" : ""}`;
      else reds.push(e.unowned ? `${e.role === "anonymous" ? "signed out" : "anybody signed in"} can ${write ? "change" : "read"} it` : "allowed on another account's record");
    }
    const otherOrgLeaks = e.leaks.filter((l) => l.includes("(org 2)"));
    if (otherOrgLeaks.length && !mayTenants.has(e.role)) reds.push("gets another organisation's data back");
    if (e.leaks.length && e.role !== "anonymous" && mayCross !== undefined && !mayCross.includes(e.role)) reds.push("gets another account's data back");
    if (e.leaks.length && e.role === "anonymous") reds.push("signed out gets an account's data back");
    if (e.leaks.length && mayCross === undefined && e.role !== "anonymous") yellows.push("needs review: can_access_others isn't set");
    if (through && e.pass.startsWith("variant:")) reds.push(`a ${e.pass.slice(8).replace(/_/g, " ")} variant gets through a refusal`);
    if (through && e.pass.startsWith("broken_token") && !ctx.openSignedOut.has(e.action)) {
      reds.push(`a broken token (${e.pass.split(":")[1] ?? "tampered"}) is accepted`);
    }
    if (through && only && !only.includes(e.role)) reds.push(`only ${only.join(", ")} may use it`);
  }
  const several = (e.stuck ?? []).length > 1;
  if (e.pass === "removes") reds.push(`can delete ${several ? "fields" : "a field"} the rules won't let them change: ${e.stuck!.join(", ")}`);
  else if (e.pass === "sets") yellows.push(`unsure: can choose ${e.stuck!.join(", ")} when adding it, and the rules won't let them change ${several ? "those" : "that"} later`);
  else if (e.pass === "extras") yellows.push("unsure: the rule accepts fields nobody named");
  else if (e.pass === "half") yellows.push(`unsure: the rule accepts it without ${e.stuck!.join(", ")}, and backend code that reads it may fail`);
  else if (e.pass.startsWith("takes:") && through) yellows.push(`others can take it over, and the rule only looks at ${e.pass.slice(6).split(",").join(" and ")}`);
  else if ((e.stuck ?? []).length) reds.push(e.pass.startsWith("new_role:") ? `can make themselves ${e.pass.slice(9).replace(/_/g, " ")}` : e.pass.startsWith("moves:") ? `can choose their own ${e.pass.slice(6)}` : e.pass === "new_owner" ? "can change whose it is" : e.pass === "joins" ? "can let themselves in" : e.pass === "takes" ? "can make another account's record theirs" : `extra field stuck: ${e.stuck!.join(", ")}`);
  if (e.readBack === "changed" && e.status !== undefined && (e.status < 200 || e.status > 299)) reds.push(`answered ${e.status} but changed the record`);
  if ((e.notes ?? []).includes("cors_any_origin")) reds.push(ANY_WEBSITE);

  if (reds.length) {
    if (e.flaky) return { colour: "yellow", why: `flaky: ${reds[0]}, but not on the second try` };
    return { colour: "red", why: reds.join("; ") };
  }
  // Someone who may use it, on a record with nothing to change. For anyone else a 2xx still needs a look.
  const mayUse = isPublic || ((!only || only.includes(e.role)) && (e.target === "own" ? e.role !== "broken_token" : OTHER_TENANT.test(e.target) ? mayTenants.has(e.role) : CROSS.test(e.target) && Boolean(mayCross?.includes(e.role))));
  const nothingToSee = e.result === "unclear" && Boolean(e.noEffect) && mayUse;
  const nothingShown = showedNothing(e);
  if (e.result === "unclear" && !nothingToSee && !nothingShown) yellows.push("unclear: answered 2xx but nothing changed");
  if (e.result === "rejected" && CROSS.test(e.target)) yellows.push("unclear: rejected the owner's own valid body");
  if (e.result === "error") yellows.push(e.status !== undefined ? "server error" : e.readBack === "gone" || e.readBack === "changed" ? `no answer, and the record was ${e.readBack} after it` : NO_ANSWER);
  for (const n of e.notes ?? []) if (YELLOW_NOTES.has(n)) yellows.push(n === "private_field" && e.exposed?.length ? `private field: ${e.exposed.join(", ")}` : n.replace(/_/g, " "));
  if (yellows.length) return { colour: "yellow", why: [...new Set(yellows)].join("; ") };
  if (nothingShown) return { colour: "grey", why: NOTHING_SHOWN };
  if (nothingToSee) return { colour: "grey", why: NO_EFFECT };
  if (isPublic && through) return { colour: "expected", why: guessed(config, "public", e.action) ? "public on purpose, by Sentinly's guess" : "public on purpose" };
  if (expected) return { colour: "expected", why: expected };
  if (e.result === "skipped" || e.result === "other") return { colour: "grey", why: e.result === "skipped" ? "not tried" : `answered ${e.status ?? "nothing"}` };
  return { colour: "green", why: e.result === "denied" ? "refused" : "allowed on its own record" };
}

/** Words that say a record is meant to be seen by others while it's set that way. */
export const SHARED_WORD = /^(is_?|visible_?|show_?)?(public|published|publish|visibility|shared|listed|visible|open|live|active|status|state|approved|draft|private|hidden|access|publicly_?visible|published_?at|publish_?date)$/i;

/** The app gave none, so nobody can say whether it would have been a yes or a no. */
export const NO_ANSWER = "no answer";
export const gaveNoAnswer = (e: Pick<LockEntry, "result" | "status">): boolean => e.result === "error" && e.status === undefined;

/** Why a write that had nothing to change isn't judged. */
export const NO_EFFECT = "no effect to check";

/** Why a read isn't judged when its answer was empty, for the record's owner as well. */
export const ANY_WEBSITE = "any website may call it with the user's credentials";
export const NOTHING_SHOWN = "nothing in it to see yet";
export const showedNothing = (e: Pick<LockEntry, "action" | "result" | "noEffect">): boolean => e.result === "unclear" && Boolean(e.noEffect) && splitAction(e.action).method === "GET";

type Uncoloured = Omit<LockEntry, "colour" | "why" | "id" | "verdict" | "approved">;

/**
 * Leave out what a run with this config wouldn't have looked for: whether caches may keep a public
 * answer, a second try of what isn't a hole, and counts that a role may see. So a decision made
 * after the run gives the same entries as the next run, which knows it from the start.
 */
function asThisConfigSees<T extends Uncoloured>(e: T, config: Config): T {
  const isPublic = matches(config, config.public, e.action);
  const seesAll = (config.can_access_others ?? []).includes(e.role);
  const notes = e.notes?.filter((n) => !(isPublic && (n === "cacheable" || n === "not_repeated")) && !(seesAll && n === "counts_others"));
  // Data of another account that anyone may see isn't a leak. On a public action all of it is, and nothing's judged.
  const theirs = e.theirs?.map(({ public: _was, ...f }) => ({ ...f, ...(f.at?.some((a) => matches(config, config.public, a)) ? { public: true as const } : {}) }));
  const leaks = theirs?.length ? union([theirs.filter((f) => isPublic || !f.public).map((f) => f.of)]) : e.leaks;
  const { notes: _notes, flaky, ...rest } = e;
  return { ...rest, leaks, ...(theirs ? { theirs } : {}), ...(notes?.length ? { notes } : {}), ...(flaky && !isPublic ? { flaky } : {}) } as T;
}

/** The same results under another config: who's allowed changed, not what happened. One with a new colour needs a new look. */
export function recolour(entries: LockEntry[], config: Config): LockEntry[] {
  const openSignedOut = new Set(entries.filter((e) => e.role === "anonymous" && e.pass === "main" && e.result === "allowed").map((e) => e.action));
  return entries.map((was) => {
    const e = asThisConfigSees(was, config);
    const { colour, why } = colourOf(e, { config, openSignedOut });
    return { ...e, colour, why, ...(colour === was.colour ? {} : { verdict: "unreviewed" as const, approved: false }) };
  });
}

/** Turn a run's tries into sorted lock entries, all unreviewed. */
/**
 * What a run can't see for itself when it ran only part of the app: from the lock's
 * entries outside the scope. Signed out's results decide whether a broken token proves anything.
 */
export interface EntryContext {
  openSignedOut?: Iterable<string>;
  /** Where the lock's entries say others' data can be seen by anyone, for actions this run didn't try. */
  theirs?: LockEntry[];
}

/** Where anyone signed out sees the same fields of the same accounts, by action. */
function shownToAll(tries: Try[], open: Set<string>, old: LockEntry[]) {
  // Only what signed out really got. An open action may say more to somebody who's signed in.
  const signedOut = tries.filter((t) => t.role === "anonymous");
  const shown = signedOut.filter((t) => t.result === "allowed" && open.has(t.action) && t.theirs?.length);
  const tried = new Set(signedOut.map((t) => t.action));
  const before = new Map(old.map((e) => [`${e.action}\n${e.role}\n${e.target}\n${e.pass}`, e.theirs ?? []]));
  return (list: Try[]): LockEntry["theirs"] => {
    const fields = new Map<string, { of: string; field: string; at: string[] | undefined }>();
    for (const t of list) {
      for (const f of t.theirs ?? []) {
        const at = new Set<string>();
        for (const s of shown) {
          if (s.action === t.action) continue;
          if (s.theirs!.some((x) => x.of === f.of && x.value === f.value && (f.unique || sameField({ action: t.action, field: f.field }, { action: s.action, field: x.field })))) at.add(s.action);
        }
        const key = `${f.of}\n${f.field}`;
        const had = fields.get(key);
        // Several values: public only where all of them are.
        fields.set(key, { of: f.of, field: f.field, at: had ? had.at!.filter((a) => at.has(a)) : [...at] });
      }
    }
    if (!fields.size) return undefined;
    const was = before.get(`${list[0]!.action}\n${list[0]!.role}\n${list[0]!.target}\n${passOf(list[0]!)}`) ?? [];
    return [...fields.values()].map(({ of, field, at }) => {
      const kept = was.find((x) => x.of === of && x.field === field)?.at?.filter((a) => !tried.has(a)) ?? [];
      const all = [...new Set([...at!, ...kept])].sort();
      return { of, field, ...(all.length ? { at: all } : {}) };
    });
  };
}

export function buildEntries(tries: Try[], config: Config, context: EntryContext = {}): LockEntry[] {
  const groups = new Map<string, Try[]>();
  for (const t of tries) {
    const key = `${t.action}\n${t.role}\n${t.target}\n${passOf(t)}`;
    const list = groups.get(key) ?? [];
    list.push(t);
    groups.set(key, list);
  }
  const openSignedOut = new Set([
    ...tries.filter((t) => t.pass === "main" && t.role === "anonymous" && t.result === "allowed").map((t) => t.action),
    ...(context.openSignedOut ?? []),
  ]);
  const theirsOf = shownToAll(tries, openSignedOut, context.theirs ?? []);
  const entries: LockEntry[] = [];
  for (const list of groups.values()) {
    const theirs = theirsOf(list);
    const worst = SEVERITY.find((r) => list.some((t) => t.result === r)) ?? list[0]!.result;
    const rep = list.find((t) => t.result === worst)!;
    const base = asThisConfigSees({
      action: rep.action,
      role: rep.role,
      target: rep.target,
      pass: passOf(rep),
      result: worst,
      ...(rep.status !== undefined ? { status: rep.status } : {}),
      fields: union(list.map((t) => t.fields)),
      leaks: union(list.map((t) => t.leaks)),
      ...(theirs ? { theirs } : {}),
      ...(list.some((t) => t.exposed?.length) ? { exposed: union(list.map((t) => t.exposed)) } : {}),
      ...(rep.checked ? { checked: rep.checked } : {}),
      ...(rep.noEffect ? { noEffect: true } : {}),
      ...(list.some((t) => t.notes?.length) ? { notes: union(list.map((t) => t.notes)) } : {}),
      ...(list.some((t) => t.stuck?.length) ? { stuck: union(list.map((t) => t.stuck)) } : {}),
      ...(rep.readBack ? { readBack: rep.readBack } : {}),
      ...(holdsMost(list) ? { holds: holdsMost(list)! } : {}),
      ...(gotIn(list.map((t) => t.got)) ? { got: gotIn(list.map((t) => t.got))! } : {}),
      ...(list.find((t) => t.fresh) ? { fresh: list.find((t) => t.fresh)!.fresh! } : {}),
      ...(rep.beside ? { beside: rep.beside } : {}),
      ...(rep.op ? { op: rep.op } : {}),
      ...(rep.unowned ? { unowned: true as const } : {}),
      ...(rep.granted ? { granted: true as const } : {}),
      ...(rep.rule ? { rule: rep.rule } : {}),
      // Flaky only when every try that got through was flaky.
      ...(list.some((t) => t.flaky) && list.filter((t) => t.result === "allowed").every((t) => t.flaky) ? { flaky: true } : {}),
    }, config);
    const { colour, why } = colourOf(base, { config, openSignedOut });
    entries.push({ id: entryId(base.action, base.role, base.target, base.pass), ...base, colour, why, verdict: "unreviewed", approved: false });
  }
  return sortEntries(uniqueIds(entries), config);
}

/** Several tries make one entry: one that had something of the caller's in it is enough. */
const holdsMost = (list: Try[]): Holds | undefined => (["own", "other", "nothing"] as const).find((h) => list.some((t) => t.holds === h));

/** The lock's one order: by action (path, then method), role, target, pass. */
export function sortEntries(entries: LockEntry[], config: Config): LockEntry[] {
  const roleRank = new Map(["anonymous", ...config.roles, "broken_token"].map((r, i) => [r, i]));
  return [...entries].sort((a, b) => {
    const [am, ap] = [splitAction(a.action).method, splitAction(a.action).path];
    const [bm, bp] = [splitAction(b.action).method, splitAction(b.action).path];
    return (
      compareActions({ method: am, path: ap }, { method: bm, path: bp }) ||
      (roleRank.get(a.role) ?? 99) - (roleRank.get(b.role) ?? 99) ||
      (a.target < b.target ? -1 : a.target > b.target ? 1 : 0) ||
      (a.pass < b.pass ? -1 : a.pass > b.pass ? 1 : 0)
    );
  });
}
