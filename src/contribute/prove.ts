// From two runs, each on a fresh copy, to what counts: something only does when it happened both times.
import type { Assumption } from "../config/assumptions.js";
import { ANY_WEBSITE, gaveNoAnswer, type LockEntry } from "../lock/entries.js";
import { groupFindings } from "../report/findings.js";
import { hint, ruleSentence, sentence } from "../report/hints.js";
import { PRIVATE_FIELD } from "../firebase/guess.js";
import type { RuleRef } from "../run/results.js";

export interface Finding {
  /** 1, 2, 3: what the developer calls it. Holes first, then what could be on purpose, then the smaller things. */
  n: number;
  sentence: string;
  /** What to do about it, in a line. */
  hint: string;
  action: string;
  rule?: RuleRef;
  /** Everything that showed it, both times. */
  entries: LockEntry[];
}

export interface Proof {
  /** Somebody can do what they shouldn't, both times. */
  holes: Finding[];
  /** Worth knowing, but not a way in. */
  looks: Finding[];
  /** They happened both times, but whether that's wrong rests on something Sentinly isn't sure of: what `about` is. */
  unsettled: Array<Finding & { about: string; kind: Assumption["kind"] | "field" }>;
  /** What looked like a hole, and didn't happen every time. */
  dropped: string[];
}

const say = (list: LockEntry[]): string => (list[0]!.op ? ruleSentence(list).replace(/\byour (rules|app)\b/g, "the $1") : sentence(list[0]!));

/** What went wrong, by the check that's missing. Two of these in one action are two things to fix. */
function familyOf(e: LockEntry): string {
  if (e.pass.startsWith("variant:")) return "variant";
  return e.stuck?.length ? "stuck" : "access";
}

/** The same thing seen several ways is one finding: by the rule that let it through, or by the action. */
function groups(entries: LockEntry[]): LockEntry[][] {
  const byAction = new Map<string, LockEntry[]>();
  for (const list of groupFindings(entries)) {
    const e = list[0]!;
    // A rule is one thing to fix, and so is something wrong with the whole app.
    const own = e.op || new Set(list.map((x) => x.action)).size > 1 || e.pass.startsWith("broken_token");
    const key = own ? `own ${e.id}` : `${e.action}\n${e.colour}\n${familyOf(e)}`;
    byAction.set(key, [...(byAction.get(key) ?? []), ...list]);
  }
  // Another spelling of a request that already gets through isn't a hole of its own.
  for (const [key, list] of byAction) {
    const plain = key.endsWith("\nvariant") ? byAction.get(key.replace(/variant$/, "access")) : undefined;
    if (!plain) continue;
    plain.push(...list);
    byAction.delete(key);
  }
  return [...byAction.values()];
}

const isFlaky = (e: LockEntry): boolean => Boolean(e.flaky) || e.why.startsWith("flaky: ");
/** The same hole, however it was seen. */
const sameThing = (e: LockEntry): string => (e.op ? `${e.rule?.file}:${e.rule?.line}:${e.action}` : `${e.action}\n${familyOf(e)}`);

/**
 * @param fields Fields an AI named, which may be fine for anybody to set.
 * @param byToken The app is signed in to with a token its own page adds. A browser sends cookies along for any website, and not that.
 */
export function prove(first: LockEntry[], second: LockEntry[], assumptions: Assumption[] = [], byToken = false, fields: Set<string> = new Set()): Proof {
  if (byToken) {
    const harmless = (e: LockEntry): LockEntry => (e.colour === "red" && e.why === ANY_WEBSITE ? { ...e, colour: "yellow", why: "any website may read its answers, for someone who has the token" } : e);
    [first, second] = [first.map(harmless), second.map(harmless)];
  }
  const before = new Map(first.map((e) => [e.id, e]));
  const again = (e: LockEntry): boolean => {
    const was = before.get(e.id);
    return was !== undefined && was.colour === e.colour && was.result === e.result && !isFlaky(was) && !isFlaky(e);
  };
  const proof: Proof = { holes: [], looks: [], unsettled: [], dropped: [] };
  const doubts = assumptions.filter((a) => a.by === "guess" && a.confidence === "low" && a.risky > 0);
  const finding = (list: LockEntry[]): Finding => ({ n: 0, sentence: say(list), hint: hint(list[0]!), action: list[0]!.action, ...(list[0]!.rule ? { rule: list[0]!.rule } : {}), entries: list });

  const red = second.filter((e) => e.colour === "red" && again(e));
  const lists = red.filter(isOpenList);
  for (const list of groups(red)) {
    // Every way it was seen has to rest on the guess: one that doesn't is enough by itself.
    const about = list.map((e) => doubts.find((d) => restsOn(e, d)));
    const shown = list.every((e) => isListed(e, lists));
    if (about.every(Boolean)) proof.unsettled.push({ ...finding(list), about: about[0]!.about, kind: about[0]!.kind });
    else if (list.every((e) => e.pass === "extra_fields" && e.stuck?.length && e.stuck.every((f) => fields.has(f)))) proof.unsettled.push({ ...finding(list), about: [...new Set(list.flatMap((e) => e.stuck!))].join(" and "), kind: "field" });
    else if (shown) proof.unsettled.push({ ...finding(list), about: list[0]!.action, kind: "shared" });
    else proof.holes.push(finding(list));
  }
  // What the rules alone couldn't tell, like whether a field nobody named does harm, one of the project's functions has shown.
  const told = new Set(red.flatMap((e) => (e.pass.startsWith("fakes:") ? [`${sameThing(e)}\nextras`] : /^(stops|breaks):/.test(e.pass) ? [`${sameThing(e)}\nhalf`] : [])));
  proof.looks = groups(second.filter((e) => e.colour === "yellow" && !gaveNoAnswer(e) && again(e) && !told.has(`${sameThing(e)}\n${e.pass}`))).map(finding);

  [...proof.holes, ...proof.unsettled, ...proof.looks].forEach((f, i) => (f.n = i + 1));

  // What only some of the tries saw. Part of a hole that held up isn't news.
  const held = new Set(red.map(sameThing));
  const once = new Map([...first, ...second].filter((e) => (e.colour === "red" || isFlaky(e)) && !held.has(sameThing(e))).map((e) => [e.id, e]));
  proof.dropped = groups([...once.values()].map((e) => ({ ...e, colour: "red" as const }))).map(say);
  return proof;
}

/** Is this only wrong if the guess is right: that an action isn't for everybody, or that a role isn't staff? */
function restsOn(e: LockEntry, guess: Assumption): boolean {
  if (guess.decided) return false;
  if (guess.kind === "role") return guess.about === e.role && e.target.startsWith("other") && !e.stuck?.length;
  return guess.about === e.action && !e.stuck?.length && (guess.kind === "public" || e.role !== "anonymous");
}

const isRead = (e: LockEntry): boolean => /^(GET|HEAD) /.test(e.action) && !e.op && e.role !== "anonymous" && e.role !== "broken_token" && !e.stuck?.length;
/** Nothing in it that people keep to themselves, going by the fields' names. */
const isOrdinary = (e: LockEntry): boolean => !e.exposed?.length && !(e.theirs ?? []).some((f) => PRIVATE_FIELD.test(f.field.split(".").at(-1) ?? ""));

/** The app's own list, giving everybody's records to an ordinary user. */
const isOpenList = (e: LockEntry): boolean => isRead(e) && !e.action.includes("{") && e.leaks.length > 0 && isOrdinary(e);

/**
 * Does the app itself put this in front of everyone signed in: is it such a list, or one record out of
 * it? An open lobby does that on purpose. So does a list somebody forgot to close, so a person has to judge.
 */
function isListed(e: LockEntry, lists: LockEntry[]): boolean {
  if (!isRead(e) || !isOrdinary(e)) return false;
  return lists.some((l) => l.role === e.role && (l.action === e.action || (e.action.startsWith(`${l.action}/{`) && e.action.indexOf("}") === e.action.length - 1)));
}
