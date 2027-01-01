// Did a fix work? From the runs before it and after it: is the hole closed, did anything else open, and
// does everybody still get to their own things. Only what the tests showed counts.
import { splitAction } from "../auth/template.js";
import { entryKey, gaveNoAnswer, tryKey, type LockEntry } from "../lock/entries.js";
import { partsOf, ruleSentence, sentence, listed, thingOf } from "../report/hints.js";
import { SAME_AS_NONE } from "../run/answers.js";
import type { RunResult } from "../run/engine.js";
import type { Beside, Sent, Try } from "../run/results.js";
import { ACCOUNT } from "../run/things.js";
import { inline } from "./markdown.js";
import type { Finding, Proof } from "./prove.js";
import { compareReads, withoutExposed, type Still } from "./still.js";

export interface Judged {
  /** untested: nothing answered whether it's closed. */
  hole: "closed" | "open" | "untested";
  /** Holes that weren't there before the fix, in sentences. */
  opened: string[];
  /** What people could do with their own things before, and can't now. */
  broken: string[];
  /** Whether they still get to something of their own that the finding is about, where the runs don't tell. */
  unsure: string[];
  /** Smaller things that weren't there before. */
  smaller: string[];
  /** What the finding is about, where the fix took the whole route out of the code. */
  removed?: string[];
  /** What's wrong with the answer the owner gets now, on what the finding is about. Empty when there's nothing in it. */
  owner?: string;
}

/** Every entry of some runs by what it's about. */
const byKey = (runs: LockEntry[][]): Map<string, LockEntry[]> => {
  const all = new Map<string, LockEntry[]>();
  for (const e of runs.flat()) all.set(entryKey(e), [...(all.get(entryKey(e)) ?? []), e]);
  return all;
};
const whys = (e: LockEntry): string[] => e.why.split("; ");
const say = (e: LockEntry): string => (e.op ? ruleSentence([e]) : sentence(e));

/** Is this still what it was before the fix? */
function still(now: LockEntry, was: LockEntry): boolean {
  if (was.colour !== "red") return now.colour === "red" || (now.colour === "yellow" && whys(now).some((w) => whys(was).includes(w)));
  // Another field that sticks is another thing.
  if (was.pass === "extra_fields" && was.stuck?.length && now.stuck?.length && !now.stuck.some((f) => was.stuck!.includes(f))) return false;
  // Not red any more because of something else about it, like answering differently each time.
  return now.colour === "red" || (now.colour === "yellow" && now.result === "allowed");
}

/** A run after the fix. */
export interface After {
  entries: LockEntry[];
  tries: Try[];
  /** What the requests of `sentOf` got, sent once more to the changed rules. */
  again?: number[];
}

/** The requests that showed it, for rules: what's tried is worked out from the rules, so a changed rule may never get the same one. */
export const sentOf = (found: Finding, before: RunResult): Array<{ key: string; sent: Sent }> =>
  found.entries.flatMap((e) => {
    const sent = before.tries.find((t) => t.sent && tryKey(t) === entryKey(e))?.sent;
    return sent ? [{ key: entryKey(e), sent }] : [];
  });

/** One run's answer to whether the hole is still there. Once is enough to say it is. */
export function holeIn(found: Finding, run: After, sent: Array<{ key: string }> = [], gone: (action: string) => boolean = () => false): Judged["hole"] {
  const now = new Map(run.entries.map((e) => [entryKey(e), e]));
  const each = found.entries.map((was): Judged["hole"] => {
    const e = now.get(entryKey(was));
    if (e && still(e, was)) return "open";
    const at = sent.findIndex((s) => s.key === entryKey(was));
    const again = at < 0 ? undefined : run.again?.[at];
    if (again === 200 && e?.result !== "allowed") return "open";
    if (!e) {
      if (again !== undefined) return again === 403 ? "closed" : "untested";
      // Other spellings are only tried on what's refused as it is.
      const plain = now.get(entryKey({ ...was, pass: "main" }));
      return gone(was.action) || (was.pass.startsWith("variant:") && plain && plain.result !== "skipped") ? "closed" : "untested";
    }
    // An app that stops, or never answers, doesn't refuse anybody. It may have done it all the same.
    if (gaveNoAnswer(e) && was.readBack && e.readBack === was.readBack && e.readBack !== "unchanged") return "open";
    if (e.result === "skipped" || gaveNoAnswer(e) || (e.result === "unclear" && e.readBack !== "unchanged" && !e.noEffect)) return "untested";
    // Leaving the field out of the answers hides it. That doesn't mean it isn't saved.
    if (was.pass === "extra_fields" && was.stuck?.length && e.result === "allowed") {
      const shows = run.tries.filter((t) => tryKey(t) === entryKey(was)).flatMap((t) => t.shows ?? []);
      if (!was.stuck.every((f) => shows.includes(f))) return "untested";
    }
    return "closed";
  });
  return each.includes("open") ? "open" : each.includes("untested") ? "untested" : "closed";
}

export function judge(found: Finding, before: LockEntry[][], after: After[], proof: Proof, sent: Array<{ key: string }> = [], gone: (action: string) => boolean = () => false): Judged {
  const [was, now] = [byKey(before), byKey(after.map((r) => r.entries))];
  const own = new Set(found.entries.map(entryKey));
  const each = after.map((r) => holeIn(found, r, sent, gone));
  const hole = each.includes("open") ? "open" : each.includes("untested") ? "untested" : "closed";

  // Not there in either run before. What came and went then isn't the fix's doing.
  const isNew = (e: LockEntry): boolean => !own.has(entryKey(e)) && !(was.get(entryKey(e)) ?? []).some((b) => still(e, b) && (e.colour !== "red" || b.colour === "red"));
  const news = (list: Finding[]) => [...new Set(list.filter((f) => f.entries.some(isNew)).map((f) => f.sentence))];

  const broken = new Set<string>();
  const unsure = new Set<string>();
  const less = new Set<string>();
  // The field that anybody could set may go from the answers too.
  const stuck = found.entries.flatMap((e) => e.stuck ?? []);
  let owner: string | undefined;
  const hidden = (f: string) => stuck.some((s) => f === s || f.endsWith(`.${s}`));
  for (const [key, list] of was) {
    const e = list[0]!;
    // Their own things, or nobody's in particular, asked for the ordinary way.
    if (e.pass !== "main" || e.role === "anonymous" || !["own", "none"].includes(e.target)) continue;
    if (list.length < before.length || !list.every((x) => x.result === "allowed")) continue;
    const then = now.get(key) ?? [];
    // Answering 200 isn't enough where it did something before: it says yes, and nothing happens.
    const did = list.every((x) => x.readBack === "gone" || x.readBack === "changed");
    // The same for a read that had their own things in it. What the finding is about may show less of them, not nothing.
    const [had, about] = [list.every((x) => x.holds === "own"), own.has(key) || (e.target === "none" && found.entries.some((f) => f.action === e.action))];
    const nothing = (x: LockEntry) => x.result === "allowed" && (had ? (about ? x.holds === "nothing" : x.holds !== "own") : e.target === "own" && list.every((b) => b.holds === "other") && x.holds === "nothing");
    // Something of theirs isn't always the same thing of theirs. A read that never said whose it is says nothing now.
    const says = e.target === "own" || list.some((b) => Object.values(b.got ?? {}).some((g) => g.of));
    // Nothing but ids then and now: those say which one it is all the same.
    const bare = list.every((b) => b.holds === "nothing");
    const reads = compareReads(list, then, (missing, all) => withoutExposed(missing, [...list, ...found.entries], all));
    const each = new Map(then.map((x, i) => [x, says && x.result === "allowed" && (bare || x.holds !== "nothing") ? reads[i] : undefined]));
    const empty = (x: LockEntry) => (each.get(x)?.how ?? "unsure") === "unsure" && nothing(x);
    const isAbout = found.entries.some((f) => f.action === e.action);
    for (const still of each.values()) {
      if (still?.how !== "partly") continue;
      // A list that gave too much may give less of each, or have fewer kinds of things in it.
      const left = still.missing.filter((f) => !about && !hidden(f) && !(e.target === "none" && f.includes("[]")));
      for (const f of still.missing) if (!left.includes(f)) less.add(`${e.action}: its answer has no ${few([f])} any more`);
      still.missing = left;
    }
    const besides = (x: LockEntry) => newBesides(x.beside ?? [], list.flatMap((b) => b.beside ?? []));
    const worse = (x: LockEntry) => {
      const still = each.get(x);
      return still?.how === "other" || still?.how === "some" || (still?.how === "partly" && still.missing.length + still.changed.length > 0) || besides(x).length > 0;
    };
    const lost = (x: LockEntry) => empty(x) || worse(x) || (!own.has(key) && (!["allowed", "unclear", "skipped"].includes(x.result) || (did && doesNothing(x))));
    if (then.every(lost) && (gone(e.action) || then.length >= after.length)) {
      // Taking the route out closes the hole, and takes it away from everybody it was made for.
      broken.add(gone(e.action) ? sayBroken(then[0] ?? { ...e, status: undefined }, true) : sayBroken({ ...then[0]!, beside: besides(then[0]!) }, false, each.get(then[0]!)));
      if (isAbout && e.target === "own" && then[0]?.result === "allowed") owner ??= sayStill(each.get(then[0]), e);
      continue;
    }
    // Rules are only tried where they let something through.
    if (!isAbout || e.op || own.has(key)) continue;
    const why = then.length < after.length || then.some((x) => x.result === "skipped" || (x.result === "unclear" && !doesNothing(x))) ? "it couldn't be tried again every time"
      : then.some(lost) ? "it went differently each time"
      : e.target === "own" && [...each.values()].some((s) => s?.how === "unsure") ? "nothing in its answer says which one it is"
      : did && then.some((x) => !["gone", "changed"].includes(x.readBack ?? "")) ? "reading it back didn't show what it did"
      : undefined;
    if (why) unsure.add(`${whoIs(e)} could ${couldDo(e)} before. Whether they still can, Sentinly can't tell: ${why}.`);
  }
  const removed = [...new Set(found.entries.map((e) => e.action))].filter(gone);
  return { ...(removed.length ? { removed } : {}), ...(owner === undefined ? {} : { owner }), hole, opened: news([...proof.holes, ...proof.unsettled]), broken: [...broken], unsure: [...unsure], smaller: [...new Set([...proof.looks.flatMap((f) => f.entries.filter(isNew)).map((e) => `${e.action}: ${e.why}`), ...less])] };
}

/** What a write did to anything it wasn't about, and didn't before the fix: another field of the same record counts too. */
export const newBesides = (now: Beside[], before: Beside[]): Beside[] =>
  now.flatMap((d) => {
    const same = before.filter((b) => b.kind === d.kind && b.did === d.did && Boolean(b.other) === Boolean(d.other));
    if (!same.length) return [d];
    const fields = (d.fields ?? []).filter((f) => !same.some((b) => b.fields?.includes(f)));
    return fields.length ? [{ ...d, fields }] : [];
  });

/** It said yes to the owner, and the record is as it was. */
const doesNothing = (e: Pick<LockEntry, "result" | "readBack">): boolean => (e.result === "unclear" || e.result === "allowed") && e.readBack === "unchanged";

const DO: Record<string, string> = { GET: "read", HEAD: "read", POST: "use", PUT: "replace", PATCH: "edit", DELETE: "delete" };
type Said = Omit<LockEntry, "status"> & { status?: number | undefined };
const whoIs = (e: Said): string => `${/^[aeiou]/i.test(e.role) && !/^(us|uni)/i.test(e.role) ? "An" : "A"} ${e.role.replace(/_/g, " ")}`;
/** "read their own invoice with GET /invoices/{id}" */
function couldDo(e: Said): string {
  const { method } = splitAction(e.action);
  const { noun, tail } = partsOf(e.action);
  return e.op ? `${e.op === "get" ? "read" : e.op} their own document with ${e.action}` : e.target === "own" && !tail ? `${DO[method] ?? "use"} their own ${noun} with ${e.action}` : `use ${e.action}`;
}
/** "customer and amount", and no more than a few of them. */
const few = (all: string[]): string => {
  const fields = all.map((f) => f.replace(/^\[\]\.?|\[\]/g, ""));
  return listed(fields.length > 6 ? [...fields.slice(0, 5), `${fields.length - 5} more`] : fields);
};
/** What the answer they get now lacks, or has instead. */
const sayStill = (still: Still | undefined, e: Pick<LockEntry, "action" | "target">): string =>
  still?.how === "other" ? `something else in it${e.target === "own" ? `, and not that ${thingOf(e.action)}` : ""}`
  : still?.how === "partly" ? [...(still.missing.length ? [`no ${few(still.missing)} in it`] : []), ...(still.changed.length ? [`something else in ${few(still.changed)}`] : [])].join(", and ")
  : "";

/** "takes away another one of their notes and one of somebody else's invoices" */
function sayBeside(e: Said): string {
  const path = splitAction(e.action).path.split("/");
  const did = (which: "gone" | "changed", verb: string) => {
    const things = e.beside!.filter((d) => d.did === which).map((d) => {
      const [whose, kind] = [d.other ? "somebody else's" : "their", d.kind.replace(/_/g, " ")];
      const what = d.kind === ACCOUNT ? `${d.other ? whose : "their own"} account` : `${!d.other && path.includes(d.kind) ? "another one" : "one"} of ${whose} ${kind}`;
      return `${what}${d.fields?.length ? ` (${few(d.fields)})` : ""}`;
    });
    return things.length ? [`${verb} ${listed(things)}`] : [];
  };
  return [...did("gone", "takes away"), ...did("changed", "changes")].join(", and ");
}

function sayBroken(e: Said, removed = false, still?: Still): string {
  const [who, what] = [whoIs(e), couldDo(e)];
  if (!removed && (still?.how === "other" || still?.how === "partly")) return `${who} could ${what} before, and now it answers${e.status ? ` ${e.status}` : ""} with ${sayStill(still, e)}.`;
  if (!removed && still?.how === "some") return `${who} could ${what} before, and now not every one of them.`;
  if (!removed && e.beside?.length && e.result === "allowed" && !doesNothing(e)) return `${who} could ${what} before, and now that also ${sayBeside(e)}.`;
  if (!removed && e.result === "allowed" && !e.readBack) return `${who} could ${what} before, and now it answers${e.status ? ` ${e.status}` : ""} with nothing of theirs in it.`;
  if (!removed && doesNothing(e)) return `${who} could ${what} before, and now it answers${e.status ? ` ${e.status}` : ""} and nothing changes.`;
  return `${who} could ${what} before, and now can't${removed ? ": it isn't in the code any more" : e.status ? ` (${e.status})` : ""}.`;
}

/** What a fix that passed did to everybody else, and only what's true of it. */
export const sayOthers = (removed: string[] = []): string =>
  removed.length ? `${removed.join(" and ")} ${removed.length > 1 ? "were" : "was"} taken out, so nobody can use ${removed.length > 1 ? "them" : "it"} any more. Nothing else opened, and nothing else stopped working` : "Nothing else opened, and everybody can still get to their own things";

// ---------- Before and after, for the pull request ----------

export interface Row {
  /** "As user 1, DELETE /api/notes/{id} on user 2's note" */
  request: string;
  before: string;
  after: string;
}

const CHANGED: Partial<Record<NonNullable<Try["readBack"]>, string>> = { gone: "the record was gone", changed: "the record changed", unchanged: "nothing changed" };

function sayTry(t: Try | undefined, stuck: string[] = []): string {
  if (!t) return "not tried";
  if (t.result === "skipped") return "not tried";
  if (t.did) return t.did;
  const what = t.result === "allowed" && t.status === undefined && t.readBack ? "no answer" : t.result === "allowed" ? "allowed" : ["denied", "rejected", "other"].includes(t.result) ? "refused" : t.result === "error" ? "failed" : "no clear answer";
  const fields = t.result === "allowed" && stuck.length ? `, and ${listOf(stuck)} ${stuck.every((f) => t.stuck?.includes(f)) ? "stuck" : t.shows && !stuck.every((f) => t.shows!.includes(f)) ? "can't be seen in the answers any more" : "didn't stick"}` : "";
  const after = !fields && t.readBack && CHANGED[t.readBack] ? `, and ${CHANGED[t.readBack]}` : "";
  // A 200 with their own things in it, or none, isn't what people think of as refused.
  if (what === "refused" && t.status && t.status < 300) return `not shown any more: it answers ${t.status}, with ${t.reason === SAME_AS_NONE ? SAME_AS_NONE : "nothing of anybody else's in it"}`;
  return `${what}${t.status ? ` (${t.status})` : ""}${fields}${after}`;
}

/** The request that showed the hole, and the same one from whoever the record belongs to. */
export function rowsFor(found: Finding, before: RunResult, after: RunResult, again?: number[], owner?: string): Row[] {
  const e = [...found.entries].sort((a, b) => Number(a.pass !== "main") - Number(b.pass !== "main") || Number(a.role === "anonymous") - Number(b.role === "anonymous"))[0]!;
  const pick = (r: RunResult, want: (t: Try) => boolean, result?: string) => r.tries.find((t) => want(t) && t.result === result) ?? r.tries.find(want);
  const { noun } = partsOf(e.action);
  const rows: Row[] = [];
  const row = (request: string, want: (t: Try) => boolean, stuck: string[] = [], result = "allowed") => {
    const was = pick(before, want, result);
    if (was) rows.push({ request, before: sayTry(was, stuck), after: sayTry(pick(after, want), stuck) });
  };
  const the = pick(before, (t) => tryKey(t) === entryKey(e), e.result);
  const caller = !the || the.role === "anonymous" ? "Signed out" : `As ${the.caller}`;
  const whose = the?.targetOwner && the.targetOwner !== the.caller ? ` on ${e.op ? "a document" : `the ${noun}`} of ${the.targetOwner}` : "";
  const extra = e.stuck?.length ? (/^(removes$|half$|stops:)/.test(e.pass) ? ` without ${listOf(e.stuck)}` : ` with ${listOf(e.stuck)}${e.op ? "" : " added"}`) : e.pass === "extras" ? " with fields nobody named" : "";
  row(`${caller}, ${inline(e.action)}${whose}${extra}`, (t) => tryKey(t) === entryKey(e), e.op ? [] : (e.stuck ?? []), e.result);
  // The very same request, where there was one.
  const at = sentOf(found, before).findIndex((s) => s.key === entryKey(e));
  const status = again?.[at];
  if (rows[0] && status !== undefined) rows[0].after = `${status === 200 ? "allowed" : status === 403 ? "refused" : "no clear answer"} (${status})`;
  // The person it's meant for still has to get through.
  const theirs = (t: Try) => t.action === e.action && t.target === "own" && t.pass === "main" && t.role !== "anonymous";
  if (e.target !== "none") row(`The owner, ${inline(e.action)}${e.op ? "" : ` on their own ${noun}`}`, theirs);
  // A 200 says little about a read: was it still theirs?
  if (e.target !== "none" && owner !== undefined && pick(after, theirs, "allowed")?.result === "allowed" && /^(GET|HEAD) /.test(e.action)) rows.at(-1)!.after += `, with ${owner || "nothing of theirs in it"}`;
  return rows;
}
const listOf = (all: string[]): string => all.map(inline).join(" and ");
