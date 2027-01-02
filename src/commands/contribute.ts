// `sentinly contribute`: find access holes in somebody else's project, on a clone of it. Runs their
// code, so it says so and asks, keeps it inside Docker, and only counts what happened twice.
import { homedir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { Ai } from "../ai/ask.js";
import { API_SHAPE, API_WAYS, ideasFor, JOB_SHAPE, JOB_WAYS } from "../ai/ideas.js";
import { aiFrom } from "../ai/settings.js";
import { adviceOn, howToStart } from "../ai/setup.js";
import { shareable } from "../ai/share.js";
import { clearer } from "../ai/write.js";
import { copyLimits, sayUnanswered } from "../copy/run.js";
import { prove, type Proof } from "../contribute/prove.js";
import { lookOnGitHub, sayReport, isTaken, type GitHubOptions, type Looked } from "../contribute/github.js";
import { tryIdeas, type Further, type Tried } from "../contribute/ideas.js";
import { tryJobs, type SavedJob } from "../contribute/jobs.js";
import { findingOf, installFor, placesIn, reportOn, reworded, sayMark, type Reportable } from "../contribute/report.js";
import { readRules, sayRules, type ProjectRules } from "../contribute/rules.js";
import { forContribute, lookAt, withTests, type ContributeOptions, type Ready } from "../contribute/run.js";
import { ContributeError, NotStartedError, printOf, repoAt, stepsFor, type Repo } from "../contribute/source.js";
import { folderFor, readResults, RESULTS, saveBeside, saveResults } from "../contribute/store.js";
import type { Tested } from "../contribute/test.js";
import { clean } from "../contribute/text.js";
import { firstAccountIn, isUnsure, untriedIn, type FirstAccount, type Untried } from "../contribute/unsure.js";
import { functionFolders } from "../firebase/project.js";
import { plain } from "../said.js";
import { sayNothingShown } from "../report/findings.js";
import { listed } from "../report/hints.js";
import { ME } from "../version.js";

export { ContributeError, forContribute, type ContributeOptions };

export interface ContributeOutcome extends Proof {
  repo: string;
  commit: string;
  /** What was tested has changes nobody committed. */
  changed: boolean;
  docker: boolean;
  /** Its Firestore rules were tested, not an API. */
  firebase: boolean;
  tried: { actions: number; roles: string[]; tries: number };
  /** What nobody got through, and why. There may be a hole in it. */
  untried: Untried[];
  /** The app stopped answering before a run was over, and at which request. */
  gone?: string;
  /** Nothing in the app says whose account a sign-in link opened, so nobody can say who got what. */
  whoseUnknown?: true;
  /** Requests that got no answer, in sentences. */
  unanswered: string[];
  /** What wasn't tested, in sentences. */
  limits: string[];
  /** What the project asks of contributors. */
  rules: ProjectRules;
  /** What an AI suggested trying, and what came of it. Not when there was no AI, or it had nothing to say. */
  ideas?: { by: string; tried: Tried[] };
  /** Every finding with its draft, whether it was reported before, and where it goes. */
  reports: Reportable[];
  /** Why duplicates weren't checked. */
  unchecked?: string;
  /** What GitHub says about the project itself, in sentences. */
  about: string[];
  /** Where the results are. */
  folder: string;
  /** What the files were like, to tell later whether they changed. */
  print: string;
  /** What Sentinly was told about starting it. */
  how: { start?: string; folder?: string };
  exit: 0 | 1 | 2;
}

const many = (n: number, one: string, more = `${one}s`): string => `${n} ${n === 1 ? one : more}`;

export async function runContribute(options: ContributeOptions = {}): Promise<ContributeOutcome> {
  const log = options.log ?? (() => {});
  const detail = options.detail ?? (() => {});
  // A mistake in the AI's settings is said before anything else happens.
  const settings = aiFrom(options.env ?? process.env);
  const ai = settings && new Ai(settings, { log, ...(options.askAi ? { ask: options.askAi } : {}) });
  let rules: ProjectRules = { files: [], lines: [], issues: { blank: true } };
  /** What the AI may read. Undefined when there's none, or it's off for this project. */
  let open: Map<string, string> | undefined;
  const look = ({ repo, files }: { repo: Repo; files: string }) => {
    rules = readRules(files);
    open = ai && !rules.noAi ? shareable(repo.root, files) : undefined;
  };
  // Only the questions about the app. Whether to run it at all isn't an AI's to say anything about.
  const ask = options.ask && (async (question: string): Promise<string> => {
    const advice = ai && open && / On purpose\? | staff, who may /.test(question) ? await adviceOn(ai, question, open) : undefined;
    if (advice) log(advice);
    return options.ask!(question);
  });
  const run = (o: ContributeOptions) => withTests({ ...o, ...(ask ? { ask } : {}) }, (ready) => scan(ready, rules, o, log, detail, ai && open ? { ai, files: open } : undefined), look);
  try {
    return await run(options);
  } catch (err) {
    if (!(err instanceof NotStartedError) || !ai || !open?.size) throw err;
    const how = await howToStart(ai, err.message, open);
    if (!how) throw err;
    const said = [how.start ? `with ${how.start}` : "", how.folder ? `in ${how.folder}` : ""].filter(Boolean).join(" ");
    log(`${ai.settings.name} suggests starting it ${said}. Trying that`);
    try {
      return await run({ ...options, ...how });
    } catch (again) {
      if (!(again instanceof ContributeError)) throw again;
      throw new ContributeError(`${err.message}\nStarting it ${said}, as ${ai.settings.name} suggested, didn't work either.`);
    }
  }
}

async function scan({ repo, results, files, what, docker, input, hooks, test, backend }: Ready, rules: ProjectRules, options: ContributeOptions, log: (l: string) => void, detail: (l: string) => void, help?: { ai: Ai; files: Map<string, string> }): Promise<ContributeOutcome> {
  for (const line of sayRules(rules)) log(line);
  if (repo.changed) log("This clone has changes that aren't committed. What's tested is how it is now, with them.");
  const first = await test(input, hooks);
  log("Trying it all again on a fresh copy, to be sure");
  const second = await test({ config: first.config, yes: true }, { log: detail, detail });
  const known = { ...(what.firebase ? {} : { first: firstAccountIn(files, what.folder, first.config) }), rules, install: what.firebase ? [] : installFor(stepsFor(files, what.folder)), placeOf: what.firebase ? () => undefined : placesIn(files, what.folder) };
  const how = { ...(options.start ? { start: options.start } : {}), ...(options.folder ? { folder: options.folder } : {}) };
  const about = () => (what.firebase ? { ways: JOB_WAYS, shape: JOB_SHAPE, words: wordsOf(second), always: RULES_AND_FUNCTIONS(functionFolders(files)) } : { ways: API_WAYS, shape: API_SHAPE, words: wordsOf(second), always: PACKAGE });
  const ideas = help?.files.size ? await ideasFor(help.ai, whatWasSeen(first, second), about(), help.files) : [];
  const further: Further & { jobs?: SavedJob[] } = !ideas.length ? { first, second, tried: [] } : what.firebase ? await tryJobs(ideas, first, second, files, backend, log) : await tryIdeas(ideas, first, second, (config) => test({ config, yes: true }, { log: detail, detail }), log);
  return await finish(repo, files, results, docker, further, known, { print: printOf(files), how, ...(further.tried.length ? { ideas: { by: help!.ai.settings.model, tried: clean(further.tried) } } : {}) }, { ...fromEnv(), log, ...options.github });
}

const PACKAGE = /^(.*\/)?package\.json$/;
/** The rules, and what's in the folders with functions: the code that uses what people add. */
const RULES_AND_FUNCTIONS = (folders: string[]): RegExp => new RegExp(`(^|/)firestore\\.rules$${folders.filter((f) => f !== ".").map((f) => `|^${f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/.*\\.[cm]?[jt]s$`).join("")}`);
/** What the app's records are called, to find the code about them. */
const wordsOf = (t: Tested): string[] => [...new Set(t.result.actions.flatMap((a) => a.split(/[ /]/).filter((p) => p && !p.startsWith("{") && !/^([A-Z]+|api|v\d+)$/.test(p))))];

/** For somebody who reads the code next: what was tried, what wasn't, and what Sentinly couldn't judge. */
function whatWasSeen(first: Tested, second: Tested): object {
  const proof = proofOf(first, second);
  return {
    tried: second.result.actions,
    "not tried": second.result.skipped.map((s) => ({ action: s.action, why: s.reason })),
    "not sure": [...proof.unsettled, ...proof.looks].map((f) => ({ what: f.sentence, why: f.entries[0]!.why, ...(f.rule ? { rule: `${f.rule.file} line ${f.rule.line}` } : {}) })),
    "already found": proof.holes.map((f) => f.sentence),
  };
}

/** GitHub answers more with a token. Only one somebody set for that is used: none is looked for. */
const fromEnv = (env = process.env): GitHubOptions => ({ ...(env.GITHUB_API_URL ? { api: env.GITHUB_API_URL } : {}), ...(env.GITHUB_TOKEN ? { token: env.GITHUB_TOKEN } : {}) });

function sayAbout(looked: Looked): string[] {
  return [
    ...(looked.behind ? [`The project has ${many(looked.behind, "commit")} that ${looked.behind === 1 ? "isn't" : "aren't"} in this clone. Pull and run this again before you report anything: it may be fixed.`] : []),
    ...(looked.archived ? ["The project is archived on GitHub, so nobody may be there to answer."] : []),
  ];
}

/** What both runs showed. A token is something other websites don't get sent along, and a cookie is. */
export const proofOf = (first: Tested, second: Tested, doubts?: Set<string>): Proof => prove(first.lock.entries, second.lock.entries, second.assumptions, (parse(first.config) as { auth?: { type?: string } } | null)?.auth?.type !== "cookie", doubts);

async function finish(repo: Repo, files: string, folder: string, docker: boolean, { first, second, also, ideaKeys, jobs = [] }: Further & { jobs?: SavedJob[] }, known: Pick<Parameters<typeof reportOn>[0], "install" | "placeOf" | "rules"> & { first?: FirstAccount }, tested: Pick<ContributeOutcome, "print" | "how" | "ideas">, github: GitHubOptions): Promise<ContributeOutcome> {
  const proof = clean(proofOf(first, second, also?.doubts));
  const { result } = second;
  const findings = [...proof.holes, ...proof.unsettled, ...proof.looks];
  let looked: Looked | undefined;
  if (repo.github && findings.length) {
    github.log?.("Looking on GitHub for the same thing reported before");
    looked = await lookOnGitHub(repo.github, repo.commit, findings, { ...github, ownContact: Boolean(known.rules.contact) });
  }
  const unchecked = !findings.length ? undefined : repo.github ? looked?.problem : "This clone isn't from GitHub";
  const reports = clean(reportOn({ repo, proof, config: first.config, result, firebase: second.firebase, ...(also ? { also: { config: also.tested.config, result: also.tested.result, keys: also.keys } } : {}), ...(ideaKeys && tested.ideas ? { ideas: { by: tested.ideas.by, keys: ideaKeys } } : {}), ...(looked ? { looked } : {}), ...known, ...(jobs[0] ? { install: installFor(stepsFor(files, jobs[0].folder)) } : {}) }));
  const unanswered = clean([...new Set([...(first.result.unanswered ?? []), ...(result.unanswered ?? [])].map(sayUnanswered))]);
  const silent = new Set([...(first.result.unanswered ?? []), ...(result.unanswered ?? [])].map((u) => `${u.action}: ${u.why}`));
  const outcome: ContributeOutcome = {
    unanswered,
    repo: plain(repo.name),
    commit: repo.commit,
    changed: repo.changed,
    docker,
    firebase: second.firebase,
    ...proof,
    tried: { actions: result.actions.length, roles: clean(result.roles), tries: result.tries.filter((t) => t.result !== "skipped").length },
    ...(first.result.gone || result.gone ? { gone: clean((first.result.gone ?? result.gone)!) } : {}),
    ...(first.result.whoseUnknown || result.whoseUnknown ? { whoseUnknown: true as const } : {}),
    // An AI's body that got nothing isn't a sign that the action is safe: there may be others.
    untried: clean(untriedIn(result, known.first).filter((u) => !silent.has(`${u.action}: ${u.why}`)).map((u) => (tested.ideas?.tried.some((t) => t.result === "nothing" && t.action === u.action) ? { ...u, why: "only a body from the AI was tried, and nothing came of that one" } : u))),
    limits: [...clean(sayNothingShown(second.lock.entries, false)), ...copyLimits({ ...result, unanswered: [], ...(first.result.gone ? { gone: first.result.gone } : {}) }).map(forContribute)],
    rules: clean(known.rules),
    reports,
    ...(unchecked ? { unchecked } : {}),
    about: looked ? sayAbout(looked) : [],
    folder,
    ...tested,
    // One that's already reported leaves nothing to report.
    exit: reports.some((r) => r.level === "hole" && !isTaken(r.mark)) ? 1 : first.result.gone || result.gone ? 2 : 0,
  };
  saveResults(folder, {
    "results.json": JSON.stringify({ version: RESULTS, tested: new Date().toISOString(), ...outcome, skipped: result.skipped }, null, 2) + "\n",
    "sentinly.yml": first.config,
    "runs/1.json": JSON.stringify(first.result, null, 2) + "\n",
    "runs/entries.json": JSON.stringify([first.lock.entries, second.lock.entries]) + "\n",
    "runs/jobs.json": JSON.stringify(jobs, null, 2) + "\n",
    "runs/2.json": JSON.stringify(second.result, null, 2) + "\n",
    ...Object.fromEntries(reports.map((r) => [`drafts/${r.n}.md`, draftFile(r)])),
  });
  return outcome;
}

export function formatContribute(o: ContributeOutcome): string {
  const lines = [`${o.repo} at ${o.commit.slice(0, 7)}: tried ${many(o.tried.actions, "action")} as ${o.tried.roles.map((r) => (r === "anonymous" ? "someone signed out" : r.replace(/_/g, " "))).join(", ")}, twice.`, ""];
  const unsure = o.looks.filter(isUnsure);
  const small = o.looks.filter((f) => !isUnsure(f));
  if (o.holes.length) {
    lines.push(`${many(o.holes.length, "hole")} proved`);
    for (const r of o.reports.filter((x) => x.level === "hole")) lines.push(`  ${r.n}. ${r.sentence}${r.place ? `\n     ${r.place.file}:${r.place.line}` : ""}`);
    lines.push("", ...sayMarks(o.reports.filter((x) => x.level === "hole")), "");
    lines.push("Sentinly can't know what a project shares on purpose. Check each one against its README and docs first.");
  } else lines.push(o.unsettled.length || o.untried.length || unsure.length || o.gone || o.whoseUnknown || o.unanswered.length ? "Unsure: no hole proved for sure" : "No holes found");
  if (o.unsettled.length) {
    lines.push("", `${many(o.unsettled.length, "result")} you'd have to judge: it works, both times, and it could be on purpose`);
    for (const u of o.unsettled) lines.push(`  ${u.n}. ${u.sentence} ${u.kind === "role" ? `Fine if ${u.about} is staff.` : u.kind === "field" ? `Fine if anybody may choose ${u.about}.` : u.kind === "public" ? "Fine if that's meant to be public." : u.kind === "shared" ? "The app's own list shows it to everyone signed in. Fine if that's meant." : "Fine if that's meant for everyone signed in."}`);
  }
  if (o.untried.length) {
    lines.push("", `${many(o.untried.length, "action")} Sentinly is unsure about, because it saw nobody it signed in as get through. There may be a hole in ${o.untried.length === 1 ? "it" : "them"}`);
    for (const u of o.untried.slice(0, 10)) lines.push(`  - ${u.action}: ${u.why}`);
    if (o.untried.length > 10) lines.push(`  - and ${o.untried.length - 10} more, in the results`);
  }
  if (o.unanswered.length) {
    lines.push("", `${many(o.unanswered.length, "request")} got no answer, so Sentinly can't tell what ${o.unanswered.length === 1 ? "it" : "they"} did`);
    for (const u of o.unanswered.slice(0, 10)) lines.push(`  - ${u}`);
    if (o.unanswered.length > 10) lines.push(`  - and ${o.unanswered.length - 10} more, in the results`);
  }
  if (unsure.length) {
    lines.push("", `${many(unsure.length, "result")} Sentinly is unsure about: ${o.whoseUnknown ? "nothing in the app says whose account its sign-in link opened" : "the rules let it through, and whether that's a hole depends on the code that reads it"}`);
    for (const f of unsure) lines.push(`  ${f.n}. ${f.sentence}`);
  }
  if (o.dropped.length) {
    lines.push("", `${many(o.dropped.length, "result")} dropped, because ${o.dropped.length === 1 ? "it" : "they"} didn't happen every time`);
    for (const d of o.dropped) lines.push(`  - ${d}`);
  }
  if (o.ideas) lines.push("", ...sayIdeas(o.ideas));
  if (small.length) lines.push("", `${many(small.length, "smaller thing")} to look at, which ${small.length === 1 ? "isn't a hole" : "aren't holes"} by ${small.length === 1 ? "itself" : "themselves"}: ${small.length === 1 ? "number" : "numbers"} ${listed(small.map((f) => String(f.n)))}.`);
  if (o.reports.length) {
    if (o.unchecked) lines.push("", `Duplicates weren't ${o.reports.some((r) => r.mark.state !== "unchecked") ? "all " : ""}checked. ${o.unchecked}. Search the project's issues yourself before you report.`);
    else lines.push("", "Private reports can't be searched, so somebody may have sent one already.");
    lines.push(`To see one, with its proof, its draft and where to send it: ${ME} contribute show ${o.reports[0]!.n}`);
  }
  if (o.about.length) lines.push("", ...o.about);
  if (o.limits.length) lines.push("", ...o.limits);
  if (o.changed) lines.push("", "This clone has changes that aren't committed, so check that a finding isn't from those.");
  lines.push("", `Results: ${o.folder}`);
  if (o.reports.length) lines.push("Nothing was sent to anyone.");
  return lines.join("\n");
}

/** What came of the AI's ideas. The ones that couldn't be tested are for reading, with no word on whether they're right. */
function sayIdeas({ by, tried }: NonNullable<ContributeOutcome["ideas"]>): string[] {
  const [tested, unread] = [tried.filter((t) => t.result !== "untested"), tried.filter((t) => t.result === "untested")];
  const shown = tested.filter((t) => t.result === "shown").length;
  return [
    ...(tested.length ? [`${many(tested.length, "idea")} from ${by} tested: ${shown ? `${shown} showed something, twice, and ${shown === 1 ? "is" : "are"} above` : `nothing came of ${tested.length === 1 ? "it" : "them"}`}.`] : []),
    ...(unread.length ? [`Worth reading, from ${by}. No test showed ${unread.length === 1 ? "this, so it isn't a finding" : "these, so they aren't findings"}:`, ...unread.map((t) => `  - ${t.place ? `${t.place.file}:${t.place.line}  ` : ""}${t.why}`)] : []),
  ];
}

/** "1, 3  no match found   draft ready", one line for each kind of answer. */
function sayMarks(reports: Reportable[]): string[] {
  const rows = new Map<string, { ns: number[]; mark: string; todo: string }>();
  for (const r of reports) {
    const [mark, todo] = sayMark(r.mark);
    const row = rows.get(mark) ?? { ns: [], mark, todo };
    row.ns.push(r.n);
    rows.set(mark, row);
  }
  const all = [...rows.values()].map((r) => ({ ...r, who: r.ns.join(", ") }));
  const [a, b] = [Math.max(...all.map((r) => r.who.length)), Math.max(...all.map((r) => r.mark.length))];
  return all.map((r) => `  ${r.who.padEnd(a)}  ${r.mark.padEnd(b)}  ${r.todo}`);
}

export interface ShowOutcome {
  repo: string;
  commit: string;
  /** The clone is at another commit now than the one that was tested. */
  moved: boolean;
  /** The line that says AI help isn't wanted. */
  noAi?: string;
  report: Reportable;
  /** The draft by itself. */
  file: string;
}

/** Put a finding's draft in an AI's words, when there's an AI and the project takes its help. Once is enough: it's kept. */
export async function rewordDraft(n: string, options: Pick<ContributeOptions, "cwd" | "home" | "log" | "askAi" | "env"> = {}): Promise<void> {
  const log = options.log ?? (() => {});
  const settings = aiFrom(options.env ?? process.env);
  if (!settings) return;
  const repo = repoAt(options.cwd ?? process.cwd());
  const folder = folderFor(repo, options.home ?? homedir());
  const last = readResults<ContributeOutcome>(folder);
  const report = findingOf(n, last, repo.name);
  if (last!.rules.noAi || report.draft.ai) return;
  const { print, open } = lookAt(repo.root);
  if (print !== last!.print) return log(`The code has changed since finding ${report.n} was found, so its draft stays as it was.`);
  const ai = new Ai(settings, { log, ...(options.askAi ? { ask: options.askAi } : {}) });
  const words = await clearer(ai, report, open);
  if (!words) return;
  const now = clean(reworded(report, words, settings.model));
  saveBeside(folder, "results.json", JSON.stringify({ ...last, reports: last!.reports.map((r) => (r.n === report.n ? now : r)) }, null, 2) + "\n");
  saveBeside(folder, `drafts/${report.n}.md`, draftFile(now));
}

const draftFile = (r: Reportable): string => `# ${r.draft.title}\n\n${r.text}\n`;

/** One finding from the last run here, as it goes in a report. Runs nothing and sends nothing. */
export function runShow(n: string, options: Pick<ContributeOptions, "cwd" | "home"> = {}): ShowOutcome {
  const repo = repoAt(options.cwd ?? process.cwd());
  const folder = folderFor(repo, options.home ?? homedir());
  const last = readResults<ContributeOutcome>(folder);
  const report = findingOf(n, last, repo.name);
  const noAi = last!.rules.noAi;
  return { repo: last!.repo, commit: last!.commit, moved: last!.commit !== repo.commit, ...(noAi ? { noAi: `"${noAi.text}" (${noAi.file} line ${noAi.line})` } : {}), report, file: join(folder, "drafts", `${report.n}.md`) };
}

export function formatShow(o: ShowOutcome): string {
  const { report: r } = o;
  const line = (title: string) => `--- ${title} ${"-".repeat(Math.max(3, 60 - title.length))}`;
  const [mark, todo] = sayMark(r.mark);
  const lines = [`${r.n}. ${r.sentence}`, ...(r.place ? [`   Look in ${r.place.file} line ${r.place.line}`] : []), ""];
  if (r.level === "judge") lines.push("It works both times, and it could be on purpose. Check the project's README and docs before you send anything.", "");
  if (r.level === "small") lines.push(r.unsure ? "Sentinly is unsure about this one: the rules let it through, and whether that's a hole depends on the code that reads it." : "This isn't a way in by itself.", "");
  lines.push(r.mark.state === "none" ? "No match found on GitHub. Private reports can't be searched, so somebody may have sent one already." : r.mark.state === "unchecked" ? "Duplicates weren't checked, so search the project's issues first." : `${mark[0]!.toUpperCase()}${mark.slice(1)}: ${todo}.`);
  if (r.mark.reports.length) lines.push(...(r.mark.state === "none" || r.mark.state === "unchecked" ? ["The closest ones:"] : []), ...r.mark.reports.map((x) => `  ${sayReport(x)} ${x.title}\n    ${x.url}`));
  if (o.moved) lines.push("", `This is from commit ${o.commit.slice(0, 7)}, and the clone has moved since. Run ${ME} contribute again before you report it.`);
  if (o.noAi) lines.push("", `AI is off for this project, because of a line in its files: ${o.noAi}. This draft is from a template, with no AI in it.`);
  if (r.draft.ai) lines.push("", `${r.draft.ai} worded what's wrong, why it matters and the suggested fix. Sentinly didn't test that fix. The steps and the proof are from the tests.`);
  lines.push("", line("Where to send it"), r.where.say, ...(r.where.url ? [r.where.url] : []));
  if (r.where.text) lines.push("", r.where.text);
  lines.push("", "Read the draft and try its steps before you send it. It goes out in your name.");
  if (r.boxes) lines.push("", line("Title"), r.draft.title, ...r.boxes.flatMap((b) => ["", line(b.box), b.text]));
  else lines.push("", line("Draft"), r.draft.title, "", r.text);
  if (r.prompt) lines.push("", line("To fix it with a coding agent, paste this"), r.prompt);
  lines.push("", line("End"), `The whole draft is in ${o.file}`, `Once you've changed the code, check your fix: ${ME} contribute verify ${r.n}`);
  return lines.join("\n");
}
