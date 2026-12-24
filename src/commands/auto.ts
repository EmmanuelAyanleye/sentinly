// `sentinly`, with nothing after it. The first time: work the app out on a throwaway copy, write
// sentinly.yml, map, open the report. After that: run again and show what changed. The
// developer's own app, database and settings are never used or touched.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { stringify } from "yaml";
import { findBlanks } from "../config/blanks.js";
import { ensureGitignore, STATE_DIR } from "../config/confirm.js";
import { assumptionsOf, isSettled, noteDecision, openActions, saveDecisions, YOU_SAID, type Assumption, type Decision } from "../config/assumptions.js";
import { DEFAULT_CONFIG, loadConfig, type LoadedConfig } from "../config/load.js";
import { routeBodies } from "../copy/bodies.js";
import { checkStart, CopyError, makeCopy, NotStartedError, startCopy, UnguardedError, unwatchedIn } from "../copy/copy.js";
import { configFrom, explore, ExploreError, StopError } from "../copy/explore.js";
import { apiIn, findApi, withoutServer, type ApiProject } from "../copy/project.js";
import { startFolder } from "../copy/folder.js";
import { copyLimits } from "../copy/run.js";
import { publicGuesser } from "../copy/public.js";
import { writeSettings } from "../copy/settings.js";
import { buildEntries, type LockEntry } from "../lock/entries.js";
import { lockPath } from "../lock/file.js";
import { groupFindings, withoutEffect } from "../report/findings.js";
import { article, sentence } from "../report/hints.js";
import { formatCheck, runCheck, type CheckOutcome } from "./check.js";
import { applyFixes, FixError } from "./fix.js";
import { detectFramework, MAYBE_STAFF, STAFF_LIKE } from "./init.js";
import { runMap, type MapOutcome } from "./map.js";
import type { RunResult } from "../run/engine.js";

/** Something the developer has to know or do. The message is the whole story, in plain words. */
export class AutoError extends Error {}

export interface AutoOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Take the safe answer to every question. */
  yes?: boolean;
  /** How the app starts, when Sentinly can't tell: the command, and the folder to run it in. */
  start?: string;
  folder?: string;
  log?: (line: string) => void;
  /** What a run logs in detail, for --verbose. */
  detail?: (line: string) => void;
  /** Ask the developer. Left out when nobody can answer. */
  ask?: (question: string) => Promise<string>;
  /** Ids of guesses somebody says are wrong, or right: saved before the run. */
  fix?: string[];
  right?: string[];
}

export interface AutoOutcome {
  /** "map" the first time, "check" from then on. */
  kind: "map" | "check";
  map?: MapOutcome;
  check?: CheckOutcome;
  /** False when it ran against the developer's own app: a sentinly.yml with no start, or --url. */
  copy: boolean;
  /** The app's address, when it was their own. */
  url?: string;
  /** What Sentinly worked out by itself about who may do what, and who has checked it. */
  assumptions: Assumption[];
  /** What --fix and --right saved, in sentences. */
  saved?: string[];
  report: string;
  exit: 0 | 1;
}

export async function askInTerminal(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  rl.on("SIGINT", () => process.exit(130));
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

const GUIDED = "For now, set it up with: sentinly init";

/** --folder, from the project's folder. Only one that's in the copy will do. */
function folderOf(dir: string, given: string): string {
  const folder = startFolder(dir, given);
  if (folder === undefined) throw new AutoError(`${given} is outside this project, so it isn't in the copy Sentinly makes. Nothing was started or changed. Run sentinly in the project's own folder, or give a folder inside it, like: sentinly --folder server`);
  if (!statSync(join(dir, folder), { throwIfNoEntry: false })?.isDirectory()) throw new AutoError(`There's no folder ${given} here. Nothing was started or changed.`);
  return folder;
}

function projectOf(dir: string, given?: string): ApiProject {
  const folder = given === undefined ? undefined : folderOf(dir, given);
  const there = folder === undefined ? undefined : apiIn(dir, folder);
  if (there) return there;
  const project = findApi(dir);
  if (project && folder !== undefined) project.folder = folder;
  if (project) return project;
  const framework = detectFramework(dir);
  if (["fastapi", "django", "supabase"].includes(framework)) {
    const name = { fastapi: "FastAPI", django: "Django", supabase: "Supabase" }[framework as "fastapi"];
    throw new AutoError(`This is a ${name} project, and the one-command way only knows Node.js servers so far. Sentinly has a ${name} helper that fills everything in: run sentinly init, then sentinly map.`);
  }
  // sentinly init has nothing to work with in these either.
  const none = framework === "unknown" ? withoutServer(dir) : undefined;
  const elsewhere = "If its API is in another folder or project, run sentinly there.";
  if (none === "firebase") throw new AutoError(`This is a Firebase project without a server of its own: the browser talks to the database, and its security rules decide who may do what. Sentinly tests servers, and can't test Firebase rules yet, so there's nothing here for it to run. ${elsewhere}`);
  if (none === "functions") throw new AutoError(`This is a Firebase project: its server code is Cloud Functions, and security rules decide who may use its data. Sentinly can't test either of those yet. ${elsewhere}`);
  if (none === "pages") throw new AutoError(`These are web pages without a server of their own. Sentinly tests what each kind of user may do in an API, so there's nothing here for it to run. ${elsewhere}`);
  throw new AutoError(`Sentinly couldn't find an API here: a Node.js server with routes like app.get("/things"). Run it in the project's folder. ${GUIDED}`);
}

/** The commands Sentinly may try: the ones it can run with its protection on. Decided before anything is started. */
function startsOf(dir: string, project: ApiProject, options: AutoOptions): string[] {
  const all = options.start ? [options.start] : project.commands;
  if (!all.length) throw new AutoError('Sentinly couldn\'t tell how your app starts. Say how, like: sentinly --start "node server.js"');
  let why: string | undefined;
  const commands = all.filter((command) => {
    try {
      checkStart(dir, { command, folder: project.folder, prepare: project.prepare });
      return true;
    } catch (err) {
      if (!(err instanceof NotStartedError)) throw err;
      why ??= err.message;
      return false;
    }
  });
  if (!commands.length) throw new AutoError(`${why}.\nNothing was started or changed. If your app can start with plain Node.js, say how: sentinly --start "node server.js". ${GUIDED}`);
  return commands;
}

/** Start a copy and work the app out on it. A second go, with stand-in settings, when the app needs a .env. */
async function workOutApp(dir: string, project: ApiProject, options: AutoOptions, log: (l: string) => void, detail: (l: string) => void) {
  const commands = startsOf(dir, project, options);
  const problems: string[] = [];
  const unwatched = new Set<string>();
  for (const standIn of [false, true]) {
    for (const command of commands) {
      const files = makeCopy(dir);
      try {
        if (standIn && !writeSettings(dir, files.dir, [project.folder]).length) continue;
        detail(`Trying: ${command}${standIn ? ", with stand-in settings" : ""}`);
        const bodies = routeBodies(files, project);
        const copy = await startCopy(files, { command, folder: project.folder, prepare: project.prepare, env: project.limits });
        try {
          if (!standIn || problems.length) log("Your app's copy is running. Working out how it signs people up and in");
          const found = await explore(copy, project, bodies, detail);
          if (copy.problem()) throw new UnguardedError(copy.problem());
          return { found, command, standIn };
        } catch (err) {
          throw copy.problem() ? new UnguardedError(copy.problem()) : err;
        } finally {
          await copy.stop();
        }
      } catch (err) {
        if (err instanceof NotStartedError) throw new AutoError(`${err.message}.\nNothing was started or changed. ${GUIDED}`);
        if (err instanceof StopError) throw new AutoError(`${err.message}. Nothing of yours was changed. Run Sentinly with a newer Node, or use its single-file download, which has one inside: https://github.com/EmmanuelAyanleye/sentinly/releases/latest`);
        if (err instanceof UnguardedError) throw new AutoError(`${err.message}. ${GUIDED}`);
        if (!(err instanceof CopyError || err instanceof ExploreError)) throw err;
        problems.push(err.message);
        detail(err.message);
      } finally {
        for (const name of unwatchedIn(files)) unwatched.add(name);
        files.remove();
      }
    }
  }
  const [first, ...rest] = [...new Set(problems)];
  const exploring = rest.at(-1) ?? first!;
  throw new AutoError(`Sentinly couldn't work your app out by itself: ${exploring}\n${unwatched.size ? copyLimits({ unwatched: [...unwatched] })[0] : "Nothing of yours was changed."} ${options.start ? "" : 'If it starts another way, say how: sentinly --start "<command>". '}${GUIDED}`);
}

/** Which kinds of user may see other people's things, from their names. A name that could be either counts as not. */
export function guessRoles(roles: string[]): Decision[] {
  if (roles.length < 2) return [];
  return roles.map((role) => {
    const guess = (decided: boolean, confidence: "high" | "low", reason: string): Decision => ({ about: role, decided, confidence, reason, by: "guess" });
    if (STAFF_LIKE.test(role)) return guess(true, "high", "the name is a word for staff");
    return MAYBE_STAFF.test(role) ? guess(false, "low", "the name could be staff, or a customer") : guess(false, "high", "the name isn't a word for staff");
  });
}

/**
 * Settle what's meant to be public, once the run has shown what works without signing in.
 * The first time, sure guesses are used, and a person is asked about unsure ones that matter. Later,
 * a guess is only shown: something that opened up since is news, whatever the code says about it.
 */
function settlePublic(options: { first: boolean; ask?: AutoOptions["ask"]; log: (l: string) => void }) {
  return async (result: RunResult, loaded: LoadedConfig): Promise<void> => {
    const { config, dir, path } = loaded;
    const entries = buildEntries(result.tries, config);
    const open = openActions(entries).filter((action) => !isSettled(config, action));
    if (!open.length && !options.first) return;
    const guess = publicGuesser(dir, config.start?.folder ?? ".", new URL(config.app.url).pathname.replace(/\/+$/, ""));
    const decisions = open.map((action): Decision => {
      const tries = result.tries.filter((t) => t.action === action && t.role === "anonymous" && t.result === "allowed");
      const g = guess(action, { privateFields: tries.some((t) => t.notes?.includes("private_field")), accountData: tries.some((t) => t.leaks.length > 0) });
      return { about: action, decided: g.public, confidence: g.confidence, reason: g.reason, by: "guess" };
    });
    if (!options.first) {
      for (const d of decisions) {
        noteDecision(config, d.decided ? { ...d, decided: false, confidence: "low", reason: `it wasn't in your sentinly.yml, so it isn't counted as public, though ${d.reason}` } : d);
      }
      return;
    }
    const red = entries.filter((e) => e.colour === "red");
    // Only what changes the findings is worth a question.
    const unsureRoles = Object.entries(config.assumptions?.roles ?? {})
      .filter(([role, a]) => a.by === "guess" && a.confidence === "low" && !a.allowed && red.some((e) => e.role === role && e.target.startsWith("other")))
      .map(([role, a]): Decision => ({ about: role, decided: false, confidence: "low", reason: a.reason, by: "guess" }));
    const toAsk = options.ask ? [...decisions.filter((d) => d.confidence === "low" && red.some((e) => e.action === d.about)), ...unsureRoles] : [];
    if (toAsk.length) options.log(`Sentinly isn't sure about ${toAsk.length === 1 ? "one thing" : `${toAsk.length} things`}. Press Enter if you aren't either:`);
    for (const d of toAsk) {
      const question = d.about.includes(" ") ? `Anyone can ${sayRoute(d.about)}, without signing in. On purpose?` : `Is ${article(d.about)} ${d.about} staff, who may see and change everyone's things?`;
      const answer = await options.ask!(`  ${question} (y/n) `);
      if (/^[yn]/i.test(answer)) Object.assign(d, { decided: /^y/i.test(answer), confidence: "high", reason: YOU_SAID, by: "you" });
    }
    saveDecisions(path, config, [...decisions, ...unsureRoles.filter((d) => d.by === "you")]);
  };
}

/** "GET /jobs/{jobId}" → "see any job (GET /jobs/{jobId})". */
function sayRoute(route: string): string {
  const [method, path] = route.split(" ") as [string, string];
  const parts = path.split("/").filter((p) => p && !p.startsWith("{"));
  const name = (parts.at(-1) ?? "page").replace(/[-_]/g, " ");
  const one = name.replace(/ies$/, "y").replace(/s$/, "");
  const what = method === "POST" ? `add ${article(one)} ${one}` : path.endsWith("}") ? `see any ${one}` : `see everyone's ${name}`;
  return `${what} (${route})`;
}

const HEADER = `# Written by Sentinly, which worked all of this out on a throwaway copy of your app.
# Nothing needs filling in. Run sentinly again to see what changed since the last time.
# assumptions says why it decided what it did. To correct one: sentinly --fix <id>, from the report.
`;

export async function runAuto(options: AutoOptions = {}): Promise<AutoOutcome> {
  const dir = options.cwd ?? process.cwd();
  const log = options.log ?? (() => {});
  const detail = options.detail ?? (() => {});
  const path = join(dir, DEFAULT_CONFIG);
  const env = options.env ?? process.env;

  const corrections = options.fix?.length || options.right?.length ? { wrong: options.fix ?? [], right: options.right ?? [] } : undefined;

  if (existsSync(path) && !findBlanks(readFileSync(path, "utf8")).length) {
    const loaded = loadConfig(DEFAULT_CONFIG, dir, env);
    const saved = corrections ? applyFixes(loaded, corrections) : undefined;
    for (const line of saved ?? []) log(line);
    const again = existsSync(lockPath(dir));
    log(again ? "Running again, to see what changed" : "Using your sentinly.yml");
    const copy = Boolean(loaded.config.start);
    if (!copy) log(`There's no copy this time: ${env.SENTINLY_URL ? "with an address given" : "your sentinly.yml has no start"}, Sentinly uses your own app, running at ${loaded.config.app.url}`);
    const shared = { cwd: dir, env, log: detail, ...(copy ? {} : { confirm: { yes: Boolean(options.yes), ...(options.ask ? {} : { interactive: false }) } }) };
    const where = { copy, ...(copy ? {} : { url: loaded.config.app.url }), ...(saved ? { saved } : {}) };
    // Only in a file Sentinly wrote, and only until there's a first map, does a guess count by itself.
    const decide = settlePublic({ first: !again && copy && Boolean(loaded.config.assumptions), ask: options.yes ? undefined : options.ask, log });
    if (again) {
      const check = await runCheck({ ...shared, decide });
      return { kind: "check", check, ...where, assumptions: check.assumptions, report: check.report, exit: check.exit };
    }
    const map = await runMap({ ...shared, decide });
    return { kind: "map", map, ...where, assumptions: map.assumptions, report: map.report, exit: 0 };
  }

  if (corrections) throw new FixError("There's nothing to correct yet: Sentinly hasn't mapped this app. Run sentinly first.");
  const project = projectOf(dir, options.folder);
  if (project.serverDatabase) {
    throw new AutoError(`Your app keeps its data in ${project.serverDatabase}. The one-command way needs a database it can throw away, and so far it can only do that for apps whose database is a file. Nothing was started or changed. ${GUIDED}`);
  }
  startsOf(dir, project, options);
  log(`Found your API${project.folder === "." ? "" : ` in ${project.folder}/`}: ${project.detected.routes.length} routes`);
  log("Starting a throwaway copy of it, on an empty database. Your own app and data aren't used");
  const { found, command, standIn } = await workOutApp(dir, project, options, log, detail);

  ensureGitignore(dir);
  if (existsSync(path)) {
    // Blanks nobody filled in, from an earlier init: kept, not thrown away.
    mkdirSync(join(dir, STATE_DIR), { recursive: true });
    renameSync(path, join(dir, STATE_DIR, "unfinished-sentinly.yml"));
    log("Your unfinished sentinly.yml is kept as sentinly/unfinished-sentinly.yml");
  }
  writeFileSync(path, HEADER + stringify(configFrom(project, { command, standIn }, found, guessRoles(found.roles)), { lineWidth: 0 }));
  log(`Trying every action as two of each kind of user (${found.roles.join(", ")}) and as someone signed out`);
  const map = await runMap({ cwd: dir, env, log: detail, force: true, decide: settlePublic({ first: true, ask: options.yes ? undefined : options.ask, log }) });
  return { kind: "map", map, copy: true, assumptions: map.assumptions, report: map.report, exit: 0 };
}

const many = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : one.endsWith("s") ? "es" : "s"}`;

/** Short: how many guesses, how many aren't sure, and what to type when one is wrong. */
export function sayAssumptions(all: Assumption[]): string[] {
  const guesses = all.filter((a) => a.by === "guess");
  if (!guesses.length) return [];
  const unsure = guesses.filter((a) => a.confidence === "low");
  const [actions, roles] = [guesses.filter((a) => a.kind === "public").length, guesses.filter((a) => a.kind === "role").length];
  const about = [actions ? `${many(actions, "guess")} about what's public` : "", roles ? `${many(roles, "guess")} about who's staff` : ""].filter(Boolean).join(" and ");
  const lines = [`Sentinly made ${about}. ${unsure.length ? `${unsure.length} ${unsure.length === 1 ? "is" : "are"} unsure. ` : ""}Check them in the report.`];
  for (const a of unsure.slice(0, 3)) lines.push(`  ? ${a.kind === "public" ? `${a.about} counts as not public. If it's meant to be` : `${a.about} counts as not staff. If it is`}: npx sentinly --fix ${a.id}`);
  if (unsure.length < guesses.length) lines.push("If one is wrong: npx sentinly --fix <id>, with its id from the report.");
  return lines;
}

function sayRisky(entries: LockEntry[], assumptions: Assumption[]): string[] {
  const red = entries.filter((e) => e.colour === "red");
  // Clean only because of a guess isn't clean yet.
  if (!red.length) return [assumptions.some((a) => a.by === "guess" && a.hides) ? "Nothing looks risky, as long as Sentinly's guesses are right." : "Nothing looks risky."];
  // One line per action: the same hole often shows up several ways.
  const byAction = new Map<string, LockEntry[]>();
  for (const e of red) byAction.set(e.action, [...(byAction.get(e.action) ?? []), e]);
  const lines = ["", `${many(byAction.size, "action")} look${byAction.size === 1 ? "s" : ""} risky:`];
  for (const [, list] of [...byAction].slice(0, 10)) lines.push(`  ✗ ${sentence(list[0]!)}${list.length > 1 ? ` (and ${list.length - 1} more like it)` : ""}`);
  if (byAction.size > 10) lines.push(`  … and ${byAction.size - 10} more, in the report`);
  return lines;
}

export function formatAuto(o: AutoOutcome): string {
  const own = `This ran against your own app at ${o.url}, not a copy.`;
  const guesses = sayAssumptions(o.assumptions);
  if (o.kind === "check") {
    // After a correction, what's risky now is the news. Otherwise it's only what changed.
    const now = o.saved ? [...sayRisky(o.check!.now, o.assumptions), ""] : [];
    return [...now, formatCheck(o.check!), ...(o.copy ? [] : [own]), ...guesses].join("\n").replace(/^\n+/, "");
  }
  const { result, written } = o.map!;
  const entries = written.lock.entries;
  const yellow = entries.filter((e) => e.colour === "yellow");
  const lines = ["", `${many(result.actions.length, "action")} tried in ${many(result.tries.filter((t) => t.result !== "skipped").length, "way")}.`];
  lines.push(...sayRisky(entries, o.assumptions));
  const looks = groupFindings(yellow).length;
  if (looks) lines.push(`${many(looks, "thing")} worth a look, in the report.`);
  const quiet = withoutEffect(entries).length;
  if (quiet) lines.push(`${many(quiet, "action")} had nothing to change on a new record, so ${quiet === 1 ? "its" : "their"} effect wasn't checked. The report says what would show it.`);
  lines.push(...copyLimits(result));
  if (result.skipped.length) lines.push(`${many(result.skipped.length, "action")} not tried. The report says why.`);
  if (guesses.length) lines.push("", ...guesses);
  lines.push("", `Report: ${o.report}`);
  if (o.copy) lines.push(`The copy is deleted, and ${result.unwatched?.length ? "nothing Sentinly could watch touched your app and data" : "your app and data weren't touched"}. Run sentinly again any time to see what changed.`);
  else {
    lines.push(own);
    if (result.leftovers.length) lines.push(`Couldn't clean up: ${result.leftovers.join("; ")}`);
    lines.push("Run sentinly again any time to see what changed.");
  }
  return lines.join("\n");
}
