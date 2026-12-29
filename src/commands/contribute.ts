// `sentinly contribute`: find access holes in somebody else's project, on a clone of it. Runs their
// code, so it says so and asks, keeps it inside Docker, and only counts what happened twice.
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { stopWithUs } from "../copy/copy.js";
import { copyLimits } from "../copy/run.js";
import { installedIn, testOnComputer } from "../contribute/computer.js";
import { dockerProblem, inDocker } from "../contribute/docker.js";
import { prove, type Proof } from "../contribute/prove.js";
import { lookOnGitHub, sayReport, isTaken, type GitHubOptions, type Looked } from "../contribute/github.js";
import { installFor, placesIn, reportOn, sayMark, type Reportable } from "../contribute/report.js";
import { readRules, sayRules, type ProjectRules } from "../contribute/rules.js";
import { ContributeError, copyTracked, InstallError, mayUse22, needsPackages, nodeFor, repoAt, stepsFor, type Repo } from "../contribute/source.js";
import { folderFor, hasAgreed, readResults, rememberAgreed, RESULTS, saveResults } from "../contribute/store.js";
import type { Hooks, Tested, TestInput } from "../contribute/test.js";
import { clean } from "../contribute/text.js";
import { isUnsure, untriedIn, type Untried } from "../contribute/unsure.js";
import { plain } from "../said.js";
import { sayNothingShown } from "../report/findings.js";
import { listed } from "../report/hints.js";
import { ME } from "../version.js";
import { AutoError, canRun } from "./auto.js";

export { ContributeError };

export interface ContributeOptions {
  cwd?: string;
  /** Where .sentinly goes. The home folder, unless a test says otherwise. */
  home?: string;
  /** Don't ask before running a new repo inside Docker. Says nothing about running it without. */
  yes?: boolean;
  /** Run it on this computer itself: the clear yes, for somebody who can't be asked. */
  withoutDocker?: boolean;
  start?: string;
  folder?: string;
  log?: (line: string) => void;
  detail?: (line: string) => void;
  ask?: (question: string) => Promise<string>;
  /** How GitHub is asked. For tests, somebody who answers in its place. */
  github?: GitHubOptions;
  /** For tests: what Docker is like here, and one test of the repo. */
  docker?: () => Promise<string | undefined>;
  runs?: (repo: Repo, use: (test: (input: TestInput, hooks: Hooks) => Promise<Tested>) => Promise<ContributeOutcome>) => Promise<ContributeOutcome>;
}

export interface ContributeOutcome extends Proof {
  repo: string;
  commit: string;
  /** What was tested has changes nobody committed. */
  changed: boolean;
  docker: boolean;
  /** Its Firestore rules were tested, not an API. */
  firebase: boolean;
  tried: { actions: number; roles: string[]; tries: number };
  /** What couldn't be tried, and why. There may be a hole in it. */
  untried: Untried[];
  /** What wasn't tested, in sentences. */
  limits: string[];
  /** What the project asks of contributors. */
  rules: ProjectRules;
  /** Every finding with its draft, whether it was reported before, and where it goes. */
  reports: Reportable[];
  /** Why duplicates weren't checked. */
  unchecked?: string;
  /** What GitHub says about the project itself, in sentences. */
  about: string[];
  /** Where the results are. */
  folder: string;
  exit: 0 | 1;
}

const many = (n: number, one: string, more = `${one}s`): string => `${n} ${n === 1 ? one : more}`;

/** A message made for `npx sentinly` in your own project, for somebody using contribute on another's. */
export const forContribute = (message: string): string =>
  plain(message)
    .replace(/(?<![\w/.-])(?:npx )?sentinly (?=(?:--|init\b|map\b|doctor\b))/g, `${ME} `)
    .replaceAll(`${ME} --`, `${ME} contribute --`)
    .replace(/(Nothing of yours was changed|Your own app and data aren't used)\.?( |$)/g, "")
    .replace(/\b(Y|y)our (own )?(app|API|code|rules|shell)\b/g, (_, y: string, _own, what: string) => `${y === "Y" ? "The" : "the"} ${what}`)
    .trim();

/** Reading the repo's files is enough to know that some can't be tested. Nothing of it has run by then. */
function whatIsIt(files: string, repo: Repo, options: ContributeOptions): { folder: string; firebase: boolean } {
  try {
    return canRun(files, { ...(options.folder ? { folder: options.folder } : {}), ...(options.start ? { start: options.start } : {}) });
  } catch (err) {
    if (err instanceof AutoError) throw new ContributeError(`Sentinly can't test ${plain(repo.name)}. None of its code was run.\n${forContribute(err.message)}`);
    throw err;
  }
}

/** Say what's about to happen, and get a yes to it. True to use Docker. */
async function agree(repo: Repo, folder: string, options: ContributeOptions, log: (l: string) => void): Promise<boolean> {
  const name = plain(repo.name);
  const problem = options.withoutDocker ? undefined : await (options.docker ?? dockerProblem)();
  if (!problem && !options.withoutDocker) {
    if (hasAgreed(folder)) return true;
    log(`This runs code from ${name}: its install scripts and the app itself. Only do that with a project you'd be willing to look into.`);
    log("It runs inside Docker, with the files Git tracks and nothing else from your computer. It's online only while its packages install.");
    if (!options.yes) {
      if (!options.ask) throw new ContributeError(`Sentinly hasn't run ${name} before, so it needs a yes first. To say it without being asked: ${ME} contribute --yes`);
      if (!/^y(es)?$/i.test((await options.ask(`Run ${name}? (y/n) `)).trim())) throw new ContributeError("Nothing was run.");
    }
    rememberAgreed(folder, repo);
    return true;
  }

  if (problem) log(`${problem} Sentinly uses it to keep code you don't know away from your computer. Get it from https://docs.docker.com/get-docker/ and run this again.`);
  log(`Without Docker, code from ${name} runs as you, on this computer. Sentinly holds Node.js code back from your files and the internet, but that isn't a wall: code written to do harm could read your files and keys, or change them.`);
  if (!options.withoutDocker) {
    if (!options.ask) throw new ContributeError(`${problem} Nothing was run. To run ${name} on this computer without it, and take that risk: ${ME} contribute --without-docker`);
    // Every time, and in full: it's not the kind of yes to give out of habit.
    if ((await options.ask("To run it here anyway, type yes in full. Anything else stops: ")).trim().toLowerCase() !== "yes") throw new ContributeError("Nothing was run.");
  }
  return false;
}

export async function runContribute(options: ContributeOptions = {}): Promise<ContributeOutcome> {
  const log = options.log ?? (() => {});
  const detail = options.detail ?? (() => {});
  const repo = repoAt(options.cwd ?? process.cwd());
  const folder = folderFor(repo, options.home ?? homedir());
  const temp = mkdtempSync(join(tmpdir(), "sentinly-repo-"));
  const remove = () => rmSync(temp, { recursive: true, force: true });
  const forget = stopWithUs(remove);
  try {
    const files = join(temp, "repo");
    copyTracked(repo.root, files);
    const what = whatIsIt(files, repo, options);
    const useDocker = await agree(repo, folder, options, log);
    const rules = readRules(files);
    for (const line of sayRules(rules)) log(line);
    if (repo.changed) log("This clone has changes that aren't committed. What's tested is how it is now, with them.");

    const input: TestInput = { ...(options.start ? { start: options.start } : {}), ...(options.folder ? { folder: options.folder } : {}), ...(options.ask ? {} : { yes: true }) };
    const hooks: Hooks = { log: (l) => log(forContribute(l)), detail: (l) => detail(plain(l)), ...(options.ask ? { ask: (q: string) => options.ask!(forContribute(q)) } : {}) };
    const twice = async (test: (input: TestInput, hooks: Hooks) => Promise<Tested>, buildFailed?: string): Promise<ContributeOutcome> => {
      const told = async (i: TestInput, h: Hooks) => {
        try {
          return await test(i, h);
        } catch (err) {
          if (!(err instanceof ContributeError || err instanceof AutoError)) throw err;
          throw new ContributeError(`Sentinly couldn't test ${plain(repo.name)}.\n${forContribute(err.message)}${buildFailed ? `\nIts build failed before that:\n${buildFailed}` : ""}`);
        }
      };
      const first = await told(input, hooks);
      log("Trying it all again on a fresh copy, to be sure");
      const second = await told({ config: first.config, yes: true }, { log: detail, detail });
      const about = { rules, install: what.firebase ? [] : installFor(stepsFor(files, what.folder)), placeOf: what.firebase ? () => undefined : placesIn(files, what.folder) };
      return await finish(repo, folder, useDocker, first, second, about, { ...fromEnv(), log, ...options.github });
    };

    if (options.runs) return await options.runs(repo, (test) => twice(test));
    if (!useDocker) {
      if (!what.firebase && needsPackages(files, what.folder) && !installedIn(repo.root).length) throw new ContributeError(`The packages ${plain(repo.name)} needs aren't installed, and Sentinly won't install them on your computer: that runs code from every one of them. With Docker, it does that where it can't reach your files.`);
      return await twice((i, h) => testOnComputer(repo.root, i, h));
    }
    const job = { files, node: what.firebase ? (24 as const) : nodeFor(files, what.folder), firebase: what.firebase, steps: what.firebase ? [] : stepsFor(files, what.folder) };
    const run = (node: 22 | 24) => inDocker({ ...job, node }, log, detail, (runs) => twice(runs.test, runs.buildFailed));
    try {
      return await run(job.node);
    } catch (err) {
      if (!(err instanceof InstallError) || job.node === 22 || !mayUse22(files, what.folder)) throw err;
      log("Its packages didn't install with Node.js 24, so it's tried with 22");
      return await run(22);
    }
  } finally {
    forget();
    remove();
  }
}

/** GitHub answers more with a token. Only one somebody set for that is used: none is looked for. */
const fromEnv = (env = process.env): GitHubOptions => ({ ...(env.GITHUB_API_URL ? { api: env.GITHUB_API_URL } : {}), ...(env.GITHUB_TOKEN ? { token: env.GITHUB_TOKEN } : {}) });

function sayAbout(looked: Looked): string[] {
  return [
    ...(looked.behind ? [`The project has ${many(looked.behind, "commit")} that ${looked.behind === 1 ? "isn't" : "aren't"} in this clone. Pull and run this again before you report anything: it may be fixed.`] : []),
    ...(looked.archived ? ["The project is archived on GitHub, so nobody may be there to answer."] : []),
  ];
}

async function finish(repo: Repo, folder: string, docker: boolean, first: Tested, second: Tested, known: Pick<Parameters<typeof reportOn>[0], "install" | "placeOf" | "rules">, github: GitHubOptions): Promise<ContributeOutcome> {
  const proof = clean(prove(first.lock.entries, second.lock.entries, second.assumptions, (parse(first.config) as { auth?: { type?: string } } | null)?.auth?.type !== "cookie"));
  const { result } = second;
  const findings = [...proof.holes, ...proof.unsettled, ...proof.looks];
  let looked: Looked | undefined;
  if (repo.github && findings.length) {
    github.log?.("Looking on GitHub for the same thing reported before");
    looked = await lookOnGitHub(repo.github, repo.commit, findings, { ...github, ownContact: Boolean(known.rules.contact) });
  }
  const unchecked = !findings.length ? undefined : repo.github ? looked?.problem : "This clone isn't from GitHub";
  const reports = clean(reportOn({ repo, proof, config: first.config, result, firebase: second.firebase, ...(looked ? { looked } : {}), ...known }));
  const outcome: ContributeOutcome = {
    repo: plain(repo.name),
    commit: repo.commit,
    changed: repo.changed,
    docker,
    firebase: second.firebase,
    ...proof,
    tried: { actions: result.actions.length, roles: clean(result.roles), tries: result.tries.filter((t) => t.result !== "skipped").length },
    untried: clean(untriedIn(result)),
    limits: [...clean(sayNothingShown(second.lock.entries)), ...copyLimits(result).map(forContribute)],
    rules: clean(known.rules),
    reports,
    ...(unchecked ? { unchecked } : {}),
    about: looked ? sayAbout(looked) : [],
    folder,
    // One that's already reported leaves nothing to report.
    exit: reports.some((r) => r.level === "hole" && !isTaken(r.mark)) ? 1 : 0,
  };
  saveResults(folder, {
    "results.json": JSON.stringify({ version: RESULTS, tested: new Date().toISOString(), ...outcome, skipped: result.skipped }, null, 2) + "\n",
    "sentinly.yml": first.config,
    "runs/1.json": JSON.stringify(first.result, null, 2) + "\n",
    "runs/2.json": JSON.stringify(second.result, null, 2) + "\n",
    ...Object.fromEntries(reports.map((r) => [`drafts/${r.n}.md`, `# ${r.draft.title}\n\n${r.text}\n`])),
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
  } else lines.push(o.unsettled.length || o.untried.length || unsure.length ? "Unsure: no hole proved for sure" : "No holes found");
  if (o.unsettled.length) {
    lines.push("", `${many(o.unsettled.length, "result")} you'd have to judge: it works, both times, and it could be on purpose`);
    for (const u of o.unsettled) lines.push(`  ${u.n}. ${u.sentence} ${u.kind === "role" ? `Fine if ${u.about} is staff.` : u.kind === "public" ? "Fine if that's meant to be public." : u.kind === "shared" ? "The app's own list shows it to everyone signed in. Fine if that's meant." : "Fine if that's meant for everyone signed in."}`);
  }
  if (o.untried.length) {
    lines.push("", `${many(o.untried.length, "action")} Sentinly is unsure about, because ${o.untried.length === 1 ? "it" : "they"} couldn't be tried. There may be a hole in ${o.untried.length === 1 ? "it" : "them"}`);
    for (const u of o.untried.slice(0, 10)) lines.push(`  - ${u.action}: ${u.why}`);
    if (o.untried.length > 10) lines.push(`  - and ${o.untried.length - 10} more, in the results`);
  }
  if (unsure.length) {
    lines.push("", `${many(unsure.length, "result")} Sentinly is unsure about: the rules let it through, and whether that's a hole depends on the code that reads it`);
    for (const f of unsure) lines.push(`  ${f.n}. ${f.sentence}`);
  }
  if (o.dropped.length) {
    lines.push("", `${many(o.dropped.length, "result")} dropped, because ${o.dropped.length === 1 ? "it" : "they"} didn't happen every time`);
    for (const d of o.dropped) lines.push(`  - ${d}`);
  }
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

/** One finding from the last run here, as it goes in a report. Runs nothing and sends nothing. */
export function runShow(n: string, options: Pick<ContributeOptions, "cwd" | "home"> = {}): ShowOutcome {
  const repo = repoAt(options.cwd ?? process.cwd());
  const folder = folderFor(repo, options.home ?? homedir());
  const last = readResults<ContributeOutcome>(folder);
  if (!last) throw new ContributeError(`There are no results for ${plain(repo.name)} yet. Run this first: ${ME} contribute`);
  const report = last.reports.find((r) => String(r.n) === n.trim());
  if (!report) throw new ContributeError(`There's no finding ${plain(n)}. ${last.reports.length ? `The last run here has ${last.reports.length === 1 ? "one: 1" : `1 to ${last.reports.length}`}.` : "The last run here found nothing."}`);
  const noAi = last.rules.noAi;
  return { repo: last.repo, commit: last.commit, moved: last.commit !== repo.commit, ...(noAi ? { noAi: `"${noAi.text}" (${noAi.file} line ${noAi.line})` } : {}), report, file: join(folder, "drafts", `${report.n}.md`) };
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
  lines.push("", line("Where to send it"), r.where.say, ...(r.where.url ? [r.where.url] : []));
  if (r.where.text) lines.push("", r.where.text);
  lines.push("", "Read the draft and try its steps before you send it. It goes out in your name.");
  if (r.boxes) lines.push("", line("Title"), r.draft.title, ...r.boxes.flatMap((b) => ["", line(b.box), b.text]));
  else lines.push("", line("Draft"), r.draft.title, "", r.text);
  lines.push("", line("End"), `The whole draft is in ${o.file}`);
  return lines.join("\n");
}
