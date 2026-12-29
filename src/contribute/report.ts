// From what was proved to something a developer can send: each finding with its draft, whether somebody
// reported it already, and where it goes.
import { join } from "node:path";
import { sourcesIn } from "../commands/init.js";
import { readApp } from "../copy/routes.js";
import { shapeOf } from "../actions/types.js";
import { entryKey, tryKey } from "../lock/entries.js";
import type { RunResult } from "../run/engine.js";
import { ME, version } from "../version.js";
import { plain } from "../said.js";
import { draftBoxes, draftText, inWords, isHarmless, makeDraft, type Draft, type Place } from "./draft.js";
import { isTaken, sayReport, type Looked, type Mark } from "./github.js";
import type { Finding, Proof } from "./prove.js";
import { promptFor } from "./pull.js";
import type { ProjectRules } from "./rules.js";
import { ContributeError, type Repo, type Step } from "./source.js";
import { apiSteps, ruleSteps } from "./steps.js";
import { isUnsure } from "./unsure.js";
import { rewritten, whereTo, type Where } from "./where.js";

export interface Reportable {
  n: number;
  /** hole: proved. judge: proved, and it could be on purpose. small: not a way in. */
  level: "hole" | "judge" | "small";
  sentence: string;
  action: string;
  /** Where to look in the code. */
  place?: Place;
  mark: Mark;
  where: Where;
  draft: Draft;
  /** The draft in one piece. */
  text: string;
  /** Only the code that reads the record can say if it's a hole. */
  unsure?: boolean;
  /** For GitHub's private form. */
  boxes?: Array<{ box: string; text: string }>;
  /** For the developer's own coding agent. Not when the project doesn't take AI help. */
  prompt?: string;
}

/** Which file and line a route is written on. Read from the code, so it's only as good as that. */
export function placesIn(files: string, folder: string): (action: string) => Place | undefined {
  const sources = sourcesIn(join(files, folder));
  const places = new Map<string, Place | undefined>();
  for (const r of readApp(sources).routes) {
    const key = shapeOf(r.method, r.path);
    const place = { file: folder === "." ? r.file : `${folder}/${r.file}`, line: sources.get(r.file)!.slice(0, r.at).split("\n").length };
    // Written twice, there's no telling which one answered.
    places.set(key, places.has(key) ? undefined : place);
  }
  return (action) => {
    const space = action.indexOf(" ");
    return places.get(shapeOf(action.slice(0, space), action.slice(space + 1)));
  };
}

const FLAGS = / --(no-audit|no-fund|frozen-lockfile|no-frozen-lockfile)\b/g;
/** The same steps for a person: npm ci, in the folder it's for. */
export const installFor = (steps: Step[]): string[] => steps.map((s) => (s.folder === "." ? s.tries[0]!.replace(FLAGS, "") : `(cd ${/^[\w./-]+$/.test(s.folder) ? s.folder : `'${s.folder.replace(/'/g, "'\\''")}'`} && ${s.tries[0]!.replace(FLAGS, "")})`));

export interface ReportInput {
  repo: Repo;
  proof: Proof;
  config: string;
  result: RunResult;
  /** Another run, and which entries are from that one: their requests are about its records. */
  also?: { config: string; result: RunResult; keys: Set<string> };
  /** What an AI had the idea for, and which one. */
  ideas?: { by: string; keys: Set<string> };
  firebase: boolean;
  rules: ProjectRules;
  looked?: Looked;
  install: string[];
  placeOf: (action: string) => Place | undefined;
}

export function reportOn(input: ReportInput): Reportable[] {
  const { repo, proof, looked, rules } = input;
  const roles = input.result.roles.filter((r) => r !== "anonymous");
  const one = (f: Finding, level: Reportable["level"]): Reportable => {
    // The plainest way it was seen: no odd spelling, by an ordinary account.
    const e = [...f.entries].sort((a, b) => Number(a.pass !== "main") - Number(b.pass !== "main") || Number(a.role === "anonymous") - Number(b.role === "anonymous"))[0]!;
    const { config, result } = input.also?.keys.has(entryKey(e)) ? input.also : input;
    const finding = { ...f, entries: [e, ...f.entries.filter((x) => x !== e)] };
    const same = result.tries.filter((t) => tryKey(t) === entryKey(e));
    const found = same.find((t) => t.result === e.result && t.answer !== undefined) ?? same.find((t) => t.result === e.result) ?? same[0];
    const place = f.rule ? { file: f.rule.file, line: f.rule.line } : input.placeOf(f.action);
    const steps = input.firebase ? ruleSteps({ entry: e, found, install: input.install }, f.rule?.file ?? "its firestore.rules") : apiSteps({ config, result, entry: e, found, install: input.install });
    const draft = makeDraft({ finding, found, steps, ...(place && !f.rule ? { place } : {}), commit: repo.commit, changed: repo.changed, version: version(), roles, sure: level, ...(input.ideas?.keys.has(entryKey(e)) ? { idea: input.ideas.by } : {}) });
    const text = draftText(draft);
    const where = whereTo({ ...(repo.github ? { github: repo.github } : {}), harmless: level === "small" && isHarmless(f.entries), rules, ...(looked ? { looked } : {}), draft: { title: draft.title, text } });
    return { n: f.n, level, sentence: f.sentence, action: f.action, ...(isUnsure(f) ? { unsure: true } : {}), ...(place ? { place } : {}), mark: looked?.marks.get(f.n) ?? { state: "unchecked", reports: [] }, where, draft, text, ...(where.kind === "form" ? { boxes: draftBoxes(draft) } : {}), ...(rules.noAi ? {} : { prompt: promptFor(f.n, draft) }) };
  };
  return [...proof.holes.map((f) => one(f, "hole")), ...proof.unsettled.map((f) => one(f, "judge")), ...proof.looks.map((f) => one(f, "small"))];
}

/** The same finding with its draft in an AI's words. */
export function reworded(r: Reportable, words: Pick<Draft, "wrong" | "matters" | "fix">, ai: string): Reportable {
  const draft = inWords(r.draft, words, ai);
  const text = draftText(draft);
  return { ...r, draft, text, where: rewritten(r.where, text), ...(r.boxes ? { boxes: draftBoxes(draft) } : {}), ...(r.prompt ? { prompt: promptFor(r.n, draft) } : {}) };
}

/** A finding of the last run, by its number. */
export function findingOf(n: string, last: { reports: Reportable[] } | undefined, repo: string): Reportable {
  if (!last) throw new ContributeError(`There are no results for ${plain(repo)} yet. Run this first: ${ME} contribute`);
  const report = last.reports.find((r) => String(r.n) === n.trim());
  if (!report) throw new ContributeError(`There's no finding ${plain(n)}. ${last.reports.length ? `The last run here has ${last.reports.length === 1 ? "one: 1" : `1 to ${last.reports.length}`}.` : "The last run here found nothing."}`);
  return report;
}

/** The mark in a few words, and what to do about it: like the summary's lines. */
export function sayMark(mark: Mark): [string, string] {
  const first = mark.reports[0];
  if (mark.state === "reported" && first) return isTaken(mark) ? [`already in ${sayReport(first)}`, "skipped"] : [`already in ${sayReport(first)}`, "it still happens here, so read it before you report"];
  if (mark.state === "related" && first) return [`related to ${sayReport(first)}`, "read it before you report"];
  if (mark.state === "none") return ["no match found", "draft ready"];
  return ["duplicates not checked", "draft ready, search the project's issues first"];
}
