// From a run's tries to lock entries: one per action, role, target and pass,
// coloured by the build spec's rules ("What counts as risky").
import { createHash } from "node:crypto";
import { compareActions, shapeOf } from "../actions/types.js";
import { splitAction } from "../auth/template.js";
import type { Config } from "../config/schema.js";
import type { ReadBack, ResultClass, Try } from "../run/results.js";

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
  notes?: string[];
  stuck?: string[];
  readBack?: ReadBack;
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

const guessedPublic = (config: Config, action: string): boolean => Object.entries(config.assumptions?.public ?? {}).some(([text, a]) => a.by === "guess" && a.public && matches(config, [text], action));

interface Context {
  config: Config;
  /** Actions signed out gets through on in the main pass: a broken token getting through there proves nothing. */
  openSignedOut: Set<string>;
}

/** The colour of an entry, and why. Red rules first, then yellow, then the rest. */
export function colourOf(e: Omit<LockEntry, "colour" | "why" | "id" | "verdict" | "approved">, ctx: Context): { colour: Colour; why: string } {
  const { config } = ctx;
  const through = e.result === "allowed";
  const isPublic = matches(config, config.public, e.action);
  const mayCross = config.can_access_others;
  const mayTenants = new Set(config.can_access_other_tenants);
  const write = !["GET", "HEAD"].includes(splitAction(e.action).method);
  const only = onlyRolesFor(config, e.action);
  const reds: string[] = [];
  const yellows: string[] = [];
  let expected = "";

  if (!isPublic) {
    if (through && e.role === "anonymous" && write) reds.push("signed out can write");
    if (through && OTHER_TENANT.test(e.target) && !mayTenants.has(e.role)) reds.push("reaches another organisation");
    if (through && CROSS.test(e.target)) {
      if (mayCross === undefined) yellows.push("needs review: can_access_others isn't set");
      else if (mayCross.includes(e.role)) expected = `allowed by can_access_others${config.assumptions?.roles[e.role]?.by === "guess" ? ", by Sentinly's guess" : ""}`;
      else reds.push("allowed on another account's record");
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
  if ((e.stuck ?? []).length) reds.push(`extra field stuck: ${e.stuck!.join(", ")}`);
  if (e.readBack === "changed" && e.status !== undefined && (e.status < 200 || e.status > 299)) reds.push(`answered ${e.status} but changed the record`);
  if ((e.notes ?? []).includes("cors_any_origin")) reds.push("any website may call it with the user's credentials");

  if (reds.length) {
    if (e.flaky) return { colour: "yellow", why: `flaky: ${reds[0]}, but not on the second try` };
    return { colour: "red", why: reds.join("; ") };
  }
  if (e.result === "unclear") yellows.push("unclear: answered 2xx but nothing changed");
  if (e.result === "rejected" && CROSS.test(e.target)) yellows.push("unclear: rejected the owner's own valid body");
  if (e.result === "error") yellows.push("server error");
  for (const n of e.notes ?? []) if (YELLOW_NOTES.has(n)) yellows.push(n.replace(/_/g, " "));
  if (yellows.length) return { colour: "yellow", why: [...new Set(yellows)].join("; ") };
  if (isPublic && through) return { colour: "expected", why: guessedPublic(config, e.action) ? "public on purpose, by Sentinly's guess" : "public on purpose" };
  if (expected) return { colour: "expected", why: expected };
  if (e.result === "skipped" || e.result === "other") return { colour: "grey", why: e.result === "skipped" ? "not tried" : `answered ${e.status ?? "nothing"}` };
  return { colour: "green", why: e.result === "denied" ? "refused" : "allowed on its own record" };
}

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
  const { notes: _notes, flaky, ...rest } = e;
  return { ...rest, ...(notes?.length ? { notes } : {}), ...(flaky && !isPublic ? { flaky } : {}) } as T;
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
  const entries: LockEntry[] = [];
  for (const list of groups.values()) {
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
      ...(list.some((t) => t.notes?.length) ? { notes: union(list.map((t) => t.notes)) } : {}),
      ...(list.some((t) => t.stuck?.length) ? { stuck: union(list.map((t) => t.stuck)) } : {}),
      ...(rep.readBack ? { readBack: rep.readBack } : {}),
      // Flaky only when every try that got through was flaky.
      ...(list.some((t) => t.flaky) && list.filter((t) => t.result === "allowed").every((t) => t.flaky) ? { flaky: true } : {}),
    }, config);
    const { colour, why } = colourOf(base, { config, openSignedOut });
    entries.push({ id: entryId(base.action, base.role, base.target, base.pass), ...base, colour, why, verdict: "unreviewed", approved: false });
  }
  return sortEntries(uniqueIds(entries), config);
}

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
