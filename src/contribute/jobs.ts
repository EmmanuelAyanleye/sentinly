// Ideas about a project's own Firebase functions, tried in Docker beside its rules: what a record somebody
// may add does to other people, once a function has read it. It's a hole when that happened both times.
import { parse } from "yaml";
import type { Idea } from "../ai/ideas.js";
import type { Case, JobIdea, Shown } from "../firebase/backend.js";
import { codeIn } from "../firebase/code.js";
import { functionFolders } from "../firebase/project.js";
import { entryId, entryKey, type LockEntry } from "../lock/entries.js";
import type { RuleRef, Try } from "../run/results.js";
import type { Further, Tried } from "./ideas.js";
import type { Backend } from "./run.js";
import type { Tested } from "./test.js";

/** What's kept to try one again on a fix. */
export interface SavedJob {
  folder: string;
  idea: JobIdea;
  /** What its entry goes by. */
  key: string;
}

const placeOf = (collection: string): string => collection.split("/").map((p, i) => (i % 2 ? "{}" : p)).join("/");
const passOf = (i: JobIdea): string => `${i.tries === "fake" ? "fakes" : Object.keys(i.set ?? {}).length ? "breaks" : "stops"}:${i.run}`;
const namesOf = (i: JobIdea): string[] => (i.tries === "fake" ? Object.keys(i.add ?? {}) : [...(i.leave_out ?? []), ...Object.keys(i.set ?? {})]).sort();

/** The rule that takes such a record, from what the run on the rules saw: best the entry that says what it doesn't ask for. */
function ruleFor(idea: JobIdea, entries: LockEntry[]): { action: string; role: string; rule: RuleRef } | undefined {
  const adds = entries.filter((e) => e.op === "create" && e.result === "allowed" && e.role !== "anonymous" && e.rule && e.action.replace(/^\w+ \//, "").replace(/\{[^}]*\}/g, "{}") === placeOf(idea.collection));
  const e = adds.find((x) => x.pass === (idea.tries === "fake" ? "extras" : "half")) ?? adds[0];
  return e && { action: e.action, role: e.role, rule: e.rule! };
}

const list = (names: string[]): string => names.join(", ");
/** What came of it in a few words, for before and after a fix. */
const did = (c: Case, idea: JobIdea): string =>
  c.result === "shown" ? (idea.tries === "fake" ? `allowed, and ${idea.run} wrote it in somebody else's name` : `allowed, and ${idea.run} failed on it and did nothing for anybody else`) : c.result === "untested" ? "not tried" : c.refused ? "refused (403)" : `allowed, and nothing came of it: ${c.why.replace(/\.$/, "")}`;

/** One try, as a run on the rules would have it. Only what was shown is red. */
export function asResult(idea: JobIdea, c: Case, at: { action: string; role: string; target?: string; rule?: RuleRef }): { entry: LockEntry; try: Try } | undefined {
  if (c.result === "untested") return undefined;
  const [pass, stuck] = [passOf(idea), namesOf(idea)];
  const shown: Shown | undefined = c.result === "shown" ? c.shown : undefined;
  const refused = c.result === "nothing" && c.refused;
  const base = { action: at.action, role: at.role, target: "own", pass, result: refused ? ("denied" as const) : ("allowed" as const), status: refused ? 403 : 200, fields: [], leaks: [], stuck, op: "create" as const, ...(at.rule ? { rule: at.rule } : {}) };
  return {
    entry: { ...base, id: entryId(at.action, at.role, "own", pass), colour: shown ? "red" : "green", why: shown ? (idea.tries === "fake" ? `${idea.run} writes it in somebody else's name` : `${idea.run} fails on it: ${shown.error ?? ""}`) : "nothing came of it", verdict: "unreviewed", approved: false },
    try: { ...base, caller: "user 1", targetOwner: "user 1", request: { method: "POST", path: `/${idea.collection}/${shown?.bad.path.split("/").at(-1) ?? "new"}`, ...(shown ? { body: shown.bad.fields } : {}) }, did: did(c, idea), ...(shown ? { shown } : {}) },
  };
}

/** A run on the rules, with what the functions did beside it. */
export const withJobs = (t: Tested, more: Array<{ entry: LockEntry; try: Try }>): Tested => ({
  ...t,
  lock: { ...t.lock, entries: [...t.lock.entries, ...more.map((m) => m.entry)] },
  result: { ...t.result, tries: [...t.result.tries, ...more.map((m) => m.try)] },
});

/** Where a function is written, when that's in one place. */
export function writtenAt(files: Map<string, string>, folder: string, run: string): { file: string; line: number } | undefined {
  const name = run.split(/[-.]/).at(-1)!.replace(/\$/g, "\\$");
  const makes = new RegExp(`(?:exports\\.|\\b(?:const|let|var)\\s+|^\\s*)${name}\\s*[=:](?!=)|\\bfunction\\s+${name}\\s*\\(`);
  const found = [...files].filter(([file]) => folder === "." || file.startsWith(`${folder}/`)).flatMap(([file, text]) => text.split("\n").flatMap((l, i) => (makes.test(l) ? [{ file, line: i + 1 }] : [])));
  return found.length === 1 ? found[0] : undefined;
}

/** Every idea about a function, twice. Whatever goes wrong with that leaves the results as they were. */
export async function tryJobs(ideas: Idea[], first: Tested, second: Tested, files: string, backend: Backend | undefined, log: (l: string) => void): Promise<Further & { jobs: SavedJob[] }> {
  const tried: Tried[] = [];
  const told = (i: Idea, what: string, result: Tried["result"]) => tried.push({ why: i.why, ...(i.place ? { place: i.place } : {}), what, result });
  const folders = functionFolders(files);
  const code = codeIn(files);
  const rules = (parse(first.config) as { firebase?: { rules?: string } } | null)?.firebase?.rules ?? "firestore.rules";
  const todo = new Map<string, Array<{ from: Idea; idea: JobIdea; at: NonNullable<ReturnType<typeof ruleFor>> }>>();
  for (const from of ideas) {
    if (from.way.kind !== "job") {
      told(from, "Sentinly can't test this", "untested");
      continue;
    }
    const idea = from.way.job;
    const folder = folders.find((f) => f !== "." && from.place?.file.startsWith(`${f}/`)) ?? folders[0];
    const at = ruleFor(idea, second.lock.entries);
    if (!folder) told(from, "There's no folder with functions in it", "untested");
    else if (!backend) told(from, "Functions are only run with Docker", "untested");
    else if (!at) told(from, `No rule was seen to take a record in ${idea.collection}`, "untested");
    else todo.set(folder, [...(todo.get(folder) ?? []), { from, idea, at }]);
  }

  const [one, two] = [[] as Array<{ entry: LockEntry; try: Try }>, [] as Array<{ entry: LockEntry; try: Try }>];
  const jobs: SavedJob[] = [];
  for (const [folder, all] of todo) {
    log(`Trying ${all.length === 1 ? "1 idea" : `${all.length} ideas`} from reading the code: running the project's own functions inside Docker, twice`);
    let runs: Case[][];
    try {
      runs = await backend!({ rules, folder, ideas: all.map((a) => a.idea) });
    } catch (err) {
      const why = (err as Error).message.split("\n")[0]!;
      log(`The functions couldn't be run: ${why}`);
      for (const a of all) told(a.from, `The functions couldn't be run: ${why}`, "untested");
      continue;
    }
    for (const [i, { from, idea, at }] of all.entries()) {
      const [a, b] = [runs[0]![i]!, runs[1]![i]!];
      if (a.result === "untested" || b.result === "untested") {
        const why = [a, b].find((c) => c.result === "untested") as { why: string };
        told(from, why.why, "untested");
        continue;
      }
      const written = writtenAt(code, folder, idea.run);
      for (const c of [a, b]) if (c.result === "shown" && written) c.shown.at = written;
      const [x, y] = [asResult(idea, a, at)!, asResult(idea, b, at)!];
      const key = entryKey(x.entry);
      if (a.result === "shown" && b.result === "shown") {
        told(from, `Ran ${idea.run} on a record ${idea.tries === "fake" ? "with" : "without a usable"} ${list(namesOf(idea))}`, "shown");
        if (jobs.some((j) => j.key === key)) continue;
        jobs.push({ folder, idea, key });
      } else {
        told(from, a.result === "shown" || b.result === "shown" ? "It didn't happen every time" : (b as { why: string }).why, "nothing");
        if (a.result === b.result) continue;
      }
      one.push(x);
      two.push(y);
    }
  }
  return { first: withJobs(first, one), second: withJobs(second, two), tried, ideaKeys: new Set(one.map((x) => entryKey(x.entry))), jobs };
}

/** The same record and function once more, on changed code: what each of the two runs has for it. */
export async function againOn(job: SavedJob, was: LockEntry, rules: string, backend: Backend): Promise<{ runs: Array<{ entry: LockEntry; try: Try } | undefined>; why?: string }> {
  const cases = (await backend({ rules, folder: job.folder, ideas: [job.idea] })).map((run) => run[0]!);
  const lost = cases.find((c) => c.result === "untested") as { why: string } | undefined;
  return { runs: cases.map((c) => asResult(job.idea, c, was)), ...(lost ? { why: lost.why } : {}) };
}
