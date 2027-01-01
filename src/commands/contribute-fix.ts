// `sentinly contribute verify <n>` and `pr <n>`: after the developer changed the code, is that hole
// closed, and what to say about it. Neither one changes the repo or sends anything.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { findingOf, placesIn } from "../contribute/report.js";
import { sayGone, sayUnanswered } from "../copy/run.js";
import { pullText, pullTitle } from "../contribute/pull.js";
import { lookAt, withTests, type ContributeOptions } from "../contribute/run.js";
import { changedSince, ContributeError, printOf, repoAt, untracked } from "../contribute/source.js";
import { folderFor, readResults, readSaved, saveBeside } from "../contribute/store.js";
import type { Tested } from "../contribute/test.js";
import { clean } from "../contribute/text.js";
import { holeIn, judge, rowsFor, sayOthers, sentOf, type After, type Judged, type Row } from "../contribute/verify.js";
import { againOn, withJobs, type SavedJob } from "../contribute/jobs.js";
import { entryKey, gaveNoAnswer, type LockEntry } from "../lock/entries.js";
import { listed } from "../report/hints.js";
import type { RunResult } from "../run/engine.js";
import { plain } from "../said.js";
import { ME, version } from "../version.js";
import { proofOf, type ContributeOutcome } from "./contribute.js";

export interface VerifyOutcome extends Judged {
  n: number;
  repo: string;
  sentence: string;
  /** The hole is closed, and nothing else got worse. */
  passed: boolean;
  /** What the request that showed it got before, and gets now. */
  rows: Row[];
  tried: { actions: number; tries: number };
  /** New files Git doesn't have yet: they weren't part of this. */
  untracked: string[];
  /** The files that were tested. */
  print: string;
  exit: 0 | 1 | 2;
}

const savedAs = (n: number): string => `fixes/${n}.json`;

export async function runVerify(n: string, options: ContributeOptions = {}): Promise<VerifyOutcome> {
  const log = options.log ?? (() => {});
  const detail = options.detail ?? (() => {});
  const repo = repoAt(options.cwd ?? process.cwd());
  const folder = folderFor(repo, options.home ?? homedir());
  const last = readResults<ContributeOutcome>(folder);
  const report = findingOf(n, last, repo.name);
  const found = [...last!.holes, ...last!.unsettled, ...last!.looks].find((f) => f.n === report.n)!;
  const [entries, before] = [readSaved<LockEntry[][]>(folder, "runs/entries.json"), readSaved<RunResult>(folder, "runs/2.json")];
  const config = readText(join(folder, "sentinly.yml"));
  if (!entries || !before || config === undefined) throw new ContributeError(`The results of the last run aren't all there any more. Run this again on the code before your fix: ${ME} contribute`);

  const left = clean(untracked(repo.root));
  let print = "";
  const look = ({ files }: { files: string }) => {
    print = printOf(files);
    if (left.length) log(`${listed(left.slice(0, 3))}${left.length > 3 ? ` and ${left.length - 3} more` : ""} ${left.length > 1 ? "aren't" : "isn't"} in Git yet, so ${left.length > 1 ? "they aren't" : "it isn't"} part of what's tested. If your fix needs ${left.length > 1 ? "them" : "it"}, run git add first.`);
    if (print === last!.print) throw new ContributeError(`The code is the same as when finding ${report.n} was found, so there's no fix to check. Nothing was run.`);
  };
  const job = (readSaved<SavedJob[]>(folder, "runs/jobs.json") ?? []).find((j) => found.entries.some((e) => entryKey(e) === j.key));
  return withTests({ ...options, ...last!.how }, async ({ files, what, hooks, test, backend }) => {
    if (job && !backend) throw new ContributeError(`Finding ${report.n} is about what one of the project's functions does, and those are only run with Docker. Nothing was run.`);
    const sent = sentOf(found, before);
    const now = what.firebase ? () => undefined : placesIn(files, what.folder);
    // Its route was in the code before, and isn't now.
    const gone = (action: string) => !what.firebase && last!.reports.some((r) => r.action === action && r.place) && !now(action);
    const input = { config, yes: true, ...(sent.length ? { again: sent.map((s) => s.sent) } : {}) };
    const as = (t: Tested): After => ({ entries: t.lock.entries, tries: t.result.tries, ...(t.result.again ? { again: t.result.again } : {}) });

    log(`Trying finding ${report.n} again on the changed code, with everything else`);
    const rules = found.rule?.file ?? "firestore.rules";
    const again = job ? await againOn(job, found.entries.find((e) => entryKey(e) === job.key)!, rules, backend!) : undefined;
    if (again?.why) log(again.why);
    /** What the function did this time, beside what the rules did. */
    const beside = (t: Tested, run: number): Tested => {
      const more = again?.runs[run];
      return more ? withJobs(t, [more]) : t;
    };
    const first = beside(await test(input, { log: detail, detail, ...(hooks.ask ? { ask: hooks.ask } : {}) }), 0);
    let judged: Judged;
    let latest = first;
    if (holeIn(found, as(first), sent, gone) === "open") judged = { hole: "open", opened: [], broken: [], unsure: [], smaller: [] };
    else {
      log("Trying it all again on a fresh copy, to be sure");
      latest = beside(await test(input, { log: detail, detail }), 1);
      judged = judge(found, entries, [as(first), as(latest)], proofOf(first, latest), sent, gone);
    }
    // Whatever else opened or broke, nobody saw it.
    const stopped = first.result.gone ?? latest.result.gone;
    if (stopped) judged.unsure.push(sayGone(stopped));
    // Those that got none before the fix either aren't the fix's doing.
    const silent = new Set([...(before.unanswered ?? []).map((u) => u.action), ...entries.flat().filter(gaveNoAnswer).map((e) => e.action)]);
    const unanswered = [...(first.result.unanswered ?? []), ...(latest.result.unanswered ?? [])].filter((u) => !silent.has(u.action) && !(judged.hole !== "closed" && found.entries.some((e) => e.action === u.action)));
    judged.unsure.push(...new Set(unanswered.map((u) => `A request got no answer: ${sayUnanswered(u)}.`)));
    const passed = judged.hole === "closed" && !judged.opened.length && !judged.broken.length && !judged.unsure.length;
    const outcome: VerifyOutcome = {
      n: report.n,
      repo: plain(repo.name),
      sentence: report.sentence,
      passed,
      ...clean(judged),
      rows: clean(rowsFor(found, before, latest.result, sent.length ? latest.result.again : undefined, judged.owner)),
      tried: { actions: latest.result.actions.length, tries: latest.result.tries.filter((t) => t.result !== "skipped").length },
      untracked: left,
      print,
      exit: passed ? 0 : judged.hole === "untested" && !judged.opened.length && !judged.broken.length && !judged.unsure.length ? 2 : 1,
    };
    saveBeside(folder, savedAs(report.n), JSON.stringify(outcome, null, 2) + "\n");
    return outcome;
  }, look);
}

const readText = (path: string): string | undefined => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
};

const sayRows = (rows: Row[]): string[] => rows.flatMap((r) => [`  ${r.request.replace(/`/g, "")}`, `    before: ${r.before.replace(/`/g, "")}`, `    now:    ${r.after.replace(/`/g, "")}`]);

export function formatVerify(o: VerifyOutcome): string {
  const lines = [o.hole === "closed" ? `Finding ${o.n} is closed: ${o.sentence}` : o.hole === "open" ? `Finding ${o.n} is still open: ${o.sentence}` : `There's no telling whether finding ${o.n} is closed: ${o.sentence}`, "", ...sayRows(o.rows)];
  if (o.hole === "untested") lines.push("", "The request that showed it couldn't be sent again, or its answer doesn't show any more what it did. A field that's only left out of the answers can still be saved. Check that part yourself.");
  if (o.opened.length) lines.push("", `${o.opened.length === 1 ? "Something" : `${o.opened.length} things`} opened that ${o.opened.length === 1 ? "wasn't" : "weren't"} there before:`, ...o.opened.map((s) => `  - ${s}`));
  if (o.broken.length) lines.push("", `${o.broken.length === 1 ? "Something" : `${o.broken.length} things`} stopped working:`, ...o.broken.map((s) => `  - ${s}`));
  if (o.unsure.length) lines.push("", "Sentinly can't tell whether this still works, so it doesn't pass your fix:", ...o.unsure.map((s) => `  - ${s}`), ...(o.unsure.some((s) => /^A/.test(s)) ? ["  Try it yourself, as the one it belongs to."] : []));
  if (o.smaller.length) lines.push("", "New, and not a hole by itself:", ...o.smaller.map((s) => `  - ${s}`));
  if (o.passed) lines.push("", `Everything else was tried too, ${o.tried.actions} actions, twice. ${sayOthers(o.removed)}.`, `For the pull request's text: ${ME} contribute pr ${o.n}`);
  else if (o.exit === 1) lines.push("", `Change the fix and run this again: ${ME} contribute verify ${o.n}`);
  return lines.join("\n");
}

export interface PrOutcome {
  n: number;
  repo: string;
  title: string;
  text: string;
  /** What to know before opening it. */
  first: string[];
  file: string;
}

/** The pull request's text, once verify has passed on the code as it is now. Runs nothing and sends nothing. */
export function runPr(n: string, options: Pick<ContributeOptions, "cwd" | "home"> = {}): PrOutcome {
  const repo = repoAt(options.cwd ?? process.cwd());
  const folder = folderFor(repo, options.home ?? homedir());
  const last = readResults<ContributeOutcome>(folder);
  const report = findingOf(n, last, repo.name);
  const checked = readSaved<VerifyOutcome>(folder, savedAs(report.n));
  const verify = `${ME} contribute verify ${report.n}`;
  if (!checked) throw new ContributeError(`Your fix for finding ${report.n} hasn't been checked yet. Run this first: ${verify}`);
  if (checked.print !== lookAt(repo.root).print) throw new ContributeError(`The code has changed since your fix was checked. Check it again: ${verify}`);
  if (!checked.passed) throw new ContributeError(`The last check of your fix didn't pass, or couldn't tell. Change it and run this again: ${verify}`);

  const files = changedSince(repo.root, last!.commit);
  const text = clean(pullText({ draft: report.draft, mark: report.mark, rows: checked.rows, ...(files ? { files } : {}), tried: checked.tried, ...(checked.removed ? { removed: checked.removed } : {}), version: version(), commit: last!.commit, firebase: last!.firebase }));
  const title = clean(pullTitle(report.draft));
  const { rules } = last!;
  const template = rules.files.find((f) => /pull_request_template/i.test(f));
  const first = [
    ...(report.level === "small" ? [] : ["A pull request is public the moment you open it, and it shows how the hole works. Agree on the timing with the maintainer first. On GitHub they can also give you a private copy of the repo to fix it in."]),
    "Add a sentence on how your fix works. Sentinly only knows what it does.",
    ...(template ? [`The project has its own form for this: ${template}. Put this in it.`] : []),
    ...(rules.noAi ? [`AI is off for this project, because of a line in its files: "${rules.noAi.text}" (${rules.noAi.file} line ${rules.noAi.line}). There's no AI in this text.`] : []),
    ...rules.lines.filter((l) => l.about === "first").map((l) => `It asks: "${l.text}" (${l.file} line ${l.line})`),
    ...(files && files.length > 5 ? [`${files.length} files are different from the commit where it was found. Leave out what isn't part of the fix.`] : []),
  ];
  const file = join(folder, "fixes", `${report.n}.md`);
  saveBeside(folder, `fixes/${report.n}.md`, `# ${title}\n\n${text}\n`);
  return { n: report.n, repo: plain(repo.name), title, text, first, file };
}

export function formatPr(o: PrOutcome): string {
  const line = (title: string) => `--- ${title} ${"-".repeat(Math.max(3, 60 - title.length))}`;
  return [line("Before you open it"), ...o.first.map((f) => `- ${f}`), "", line("Title"), o.title, "", line("Text"), o.text, "", line("End"), `It's also in ${o.file}`, "Nothing was sent to anyone."].join("\n");
}
