// From an AI's ideas to what a test shows. The ideas only add things to try: what the run without them
// found stays as it was, and something new counts when Sentinly's own rules call it red, both times.
import { parse, stringify } from "yaml";
import type { Idea } from "../ai/ideas.js";
import { shapeOf } from "../actions/types.js";
import { entryKey, tryKey, type LockEntry } from "../lock/entries.js";
import { PRIVILEGED } from "../run/passes.js";
import type { Tested } from "./test.js";

export interface Tried {
  why: string;
  place?: { file: string; line: number };
  /** What was tried, in words. */
  what: string;
  /** The action it gave a body for. */
  action?: string;
  /** shown: a test showed something, twice. nothing: it was tried, and nothing came of it. untested: it couldn't be. */
  result: "shown" | "nothing" | "untested";
}

interface Written {
  actions?: { extra?: string[]; bodies?: Record<string, unknown>; unsure?: string[]; ignore?: string[] } & Record<string, unknown>;
  extra_fields?: string[];
}
const shape = (action: string): string => shapeOf(action.slice(0, action.indexOf(" ")), action.slice(action.indexOf(" ") + 1));

/** The sentinly.yml with these ideas in it, and which of them made it in. */
export function withIdeas(config: string, ideas: Idea[], tried: string[]): { config: string; used: Set<Idea> } {
  const c = (parse(config) ?? {}) as Written;
  const actions = { ...c.actions, extra: [...(c.actions?.extra ?? [])], bodies: { ...c.actions?.bodies }, unsure: [...(c.actions?.unsure ?? [])] };
  const known = new Set([...tried, ...actions.extra, ...(actions.ignore ?? [])].map(shape));
  const fields = new Set(c.extra_fields ?? []);
  const used = new Set<Idea>();
  for (const idea of ideas) {
    const { way } = idea;
    if (way.kind === "field") {
      const more = way.fields.filter((f) => !fields.has(f));
      if (!more.length) continue;
      for (const f of more) fields.add(f);
    } else if (way.kind === "body") {
      // Only for one that had none. Another body for what was tried already could hide what that showed.
      const at = actions.unsure.findIndex((a) => shape(a) === shape(way.action));
      if (at < 0) continue;
      const [action] = actions.unsure.splice(at, 1);
      actions.extra.push(action!);
      actions.bodies[action!] = way.body;
    } else if (way.kind === "route") {
      if (known.has(shape(way.action)) || actions.unsure.some((a) => shape(a) === shape(way.action))) continue;
      actions.extra.push(way.action);
      known.add(shape(way.action));
    } else continue;
    used.add(idea);
  }
  if (!used.size) return { config, used };
  return { config: stringify({ ...c, actions, ...(fields.size ? { extra_fields: [...fields] } : {}) }, { lineWidth: 0 }), used };
}

/** Is this entry something only the idea made it try? */
function isFrom(e: LockEntry, { way }: Idea): boolean {
  if (way.kind === "field") return e.pass === "extra_fields" && way.fields.some((f) => e.stuck?.includes(f));
  return (way.kind === "body" || way.kind === "route") && shape(e.action) === shape(way.action);
}

/** Fields an AI named that don't say by their name that they're for the app to decide. */
export const doubtful = (ideas: Iterable<Idea>): Set<string> => new Set([...ideas].flatMap(({ way }) => (way.kind === "field" ? way.fields.filter((f) => !PRIVILEGED.test(f)) : [])));

/** Beside a field that's surely the app's to decide, one that may be anybody's only muddles what's said. */
const plainly = (e: LockEntry, doubts: Set<string>): LockEntry => {
  const sure = e.stuck?.filter((f) => !doubts.has(f)) ?? [];
  return sure.length && sure.length < e.stuck!.length ? { ...e, stuck: sure, why: e.why.replace(/(extra field stuck: )[^;]*/, `$1${sure.join(", ")}`) } : e;
};

/** What a run with ideas in it found red that the run without them couldn't have. */
export function newWith(entries: LockEntry[], ideas: Iterable<Idea>, before: LockEntry[]): Set<string> {
  const all = [...ideas];
  const was = new Map(before.filter((e) => e.colour === "red").map((e) => [entryKey(e), e.stuck ?? []]));
  return new Set(entries.filter((e) => e.colour === "red" && all.some((i) => isFrom(e, i)) && (!was.has(entryKey(e)) || e.stuck?.some((f) => !was.get(entryKey(e))!.includes(f)))).map(entryKey));
}

/** Only the ideas that showed something. What came of nothing has no place in the file a fix is checked with. */
function thatShowed(ideas: Iterable<Idea>, entries: LockEntry[]): Idea[] {
  return [...ideas].flatMap((i): Idea[] => {
    const mine = entries.filter((e) => isFrom(e, i));
    if (!mine.length) return [];
    return i.way.kind === "field" ? [{ ...i, way: { kind: "field", fields: i.way.fields.filter((f) => mine.some((e) => e.stuck!.includes(f))) } }] : [i];
  });
}

/** The run without ideas, with only what's new from the one with them. */
function together(base: Tested, more: Tested, keys: Set<string>, ideas: Iterable<Idea>): Tested {
  const [plain, added] = [base.lock.entries.filter((e) => !keys.has(entryKey(e))), more.lock.entries.filter((e) => keys.has(entryKey(e)))];
  const tries = [...base.result.tries.filter((t) => !keys.has(tryKey(t))), ...more.result.tries.filter((t) => keys.has(tryKey(t)))];
  // The guesses in it are from the run with them: what an idea opened may be for everybody.
  const guesses = (parse(more.config) as { assumptions?: unknown } | null)?.assumptions;
  const showed = withIdeas(base.config, thatShowed(ideas, added), base.result.actions).config;
  const same = new Set(added.map((e) => e.action));
  return {
    ...base,
    config: guesses ? stringify({ ...(parse(showed) as object), assumptions: guesses }, { lineWidth: 0 }) : showed,
    lock: { ...base.lock, entries: [...plain, ...added] },
    result: { ...base.result, tries, actions: [...new Set([...base.result.actions, ...same])], skipped: base.result.skipped.filter((x) => !same.has(x.action)) },
    assumptions: more.assumptions,
  };
}

/** What became of each idea. */
function outcomeOf(idea: Idea, used: boolean, last: Tested | undefined, held: Set<string>): Tried {
  const { way, why, place } = idea;
  const tell = (what: string, result: Tried["result"]): Tried => ({ why, ...(place ? { place } : {}), what, result, ...(way.kind === "body" ? { action: way.action } : {}) });
  if (way.kind === "read" || way.kind === "job") return tell("Sentinly can't test this", "untested");
  if (!used) return tell("It was tried already, or Sentinly can't try it", "untested");
  const what = way.kind === "field" ? `Sent ${way.fields.join(", ")} along` : `Tried ${way.action}${way.kind === "body" ? " with a body from the AI" : ""}`;
  if (!last) return tell(`${what}, and the test didn't get through`, "untested");
  const mine = last.lock.entries.filter((e) => (way.kind === "field" ? e.pass === "extra_fields" : isFrom(e, idea)));
  if (!mine.some((e) => e.result !== "skipped" && (way.kind === "field" || !["rejected", "error"].includes(e.result) || e.status === 403) && e.status !== 404 && e.status !== 405)) return tell(`${what}, and the app didn't take it`, "untested");
  return tell(what, mine.some((e) => isFrom(e, idea) && held.has(entryKey(e))) ? "shown" : "nothing");
}

export interface Further {
  first: Tested;
  second: Tested;
  tried: Tried[];
  /** Entries an AI had the idea for. */
  ideaKeys?: Set<string>;
  /** The run that what's new is from, and which entries those are. */
  also?: { tested: Tested; keys: Set<string>; doubts: Set<string> };
}

/** Try the ideas, twice when the first time shows something. A run that fails with them takes nothing away. */
export async function tryIdeas(ideas: Idea[], first: Tested, second: Tested, test: (config: string) => Promise<Tested>, log: (l: string) => void): Promise<Further> {
  const { config, used } = withIdeas(first.config, ideas, [...first.result.actions, ...first.result.skipped.map((x) => x.action)]);
  const as = { first, second };
  const done = (last?: Tested, keys = new Set<string>()): Tried[] => ideas.map((i) => outcomeOf(i, used.has(i), last, keys));
  if (!used.size) return { ...as, tried: done() };
  log(`Trying ${used.size === 1 ? "1 idea" : `${used.size} ideas`} from reading the code`);
  try {
    const doubts = doubtful(used);
    const [third, before] = [await test(config), [...first.lock.entries, ...second.lock.entries]];
    const plain = (t: Tested): Tested => ({ ...t, lock: { ...t.lock, entries: t.lock.entries.map((e) => plainly(e, doubts)) } });
    const keys = newWith(plain(third).lock.entries, used, before);
    if (!keys.size) return { ...as, tried: done(third) };
    log("One of them showed something. Trying it again on a fresh copy, to be sure");
    const fourth = await test(config);
    const now = new Set(plain(fourth).lock.entries.filter((e) => e.colour === "red").map(entryKey));
    const [a, b] = [plain(third), plain(fourth)];
    return { first: together(first, a, keys, used), second: together(second, b, keys, used), tried: done(fourth, new Set([...keys].filter((k) => now.has(k)))), ideaKeys: keys, also: { tested: b, keys, doubts } };
  } catch (err) {
    log(`The ideas couldn't be tested: ${(err as Error).message.split("\n")[0]}`);
    return { ...as, tried: done().map((t) => ({ ...t, result: "untested" as const })) };
  }
}
