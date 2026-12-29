// Getting somebody else's repo ready to be tested: a copy of what Git tracks, a yes from the developer,
// and Docker, or this computer when that's what they chose. What's tested, and how often, is up to `use`.
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { shareable } from "../ai/share.js";
import type { BackendInput, Case } from "../firebase/backend.js";
import { AutoError, canRun, CantStartError } from "../commands/auto.js";
import { stopWithUs } from "../copy/copy.js";
import { plain } from "../said.js";
import { ME } from "../version.js";
import { installedIn, testOnComputer } from "./computer.js";
import { dockerProblem, inDocker } from "./docker.js";
import type { GitHubOptions } from "./github.js";
import { ContributeError, copyTracked, InstallError, mayUse22, needsPackages, nodeFor, NotStartedError, printOf, repoAt, stepsFor, type Repo } from "./source.js";
import { folderFor, hasAgreed, rememberAgreed } from "./store.js";
import type { Hooks, Tested, TestInput } from "./test.js";

/** One test of the repo, on a fresh copy. */
export type Test = (input: TestInput, hooks: Hooks) => Promise<Tested>;
/** The project's own Firebase functions, run on some records: twice, each time on a fresh copy. */
export type Backend = (input: BackendInput) => Promise<Case[][]>;

export interface ContributeOptions {
  cwd?: string;
  /** Where .sentinly goes. The home folder, unless a test says otherwise. */
  home?: string;
  /** Don't ask before running a new repo inside Docker. Says nothing about running it without, or about an AI. */
  yes?: boolean;
  /** Run it on this computer itself: the clear yes, for somebody who can't be asked. */
  withoutDocker?: boolean;
  start?: string;
  folder?: string;
  log?: (line: string) => void;
  detail?: (line: string) => void;
  ask?: (question: string) => Promise<string>;
  /** Asked before files go to an AI, whatever `yes` says. Without somebody to ask, nothing goes. */
  askAi?: (question: string) => Promise<string>;
  /** How GitHub is asked. For tests, somebody who answers in its place. */
  github?: GitHubOptions;
  /** For tests: what Docker is like here, and one test of the repo. */
  docker?: () => Promise<string | undefined>;
  runs?: <T>(repo: Repo, use: (test: Test) => Promise<T>) => Promise<T>;
  backend?: Backend;
  /** Where the AI's key and address are, when there are any. The shell's, unless a test says otherwise. */
  env?: NodeJS.ProcessEnv;
}

/** The repo, ready to be tested. */
export interface Ready {
  repo: Repo;
  /** Where this repo's results are kept. */
  results: string;
  /** A copy of the files Git tracks. */
  files: string;
  /** The app's folder in it, and whether it's Firestore rules that get tested. */
  what: { folder: string; firebase: boolean };
  docker: boolean;
  input: TestInput;
  hooks: Hooks;
  test: Test;
  /** Only with Docker, and Firestore rules. */
  backend?: Backend;
}

/** The repo as it is now, read from a copy of what Git tracks: its print, and what an AI may see of it. */
export function lookAt(root: string): { print: string; open: Map<string, string> } {
  const temp = mkdtempSync(join(tmpdir(), "sentinly-repo-"));
  const remove = () => rmSync(temp, { recursive: true, force: true });
  const forget = stopWithUs(remove);
  try {
    const files = join(temp, "repo");
    copyTracked(root, files);
    return { print: printOf(files), open: shareable(root, files) };
  } finally {
    forget();
    remove();
  }
}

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
    if (err instanceof AutoError) throw new (err instanceof CantStartError ? NotStartedError : ContributeError)(`Sentinly can't test ${plain(repo.name)}. None of its code was run.\n${forContribute(err.message)}`);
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

/**
 * Copy the repo, get a yes, and give `use` a way to test it. Everything made for it is gone afterwards.
 * `look` sees the copy first, before anything is asked or run.
 */
export async function withTests<T>(options: ContributeOptions, use: (ready: Ready) => Promise<T>, look: (found: Pick<Ready, "repo" | "results" | "files">) => void = () => {}): Promise<T> {
  const log = options.log ?? (() => {});
  const detail = options.detail ?? (() => {});
  const repo = repoAt(options.cwd ?? process.cwd());
  const results = folderFor(repo, options.home ?? homedir());
  const temp = mkdtempSync(join(tmpdir(), "sentinly-repo-"));
  const remove = () => rmSync(temp, { recursive: true, force: true });
  const forget = stopWithUs(remove);
  try {
    const files = join(temp, "repo");
    copyTracked(repo.root, files);
    look({ repo, results, files });
    const what = whatIsIt(files, repo, options);
    const useDocker = await agree(repo, results, options, log);

    const input: TestInput = { ...(options.start ? { start: options.start } : {}), ...(options.folder ? { folder: options.folder } : {}), ...(options.ask ? {} : { yes: true }) };
    const hooks: Hooks = { log: (l) => log(forContribute(l)), detail: (l) => detail(plain(l)), ...(options.ask ? { ask: (q: string) => options.ask!(q.replace(/\S[\s\S]*\S/, (all) => forContribute(all))) } : {}) };
    const inBackend: Backend = (i) =>
      // A Docker run of its own: only now is it known that the packages of the functions are needed.
      inDocker({ files, node: 24, firebase: true, steps: stepsFor(files, i.folder) }, log, detail, async (runs) => {
        const quiet = { log: detail, detail };
        return [await runs.backend(i, quiet), await runs.backend(i, quiet)];
      });
    const backend = what.firebase ? (options.backend ?? (useDocker && !options.runs ? inBackend : undefined)) : undefined;
    const ready = (test: Test, buildFailed?: string): Ready => ({
      repo, results, files, what, docker: useDocker, input, hooks, ...(backend ? { backend } : {}),
      test: async (i, h) => {
        try {
          return await test(i, h);
        } catch (err) {
          if (!(err instanceof ContributeError || err instanceof AutoError)) throw err;
          throw new (err instanceof NotStartedError || err instanceof CantStartError ? NotStartedError : ContributeError)(`Sentinly couldn't test ${plain(repo.name)}.\n${forContribute(err.message)}${buildFailed ? `\nIts build failed before that:\n${buildFailed}` : ""}`);
        }
      },
    });

    if (options.runs) return await options.runs(repo, (test) => use(ready(test)));
    if (!useDocker) {
      if (!what.firebase && needsPackages(files, what.folder) && !installedIn(repo.root).length) throw new ContributeError(`The packages ${plain(repo.name)} needs aren't installed, and Sentinly won't install them on your computer: that runs code from every one of them. With Docker, it does that where it can't reach your files.`);
      return await use(ready((i, h) => testOnComputer(repo.root, i, h)));
    }
    const job = { files, node: what.firebase ? (24 as const) : nodeFor(files, what.folder), firebase: what.firebase, steps: what.firebase ? [] : stepsFor(files, what.folder) };
    const run = (node: 22 | 24) => inDocker({ ...job, node }, log, detail, (runs) => use(ready(runs.test, runs.buildFailed)));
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
