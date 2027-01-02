// `sentinly`, with nothing after it. The first time: work the app out on a throwaway copy, write
// sentinly.yml, map, open the report. After that: run again and show what changed. The
// developer's own app, database and settings are never used or touched.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { stringify } from "yaml";
import { fillValue } from "../auth/template.js";
import { findBlanks } from "../config/blanks.js";
import { ensureGitignore, STATE_DIR } from "../config/confirm.js";
import { assumptionsOf, isSettled, noteDecision, openActions, openToUsers, saveDecisions, YOU_SAID, type Assumption, type Decision } from "../config/assumptions.js";
import { DEFAULT_CONFIG, loadConfig, type LoadedConfig } from "../config/load.js";
import { runsApart } from "../config/schema.js";
import { routeBodies } from "../copy/bodies.js";
import { checkStart, CopyError, makeCopy, NotStartedError, startCopy, UnguardedError, unwatchedIn } from "../copy/copy.js";
import { isExample, otherLanguage } from "../copy/cant.js";
import { adminFromSettings, CantTestError, ClosedError, configFrom, explore, ExploreError, needsSignIn, StopError } from "../copy/explore.js";
import { cantGuard } from "../copy/scripts.js";
import { apiIn, findApi, withoutServer, type ApiProject } from "../copy/project.js";
import { startFolder } from "../copy/folder.js";
import { copyLimits, withWhatItPrinted } from "../copy/run.js";
import { RequestError } from "../http.js";
import { peopleOf } from "../copy/people.js";
import { publicGuesser } from "../copy/public.js";
import { settingsFor, writeSettings } from "../copy/settings.js";
import { WHOSE_NO_VERDICT } from "../auth/whose.js";
import { readProject } from "../firebase/check.js";
import { findTools, EmulatorError } from "../firebase/emulator.js";
import { firestoreGuesser, namedAccounts } from "../firebase/guess.js";
import { ruleKey } from "../firebase/run.js";
import { findFirebase, NoRulesError, type FirebaseProject } from "../firebase/project.js";
import { buildEntries, type LockEntry } from "../lock/entries.js";
import { lockPath } from "../lock/file.js";
import { groupFindings, sayNothingShown, withoutEffect } from "../report/findings.js";
import { article, listed, ruleAt, ruleSentence, sentence } from "../report/hints.js";
import { formatCheck, runCheck, type CheckOutcome } from "./check.js";
import { applyFixes, FixError } from "./fix.js";
import { detectFramework, MAYBE_STAFF, STAFF_LIKE } from "./init.js";
import { isUnplaced } from "../actions/types.js";
import { runMap, type MapOutcome } from "./map.js";
import type { RunResult } from "../run/engine.js";
import { ME } from "../version.js";
import { withoutTheirId, type Sent } from "../run/results.js";

/** Something the developer has to know or do. The message is the whole story, in plain words. */
export class AutoError extends Error {}
/** It couldn't be started, or found. Somebody who knows the app could say how. */
export class CantStartError extends AutoError {}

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
  /** Keep the start of each answer in the result, for a report on somebody else's project. */
  keepAnswers?: boolean;
  /** See MapOptions. Only with a sentinly.yml that's there. */
  again?: Sent[];
}

export interface AutoOutcome {
  /** "map" the first time, "check" from then on. */
  kind: "map" | "check";
  map?: MapOutcome;
  check?: CheckOutcome;
  /** False when it ran against the developer's own app: a sentinly.yml with no start, or --url. */
  copy: boolean;
  /** It tested Firestore rules in Firebase's emulator. */
  firebase?: true;
  /** The app's address, when it was their own. */
  url?: string;
  /** What Sentinly worked out by itself about who may do what, and who has checked it. */
  assumptions: Assumption[];
  /** What --fix and --right saved, in sentences. */
  saved?: string[];
  report: string;
  /** 2 when the app stopped answering before the end, and there's nothing else to say. */
  exit: 0 | 1 | 2;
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

const GUIDED = `For now, set it up with: ${ME} init`;

/** --folder, from the project's folder. Only one that's in the copy will do. */
function folderOf(dir: string, given: string): string {
  const folder = startFolder(dir, given);
  if (folder === undefined) throw new AutoError(`${given} is outside this project, so it isn't in the copy Sentinly makes. Nothing was started or changed. Run ${ME} in the project's own folder, or give a folder inside it, like: ${ME} --folder server`);
  if (!statSync(join(dir, folder), { throwIfNoEntry: false })?.isDirectory()) throw new AutoError(`There's no folder ${given} here. Nothing was started or changed.`);
  return folder;
}

function projectOf(dir: string, given?: string): ApiProject {
  const folder = given === undefined ? undefined : folderOf(dir, given);
  const there = folder === undefined ? undefined : apiIn(dir, folder);
  if (there) return there;
  const project = findApi(dir);
  const language = given === undefined ? otherLanguage(dir) : undefined;
  if (project && language && isExample(project.folder)) {
    throw new AutoError(`This project is written in ${language}, and the one-command way only knows Node.js servers so far. The only Node.js server in it is an example, in ${project.folder}. To test that one, run ${ME} --folder ${project.folder}. ${GUIDED}`);
  }
  if (project && folder !== undefined) project.folder = folder;
  if (project) return project;
  const framework = detectFramework(dir);
  if (["fastapi", "django", "supabase"].includes(framework)) {
    const name = { fastapi: "FastAPI", django: "Django", supabase: "Supabase" }[framework as "fastapi"];
    throw new AutoError(`This is a ${name} project, and the one-command way only knows Node.js servers so far. Sentinly has a ${name} helper that fills everything in: run ${ME} init, then ${ME} map.`);
  }
  // sentinly init has nothing to work with in these either.
  const none = framework === "unknown" ? withoutServer(dir) : undefined;
  const elsewhere = `If its API is in another folder or project, run ${ME} there.`;
  if (none === "firebase") throw new AutoError(`This is a Firebase project without Firestore rules in it. Of Firebase, Sentinly tests Firestore's security rules so far, not Realtime Database or Storage, so there's nothing here for it to run. If your Firestore rules are only in the Firebase console, copy them into firestore.rules and run ${ME} again. ${elsewhere}`);
  if (none === "functions") throw new AutoError(`This is a Firebase project whose server code is Cloud Functions, without Firestore rules in it. Of Firebase, Sentinly tests Firestore's security rules so far, so there's nothing here for it to run. If your Firestore rules are only in the Firebase console, copy them into firestore.rules and run ${ME} again. ${elsewhere}`);
  if (none === "pages") throw new AutoError(`These are web pages without a server of their own. Sentinly tests what each kind of user may do in an API, so there's nothing here for it to run. ${elsewhere}`);
  if (language) throw new AutoError(`This project is written in ${language}, and the one-command way only knows Node.js servers so far. If it has one too, run ${ME} in that folder. ${GUIDED}`);
  throw new CantStartError(`Sentinly couldn't find an API here: a Node.js server with routes like app.get("/things"). Run it in the project's folder. ${GUIDED}`);
}

const desktopOnly = (what: string) => `This is a desktop app: its server only starts with the app's window, in ${what}, and Sentinly can only start a plain Node.js server. If the server can start without the window, say how: ${ME} --start "node server.js". ${GUIDED}`;

/** The commands Sentinly may try: the ones it can run with its protection on. Decided before anything is started. */
function startsOf(dir: string, project: ApiProject, options: AutoOptions): string[] {
  const all = options.start ? [options.start] : project.commands;
  if (project.desktop && !options.start) throw new CantStartError(desktopOnly(project.desktop));
  if (!all.length) throw new CantStartError(`Sentinly couldn't tell how your app starts. Say how, like: ${ME} --start "node server.js"`);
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
  if (!commands.length) throw new CantStartError(`${why}.\nNothing was started or changed. If your app can start with plain Node.js, say how: ${ME} --start "node server.js". ${GUIDED}`);
  return commands;
}

/** Start a copy and work the app out on it. A second go, with stand-in settings, when the app needs a .env. */
async function workOutApp(dir: string, project: ApiProject, options: AutoOptions, log: (l: string) => void, detail: (l: string) => void) {
  const commands = startsOf(dir, project, options);
  const problems: string[] = [];
  const started: string[] = [];
  const unwatched = new Set<string>();
  // An app that makes its first admin from its settings is only given some when it needs them.
  const people = peopleOf(project);
  const names = Object.keys(people.settings?.values ?? {});
  const always = names.length > 0 && !project.detected.signup && !people.setup.length;
  const ways = [false, true].flatMap((standIn) => commands.flatMap((command) => (names.length ? (always ? [true] : [false, true]) : [false]).map((withAdmin) => ({ standIn, command, withAdmin }))));
  let needsAdmin = always;
  for (const { standIn, command, withAdmin } of ways) {
    if (withAdmin && !needsAdmin) continue;
    const files = makeCopy(dir);
    try {
      const settings = standIn ? writeSettings(dir, files.dir, [project.folder]) : [];
      if (standIn && !settings.length) continue;
      detail(`Trying: ${command}${standIn ? ", with stand-in settings" : ""}${withAdmin ? `, with a made-up first admin in ${names.join(" and ")}` : ""}`);
      const bodies = routeBodies(files, project);
      const given = withAdmin ? adminFromSettings(project, bodies) : undefined;
      const copy = await startCopy(files, { command, folder: project.folder, prepare: project.prepare, env: { ...settingsFor(settings), ...project.limits, ...(given ? (fillValue(given.settings, { ...given.who }) as Record<string, string>) : {}) } });
      try {
        if (!standIn || problems.length || started.length) log("Your app's copy is running. Working out how it signs people up and in");
        const found = await explore(copy, project, bodies, detail, given);
        if (copy.problem()) throw new UnguardedError(copy.problem());
        return { found, command, standIn };
      } catch (err) {
        withWhatItPrinted(err, copy);
        needsAdmin ||= err instanceof ClosedError || names.some((n) => copy.output().includes(n));
        throw copy.problem() ? new UnguardedError(copy.problem()) : err;
      } finally {
        await copy.stop();
      }
    } catch (err) {
      if (err instanceof NotStartedError) throw new AutoError(`${err.message}.\nNothing was started or changed. ${GUIDED}`);
      if (err instanceof StopError) throw new AutoError(`${err.message}. Nothing of yours was changed. Run Sentinly with a newer Node, or use its single-file download, which has one inside: https://github.com/EmmanuelAyanleye/sentinly/releases/latest`);
      if (err instanceof UnguardedError) throw new AutoError(`${err.message}. ${GUIDED}`);
      if (!(err instanceof CopyError || err instanceof ExploreError || err instanceof RequestError)) throw err;
      needsAdmin ||= names.some((n) => err.message.includes(n));
      (err instanceof CopyError ? problems : started).push(err.message);
      detail(err.message);
    } finally {
      for (const name of unwatchedIn(files)) unwatched.add(name);
      files.remove();
    }
  }
  // The one that got furthest says most: an app that started, over one that didn't.
  const exploring = started.at(-1) ?? problems.at(-1)!;
  throw new (started.length ? AutoError : CantStartError)(`Sentinly couldn't work your app out by itself: ${exploring}\n${unwatched.size ? copyLimits({ unwatched: [...unwatched] })[0] : "Nothing of yours was changed."} ${options.start || started.length ? "" : `If it starts another way, say how: ${ME} --start "<command>". `}${GUIDED}`);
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
    if (loaded.firestore) {
      const rule = (action: string) => entries.find((e) => e.action === action && e.pass === "main" && e.rule)?.rule;
      const guess = firestoreGuesser(dir, loaded.firestore);
      const about = (action: string, shared: boolean): Decision => {
        const g = guess(action, rule(action), shared);
        return { about: action, ...(shared ? { shared: true as const } : {}), decided: g.public, confidence: g.confidence, reason: g.reason, by: "guess" };
      };
      const users = openToUsers(entries, config).filter((action) => !isSettled(config, action, "shared"));
      const decisions = [...open.map((a) => about(a, false)), ...users.map((a) => about(a, true))];
      const key = (action: string) => {
        const r = rule(action);
        return r ? ruleKey(r) : action;
      };
      return settle(options, loaded, entries, decisions, (d) => `${d.about.startsWith("GET ")} ${key(d.about)}`);
    }
    if (!open.length && !options.first) return;
    const guess = publicGuesser(dir, config.start?.folder ?? ".", new URL(config.app.url).pathname.replace(/\/+$/, ""));
    const decisions = open.map((action): Decision => {
      const tries = result.tries.filter((t) => t.action === action && t.role === "anonymous" && t.result === "allowed");
      const g = guess(action, { privateFields: tries.some((t) => t.notes?.includes("private_field")), accountData: tries.some((t) => t.leaks.length > 0) });
      return { about: action, decided: g.public, confidence: g.confidence, reason: g.reason, by: "guess" };
    });
    return settle(options, loaded, entries, decisions, (d) => d.about);
  };
}

/** What to do with the guesses: use them, ask about them, or only show them. Ones with the same cause are asked about once. */
async function settle(options: { first: boolean; ask?: AutoOptions["ask"]; log: (l: string) => void }, { config, path, firestore }: LoadedConfig, entries: LockEntry[], decisions: Decision[], causeOf: (d: Decision) => string): Promise<void> {
    if (!options.first) {
      for (const d of decisions) {
        noteDecision(config, d.decided ? { ...d, decided: false, confidence: "low", reason: `it wasn't in your sentinly.yml, so it isn't counted as ${d.shared ? "for everyone signed in" : "public"}, though ${d.reason}` } : d);
      }
      return;
    }
    const red = entries.filter((e) => e.colour === "red");
    // Only what changes the findings is worth a question.
    const unsureRoles = Object.entries(config.assumptions?.roles ?? {})
      .filter(([role, a]) => a.by === "guess" && a.confidence === "low" && !a.allowed && red.some((e) => e.role === role && e.target.startsWith("other")))
      .map(([role, a]): Decision => ({ about: role, decided: false, confidence: "low", reason: a.reason, by: "guess" }));
    const toAsk = options.ask ? [...decisions.filter((d) => d.confidence === "low" && red.some((e) => e.action === d.about)), ...unsureRoles] : [];
    const things = [...new Map(toAsk.map((d) => [causeOf(d), toAsk.filter((x) => causeOf(x) === causeOf(d))])).values()];
    if (things.length) options.log(`Sentinly isn't sure about ${things.length === 1 ? "one thing" : `${things.length} things`}. Press Enter if you aren't either:`);
    for (const same of things) {
      // One document with a stricter rule of its own says best what the question is.
      const d = same.find((x) => firestore?.locked.get(x.about)?.endsWith(` ${x.about.split(" ")[1]}`)) ?? same.at(-1)!;
      const lock = firestore?.locked.get(d.about);
      const though = lock ? `, though ${lock.replace(` about ${d.about.split(" ")[1]}`, " about it")}` : "";
      const route = () => sayRoute(d.about, Boolean(firestore));
      const question = d.shared ? `Anyone signed in can ${route()}, not only its owner${though}. On purpose?` : d.about.includes(" ") ? `Anyone can ${route()}, without signing in${though}. On purpose?` : `Is ${article(d.about)} ${d.about} staff, who may see and change everyone's things?`;
      const answer = await options.ask!(`  ${question} (y/n) `);
      if (/^[yn]/i.test(answer)) for (const one of same) Object.assign(one, { decided: /^y/i.test(answer), confidence: "high", reason: YOU_SAID, by: "you" });
    }
    saveDecisions(path, config, [...decisions, ...unsureRoles.filter((d) => d.by === "you")]);
}

/** "GET /jobs/{jobId}" → "see any job (GET /jobs/{jobId})". */
function sayRoute(route: string, firestore: boolean): string {
  const [method, path] = route.split(" ") as [string, string];
  const all = path.split("/").filter(Boolean);
  // One document by its own id, like settings/global.
  if (firestore && method === "GET" && all.length % 2 === 0 && !path.endsWith("}")) return `see the ${all.slice(-2).join("/")} document (${route})`;
  const parts = path.split("/").filter((p) => p && !p.startsWith("{"));
  const name = (parts.at(-1) ?? "page").replace(/[-_]/g, " ");
  const one = name.replace(/ies$/, "y").replace(/s$/, "");
  const what = method === "POST" ? `add ${article(one)} ${one}` : path.endsWith("}") ? `see any ${one}` : `see everyone's ${name}`;
  return `${what} (${route})`;
}

const HEADER = `# Written by Sentinly, which worked all of this out on a throwaway copy of your app.
# Nothing needs filling in. Run ${ME} again to see what changed since the last time.
# assumptions says why it decided what it did. To correct one: ${ME} --fix <id>, from the report.
`;

/** Blanks nobody filled in, from an earlier init: kept, not thrown away. */
function keepUnfinished(dir: string, log: (l: string) => void): void {
  const path = join(dir, DEFAULT_CONFIG);
  if (!existsSync(path)) return;
  mkdirSync(join(dir, STATE_DIR), { recursive: true });
  renameSync(path, join(dir, STATE_DIR, "unfinished-sentinly.yml"));
  log("Your unfinished sentinly.yml is kept as sentinly/unfinished-sentinly.yml");
}

/** The project's Firestore rules, unless the developer pointed at an API: with --start, or a --folder that has one. */
function firebaseOf(dir: string, options: AutoOptions): FirebaseProject | undefined {
  if (options.start) return undefined;
  const folder = options.folder === undefined ? undefined : folderOf(dir, options.folder);
  if (folder !== undefined && apiIn(dir, folder)) return undefined;
  try {
    return findFirebase(dir, folder);
  } catch (err) {
    // Rules that aren't where firebase.json says are only in the way of an API that's there.
    if (err instanceof NoRulesError && !findApi(dir)) throw new AutoError(err.message);
    if (err instanceof NoRulesError) return undefined;
    throw err;
  }
}

const RULES_HEADER = `# Written by Sentinly, which worked all of this out from your Firestore rules and your code.
# Nothing needs filling in. Run ${ME} again to see what changed since the last time.
# assumptions says why it decided what it did. To correct one: ${ME} --fix <id>, from the report.
`;

/** The first run on Firestore rules. */
async function startFirebase(dir: string, project: FirebaseProject, options: AutoOptions, log: (l: string) => void, detail: (l: string) => void): Promise<AutoOutcome> {
  const { model } = readProject(dir, project.rules);
  // Before anything is written: what's missing on this computer is the first thing to say.
  await findTools(dir, options.env ?? process.env);
  const roles = model.kinds.map((k) => k.name);
  log(`Found your Firestore rules in ${project.rules}: ${many(new Set(model.collections.filter((c) => !c.probe).map((c) => c.names.join("/"))).size, "collection")}, and ${many(roles.length, "kind")} of user (${roles.join(", ")})`);
  log("Testing them in Firebase's local emulator, on an empty database. Your real Firebase project and its data aren't used");
  const guesses = namedAccounts(model, guessRoles(roles));
  ensureGitignore(dir);
  keepUnfinished(dir, log);
  const config = {
    version: 1,
    framework: "firebase",
    firebase: { rules: project.rules },
    roles,
    can_access_others: guesses.filter((r) => r.decided).map((r) => r.about),
    assumptions: guesses.length ? { roles: Object.fromEntries(guesses.map((r) => [r.about, { allowed: r.decided, confidence: r.confidence, reason: r.reason, by: r.by }])) } : {},
  };
  const path = join(dir, DEFAULT_CONFIG);
  writeFileSync(path, RULES_HEADER + stringify(config, { lineWidth: 0 }));
  let map: MapOutcome;
  try {
    map = await runMap({ cwd: dir, env: options.env ?? process.env, log: detail, force: true, ...(options.keepAnswers ? { keepAnswers: true } : {}), decide: settlePublic({ first: true, ask: options.yes ? undefined : options.ask, log }) });
  } catch (err) {
    // The rules didn't even load: there's nothing to come back to.
    if (err instanceof EmulatorError) rmSync(path, { force: true });
    throw err;
  }
  return { kind: "map", map, copy: true, firebase: true, assumptions: map.assumptions, report: map.report, exit: map.result.gone ? 2 : 0 };
}

const needsDatabase = (database: string): string =>
  `Your app keeps its data in ${database}. The one-command way needs a database it can throw away, and so far it can only do that for apps whose database is a file. Nothing was started or changed. ${GUIDED}`;

/**
 * Whether this is a project the one command knows how to run, only from reading its files. Throws what
 * it would say itself. Gives back the API's folder, or that it's Firestore's rules that get tested.
 */
export function canRun(dir: string, options: Pick<AutoOptions, "folder" | "start"> = {}): { folder: string; firebase: boolean } {
  if (firebaseOf(dir, options)) return { folder: ".", firebase: true };
  const project = projectOf(dir, options.folder);
  if (project.serverDatabase) throw new AutoError(needsDatabase(project.serverDatabase));
  if (project.desktop && !options.start) throw new CantStartError(desktopOnly(project.desktop));
  if (!options.start && !project.commands.length) throw new CantStartError(`Sentinly couldn't tell how your app starts. Say how, like: ${ME} --start "node server.js"`);
  // Bun and Deno need no packages to be recognised. Any other command might be one an install brings.
  const other = (options.start ? [options.start] : project.commands).map((command) => cantGuard(command, project.folder, dir));
  if (other.every((why) => why && /\bruns (Bun|Deno)\b/.test(why))) throw new AutoError(`${other[0]}. ${GUIDED}`);
  try {
    needsSignIn(project);
  } catch (err) {
    if (err instanceof CantTestError) throw new AutoError(err.message);
    throw err instanceof ExploreError ? new AutoError(`Sentinly signs itself up as test users, and ${err.message}. ${GUIDED}`) : err;
  }
  return { folder: project.folder, firebase: false };
}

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
    const copy = runsApart(loaded.config);
    const firebase = loaded.config.framework === "firebase";
    if (firebase) log(`Testing ${loaded.config.firebase!.rules} in Firebase's local emulator. Your real Firebase project isn't used`);
    if (!copy) log(`There's no copy this time: ${env.SENTINLY_URL ? "with an address given" : "your sentinly.yml has no start"}, Sentinly uses your own app, running at ${loaded.config.app.url}`);
    const shared = { cwd: dir, env, log: detail, ...(options.keepAnswers ? { keepAnswers: true } : {}), ...(copy ? {} : { confirm: { yes: Boolean(options.yes), ...(options.ask ? {} : { interactive: false }) } }) };
    const where = { copy, ...(firebase ? { firebase: true as const } : {}), ...(copy ? {} : { url: loaded.config.app.url }), ...(saved ? { saved } : {}) };
    // Only in a file Sentinly wrote, and only until there's a first map, does a guess count by itself.
    const decide = settlePublic({ first: !again && copy && Boolean(loaded.config.assumptions), ask: options.yes ? undefined : options.ask, log });
    if (again) {
      const check = await runCheck({ ...shared, decide });
      return { kind: "check", check, ...where, assumptions: check.assumptions, report: check.report, exit: check.exit };
    }
    const map = await runMap({ ...shared, ...(options.again ? { again: options.again } : {}), decide });
    return { kind: "map", map, ...where, assumptions: map.assumptions, report: map.report, exit: map.result.gone ? 2 : 0 };
  }

  if (corrections) throw new FixError(`There's nothing to correct yet: Sentinly hasn't mapped this app. Run ${ME} first.`);
  const rules = firebaseOf(dir, options);
  if (rules) return startFirebase(dir, rules, options, log, detail);
  const project = projectOf(dir, options.folder);
  if (project.serverDatabase) {
    throw new AutoError(needsDatabase(project.serverDatabase));
  }
  startsOf(dir, project, options);
  // The code says so already: there's no need to start anything to find out.
  try {
    needsSignIn(project);
  } catch (err) {
    if (err instanceof CantTestError) throw new AutoError(err.message);
    if (!(err instanceof ExploreError)) throw err;
  }
  const unplaced = project.detected.hidden?.length ?? 0;
  log(`Found your API${project.folder === "." ? "" : ` in ${project.folder}/`}: ${project.detected.routes.length} routes${unplaced ? `, and ${unplaced} more it can't place (the report says why)` : ""}`);
  log("Starting a throwaway copy of it, on an empty database. Your own app and data aren't used");
  const { found, command, standIn } = await workOutApp(dir, project, options, log, detail);

  ensureGitignore(dir);
  keepUnfinished(dir, log);
  writeFileSync(path, HEADER + stringify(configFrom(project, { command, standIn }, found, guessRoles(found.roles)), { lineWidth: 0 }));
  log(`Trying every action as two of each kind of user (${found.roles.join(", ")}) and as someone signed out`);
  const map = await runMap({ cwd: dir, env, log: detail, force: true, ...(options.keepAnswers ? { keepAnswers: true } : {}), decide: settlePublic({ first: true, ask: options.yes ? undefined : options.ask, log }) });
  return { kind: "map", map, copy: true, assumptions: map.assumptions, report: map.report, exit: map.result.gone ? 2 : 0 };
}

const many = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : one.endsWith("s") ? "es" : "s"}`;

/** Short: how many guesses, how many aren't sure, and what to type when one is wrong. */
export function sayAssumptions(all: Assumption[]): string[] {
  const guesses = all.filter((a) => a.by === "guess");
  if (!guesses.length) return [];
  const unsure = guesses.filter((a) => a.confidence === "low");
  const [actions, roles] = [guesses.filter((a) => a.kind !== "role").length, guesses.filter((a) => a.kind === "role").length];
  const about = [actions ? `${many(actions, "guess")} about what's public` : "", roles ? `${many(roles, "guess")} about who's staff` : ""].filter(Boolean).join(" and ");
  const lines = [`Sentinly made ${about}. ${unsure.length ? `${unsure.length} ${unsure.length === 1 ? "is" : "are"} unsure. ` : ""}Check them in the report.`];
  for (const a of unsure.slice(0, 3)) lines.push(`  ? ${a.kind !== "role" ? `${a.about} counts as not ${a.kind === "shared" ? "for everyone signed in" : "public"}. If it's meant to be` : `${a.about} counts as not staff. If it is`}: ${ME} --fix ${a.id}`);
  if (unsure.length < guesses.length) lines.push(`If one is wrong: ${ME} --fix <id>, with its id from the report.`);
  return lines;
}

/** Clean says nothing about routes nobody could try. */
const unplaced = (skipped: Array<{ reason: string }>): string[] => {
  const n = skipped.filter((s) => isUnplaced(s.reason)).length;
  return n ? [`But ${n} of your routes ${n === 1 ? "wasn't" : "weren't"} tried, as Sentinly can't tell where ${n === 1 ? "it is" : "they are"}. The report says how to have ${n === 1 ? "it" : "them"} tried.`] : [];
};

/** And nothing about reading somebody else's, where nobody was tried on it. */
const withoutId = (tries: RunResult["tries"], clean: boolean): string[] => {
  const all = withoutTheirId(tries);
  return all.length ? [`${clean ? "But nobody" : "Nobody"} was tried on somebody else's record with ${listed(all.length > 3 ? [...all.slice(0, 3), `${all.length - 3} more`] : all)}, as Sentinly couldn't find out which ID is whose. Try ${all.length === 1 ? "it" : "them"} by hand.`] : [];
};

function sayRisky(entries: LockEntry[], assumptions: Assumption[], { skipped, tries, gone, unanswered, whoseUnknown }: Pick<RunResult, "skipped" | "tries" | "gone" | "unanswered" | "whoseUnknown">): string[] {
  const red = entries.filter((e) => e.colour === "red");
  // Clean only because of a guess isn't clean yet.
  if (!red.length) return [whoseUnknown ? `${WHOSE_NO_VERDICT}.` : !gone && !unanswered?.length && assumptions.some((a) => a.by === "guess" && a.hides) ? "Nothing looks risky, as long as Sentinly's guesses are right." : gone ? "Nothing looks risky so far, but Sentinly didn't get to everything." : unanswered?.length ? "Nothing looks risky so far, but not every request got an answer." : "Nothing looks risky.", ...unplaced(skipped), ...withoutId(tries, true)];
  if (red.some((e) => e.op)) {
    const groups = groupFindings(red);
    return ["", `${many(groups.length, "thing")} look${groups.length === 1 ? "s" : ""} risky:`, ...groups.slice(0, 10).map((list) => `  ✗ ${ruleSentence(list)}${list[0]!.rule ? ` (${ruleAt(list[0]!)})` : ""}`), ...(groups.length > 10 ? [`  … and ${groups.length - 10} more, in the report`] : [])];
  }
  // One line per action: the same hole often shows up several ways.
  const byAction = new Map<string, LockEntry[]>();
  for (const e of red) byAction.set(e.action, [...(byAction.get(e.action) ?? []), e]);
  const lines = ["", `${many(byAction.size, "action")} look${byAction.size === 1 ? "s" : ""} risky:`];
  for (const [, list] of [...byAction].slice(0, 10)) lines.push(`  ✗ ${sentence(list[0]!)}${list.length > 1 ? ` (and ${list.length - 1} more like it)` : ""}`);
  if (byAction.size > 10) lines.push(`  … and ${byAction.size - 10} more, in the report`);
  lines.push(...withoutId(tries, false));
  return lines;
}

export function formatAuto(o: AutoOutcome): string {
  const own = `This ran against your own app at ${o.url}, not a copy.`;
  const guesses = sayAssumptions(o.assumptions);
  if (o.kind === "check") {
    // After a correction, what's risky now is the news. Otherwise it's only what changed.
    const now = o.saved ? [...sayRisky(o.check!.now, o.assumptions, o.check!.result), ""] : [];
    return [...now, formatCheck(o.check!), ...(o.copy ? [] : [own]), ...guesses].join("\n").replace(/^\n+/, "");
  }
  const { result, written } = o.map!;
  const entries = written.lock.entries;
  const yellow = entries.filter((e) => e.colour === "yellow");
  const lines = ["", `${many(result.actions.length, "action")} tried in ${many(result.tries.filter((t) => t.result !== "skipped").length, "way")}.`];
  if (o.firebase && !result.actions.length) lines.push("Your rules don't let anybody do anything, and your code doesn't use any collection Sentinly could find, so there was nothing to try.");
  else lines.push(...sayRisky(entries, o.assumptions, result));
  const looks = groupFindings(yellow).length;
  if (looks) lines.push(`${many(looks, "thing")} worth a look, in the report.`);
  const quiet = withoutEffect(entries).length;
  if (quiet) lines.push(`${many(quiet, "action")} had nothing to change on a new record, so ${quiet === 1 ? "its" : "their"} effect wasn't checked. The report says what would show it.`);
  lines.push(...sayNothingShown(entries));
  lines.push(...copyLimits(result));
  if (result.skipped.length) lines.push(`${many(result.skipped.length, "action")} not tried. The report says why.`);
  if (guesses.length) lines.push("", ...guesses);
  lines.push("", `Report: ${o.report}`);
  if (o.firebase) lines.push(`It all ran in Firebase's emulator on this computer, which is stopped now. Your real Firebase project and its data weren't touched. Run ${ME} again any time to see what changed.`);
  else if (o.copy) lines.push(`The copy is deleted, and ${result.unwatched?.length ? "nothing Sentinly could watch touched your app and data" : "your app and data weren't touched"}. Run ${ME} again any time to see what changed.`);
  else {
    lines.push(own);
    if (result.leftovers.length) lines.push(`Couldn't clean up: ${result.leftovers.join("; ")}`);
    lines.push(`Run ${ME} again any time to see what changed.`);
  }
  return lines.join("\n");
}
