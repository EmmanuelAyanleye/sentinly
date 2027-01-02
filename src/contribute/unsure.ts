// What a run can't vouch for. Finding nothing in what couldn't be tried isn't the same as finding it clean.
import { thingOf } from "../report/hints.js";
import { ANY_PAGE, SAME_PAGE, TOO_DEEP } from "../run/answers.js";
import type { RunResult } from "../run/engine.js";
import { withoutTheirId } from "../run/results.js";
import type { Finding } from "./prove.js";

export interface Untried {
  action: string;
  why: string;
}

/** Left out on purpose, in every app: there's nothing in these to be unsure about. */
const ROUTINE = /^(Sentinly's own |would sign the test account out)/;
/** What to write in a sentinly.yml, which is no use for somebody else's project. */
const withoutAdvice = (reason: string): string => reason.split(/(?<=\.)\s+/).filter((s) => !/actions\.|sentinly\.yml|\bdoctor\b|\bresources\b|\breset\b/.test(s)).join(" ").replace(/\.$/, "") || "it couldn't be tried";

type Tried = RunResult["tries"][number];
const statuses = (tries: Tried[]): string => [...new Set(tries.flatMap((t) => t.status ?? []))].join(" and ");
/** The record an action is about: "note" for POST /api/notes/{id}/sticker. */
const recordOf = (action: string): string => thingOf(action.replace(/\}[^}]*$/, "}"));

/** A page of the app itself, or a way to another one. There's nobody's record in it, so there's nothing to get through to. */
const justAPage = (t: Tried): boolean => /^GET [^{]*$/.test(t.action) && (t.reason === SAME_PAGE || (t.result === "other" && t.status !== undefined && t.status < 400));

/** Why nobody got through, from what the app said to those it should have let in. */
function whyNobody(action: string, tries: Tried[]): string {
  const all = (...results: string[]) => tries.every((t) => results.includes(t.result));
  const own = tries.some((t) => t.target === "own") ? `on their own ${recordOf(action)}` : "";
  const theirs = own && `, also ${own}`;
  const status = statuses(tries);
  if (all("skipped") || !status) return withoutAdvice(tries.find((t) => t.reason)?.reason ?? "");
  if (all("denied")) return `everybody was refused (${status})${theirs}`;
  const deep = tries.find((t) => t.notes?.includes(TOO_DEEP));
  if (deep) return deep.reason!;
  if (all("unclear")) return tries.some((t) => t.notes?.includes(ANY_PAGE)) ? `everybody got a page (${status}), and it may be the one any address gets` : `the app answered ${status} to everybody and nothing changed${own && `, not even ${own}`}`;
  return `the app answered ${status} to everybody${theirs}, so Sentinly may not know what it expects`;
}

/** Actions nobody Sentinly signed in as got through, the owner included. Whoever else gets in there, this run can't tell. */
export function untriedIn(result: Pick<RunResult, "skipped" | "tries">): Untried[] {
  const out = new Map(result.skipped.filter((s) => !ROUTINE.test(s.reason)).map((s) => [s.action, withoutAdvice(s.reason)]));
  // Only the plain tries: a 200 to one with extra fields in it says nothing about whether it worked.
  const through = new Set(result.tries.filter((t) => t.pass === "main" && t.result === "allowed").map((t) => t.action));
  const tried = new Map<string, Tried[]>();
  for (const t of result.tries) {
    // Rules are read as well as tried: whatever they refuse, they refuse.
    if (t.op || t.pass !== "main" || through.has(t.action) || ["anonymous", "broken_token"].includes(t.role)) continue;
    tried.set(t.action, [...(tried.get(t.action) ?? []), t]);
  }
  for (const [action, tries] of tried) {
    const mine = tries.filter((t) => ["own", "none"].includes(t.target));
    // Tried on others' records alone: then it's what the owner got when they were asked.
    if (!mine.length && tries.some((t) => t.ownerStatus !== undefined && t.ownerStatus < 300)) continue;
    const asked = mine.length ? mine : tries;
    if (asked.every(justAPage) || (asked.every((t) => t.result === "skipped") && asked.some((t) => ROUTINE.test(t.reason ?? "")))) continue;
    out.set(action, whyNobody(action, asked));
  }
  for (const action of withoutTheirId(result.tries)) if (!out.has(action)) out.set(action, "nobody was tried on somebody else's record, as Sentinly couldn't find out which ID is whose");
  return [...out].map(([action, why]) => ({ action, why })).sort((a, b) => (a.action < b.action ? -1 : 1));
}

/** Things the rules let through where only the code that reads the record can say if that's a hole. */
export const isUnsure = (f: Pick<Finding, "entries">): boolean => f.entries.some((e) => /(^|; )unsure: /.test(e.why));
