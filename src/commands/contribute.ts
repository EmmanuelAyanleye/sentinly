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
import { ContributeError, copyTracked, InstallError, mayUse22, needsPackages, nodeFor, repoAt, stepsFor, type Repo } from "../contribute/source.js";
import { folderFor, hasAgreed, rememberAgreed, saveResults } from "../contribute/store.js";
import type { Hooks, Tested, TestInput } from "../contribute/test.js";
import { clean } from "../contribute/text.js";
import { isUnsure, untriedIn, type Untried } from "../contribute/unsure.js";
import { plain } from "../said.js";
import { sayNothingShown } from "../report/findings.js";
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
      return finish(repo, folder, useDocker, first, second);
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

function finish(repo: Repo, folder: string, docker: boolean, first: Tested, second: Tested): ContributeOutcome {
  const proof = clean(prove(first.lock.entries, second.lock.entries, second.assumptions, (parse(first.config) as { auth?: { type?: string } } | null)?.auth?.type !== "cookie"));
  const { result } = second;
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
    folder,
    exit: proof.holes.length ? 1 : 0,
  };
  saveResults(folder, {
    "results.json": JSON.stringify({ version: 1, tested: new Date().toISOString(), ...outcome, skipped: result.skipped }, null, 2) + "\n",
    "sentinly.yml": first.config,
    "runs/1.json": JSON.stringify(first.result, null, 2) + "\n",
    "runs/2.json": JSON.stringify(second.result, null, 2) + "\n",
  });
  return outcome;
}

export function formatContribute(o: ContributeOutcome): string {
  const lines = [`${o.repo} at ${o.commit.slice(0, 7)}: tried ${many(o.tried.actions, "action")} as ${o.tried.roles.map((r) => (r === "anonymous" ? "someone signed out" : r.replace(/_/g, " "))).join(", ")}, twice.`, ""];
  const unsure = o.looks.filter(isUnsure);
  const small = o.looks.filter((f) => !isUnsure(f));
  if (o.holes.length) {
    lines.push(`${many(o.holes.length, "hole")} proved`);
    for (const h of o.holes) lines.push(`  ${h.n}. ${h.sentence}${h.rule ? `\n     ${h.rule.file}:${h.rule.line}` : ""}`);
    lines.push("Sentinly can't know what a project shares on purpose. Check each one against its README and docs first.");
  } else lines.push(o.unsettled.length || o.untried.length || unsure.length ? "Unsure: no hole proved for sure" : "No holes found");
  if (o.unsettled.length) {
    lines.push("", `${many(o.unsettled.length, "result")} you'd have to judge: it works, both times, and it could be on purpose`);
    for (const u of o.unsettled) lines.push(`  - ${u.sentence} ${u.kind === "role" ? `Fine if ${u.about} is staff.` : u.kind === "public" ? "Fine if that's meant to be public." : "Fine if that's meant for everyone signed in."}`);
  }
  if (o.untried.length) {
    lines.push("", `${many(o.untried.length, "action")} Sentinly is unsure about, because ${o.untried.length === 1 ? "it" : "they"} couldn't be tried. There may be a hole in ${o.untried.length === 1 ? "it" : "them"}`);
    for (const u of o.untried.slice(0, 10)) lines.push(`  - ${u.action}: ${u.why}`);
    if (o.untried.length > 10) lines.push(`  - and ${o.untried.length - 10} more, in the results`);
  }
  if (unsure.length) {
    lines.push("", `${many(unsure.length, "result")} Sentinly is unsure about: the rules let it through, and whether that's a hole depends on the code that reads it`);
    for (const f of unsure) lines.push(`  - ${f.sentence}`);
  }
  if (o.dropped.length) {
    lines.push("", `${many(o.dropped.length, "result")} dropped, because ${o.dropped.length === 1 ? "it" : "they"} didn't happen every time`);
    for (const d of o.dropped) lines.push(`  - ${d}`);
  }
  if (small.length) lines.push("", `${many(small.length, "smaller thing")} to look at, which ${small.length === 1 ? "isn't a hole" : "aren't holes"} by ${small.length === 1 ? "itself" : "themselves"}. In the results.`);
  if (o.limits.length) lines.push("", ...o.limits);
  if (o.changed) lines.push("", "This clone has changes that aren't committed, so check that a finding isn't from those.");
  lines.push("", `Results: ${o.folder}`);
  if (o.holes.length) lines.push("Nothing was sent to anyone. If the project has a security policy, follow it: a hole is reported in private first.");
  return lines.join("\n");
}
