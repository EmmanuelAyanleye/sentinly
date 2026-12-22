// `sentinly`, with nothing after it. The first time: work the app out on a throwaway copy, write
// sentinly.yml, map, open the report. After that: run again and show what changed. The
// developer's own app, database and settings are never used or touched.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { stringify } from "yaml";
import { findBlanks } from "../config/blanks.js";
import { ensureGitignore, STATE_DIR } from "../config/confirm.js";
import { DEFAULT_CONFIG, loadConfig } from "../config/load.js";
import { routeBodies } from "../copy/bodies.js";
import { checkStart, CopyError, makeCopy, NotStartedError, startCopy, UnguardedError, unwatchedIn } from "../copy/copy.js";
import { configFrom, explore, ExploreError, StopError, type Found } from "../copy/explore.js";
import { apiIn, findApi, type ApiProject } from "../copy/project.js";
import { startFolder } from "../copy/folder.js";
import { copyLimits } from "../copy/run.js";
import { writeSettings } from "../copy/settings.js";
import type { LockEntry } from "../lock/entries.js";
import { lockPath } from "../lock/file.js";
import { article, sentence } from "../report/hints.js";
import { formatCheck, runCheck, type CheckOutcome } from "./check.js";
import { detectFramework, STAFF_LIKE } from "./init.js";
import { runMap, type MapOutcome } from "./map.js";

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
  /** Roles counted as allowed to see other people's things, when Sentinly guessed and nobody was asked. */
  assumed?: { roles: string[]; allowed: string[] };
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

/** The two things only the developer can know. Enter gives the careful answer. */
async function askWhatOnlyTheyKnow(found: Found, ask: AutoOptions["ask"], log: (l: string) => void): Promise<{ mayCross: string[]; public: string[]; guessed: boolean }> {
  let mayCross: string[] = [];
  if (found.roles.length > 1) {
    const guess = found.roles.filter((r) => STAFF_LIKE.test(r));
    log(`Kinds of user: ${found.roles.join(", ")}`);
    mayCross = guess;
    if (ask) {
      for (;;) {
        const typed = await ask(`Which of them may see and change other people's things? [${guess.join(", ") || "none"}] `);
        if (!typed) break;
        const names = /^none$/i.test(typed) ? [] : typed.split(/[,\s]+/).filter(Boolean).map((t) => t.toLowerCase());
        const wrong = names.filter((n) => !found.roles.includes(n));
        if (!wrong.length) {
          mayCross = names;
          break;
        }
        log(`There's no ${wrong.join(" or ")}. Pick from ${found.roles.join(", ")}, or type none.`);
      }
    }
  }
  const open: string[] = [];
  if (ask && found.open.length) log("Some things work without signing in. Only you know which are meant to:");
  for (const route of ask ? found.open : []) {
    const answer = await ask!(`  Anyone can ${sayRoute(route)}. On purpose? (y/N) `);
    if (/^y/i.test(answer)) open.push(route);
  }
  return { mayCross, public: open, guessed: !ask && found.roles.length > 1 };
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
`;

export async function runAuto(options: AutoOptions = {}): Promise<AutoOutcome> {
  const dir = options.cwd ?? process.cwd();
  const log = options.log ?? (() => {});
  const detail = options.detail ?? (() => {});
  const path = join(dir, DEFAULT_CONFIG);
  const env = options.env ?? process.env;

  if (existsSync(path) && !findBlanks(readFileSync(path, "utf8")).length) {
    const loaded = loadConfig(DEFAULT_CONFIG, dir, env);
    const again = existsSync(lockPath(dir));
    log(again ? "Running again, to see what changed" : "Using your sentinly.yml");
    const copy = Boolean(loaded.config.start);
    if (!copy) log(`There's no copy this time: ${env.SENTINLY_URL ? "with an address given" : "your sentinly.yml has no start"}, Sentinly uses your own app, running at ${loaded.config.app.url}`);
    const shared = { cwd: dir, env, log: detail, ...(copy ? {} : { confirm: { yes: Boolean(options.yes), ...(options.ask ? {} : { interactive: false }) } }) };
    const where = { copy, ...(copy ? {} : { url: loaded.config.app.url }) };
    if (again) {
      const check = await runCheck(shared);
      return { kind: "check", check, ...where, report: check.report, exit: check.exit };
    }
    const map = await runMap(shared);
    return { kind: "map", map, ...where, report: map.report, exit: 0 };
  }

  const project = projectOf(dir, options.folder);
  if (project.serverDatabase) {
    throw new AutoError(`Your app keeps its data in ${project.serverDatabase}. The one-command way needs a database it can throw away, and so far it can only do that for apps whose database is a file. Nothing was started or changed. ${GUIDED}`);
  }
  startsOf(dir, project, options);
  log(`Found your API${project.folder === "." ? "" : ` in ${project.folder}/`}: ${project.detected.routes.length} routes`);
  log("Starting a throwaway copy of it, on an empty database. Your own app and data aren't used");
  const { found, command, standIn } = await workOutApp(dir, project, options, log, detail);
  const answers = await askWhatOnlyTheyKnow(found, options.yes ? undefined : options.ask, log);

  ensureGitignore(dir);
  if (existsSync(path)) {
    // Blanks nobody filled in, from an earlier init: kept, not thrown away.
    mkdirSync(join(dir, STATE_DIR), { recursive: true });
    renameSync(path, join(dir, STATE_DIR, "unfinished-sentinly.yml"));
    log("Your unfinished sentinly.yml is kept as sentinly/unfinished-sentinly.yml");
  }
  writeFileSync(path, HEADER + stringify(configFrom(project, { command, standIn }, found, answers), { lineWidth: 0 }));
  log(`Trying every action as two of each kind of user (${found.roles.join(", ")}) and as someone signed out`);
  const map = await runMap({ cwd: dir, env, log: detail, force: true });
  return { kind: "map", map, copy: true, ...(answers.guessed ? { assumed: { roles: found.roles, allowed: answers.mayCross } } : {}), report: map.report, exit: 0 };
}

const many = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function formatAuto(o: AutoOutcome): string {
  const own = `This ran against your own app at ${o.url}, not a copy.`;
  if (o.kind === "check") return `${formatCheck(o.check!)}${o.copy ? "" : `\n${own}`}`;
  const { result, written } = o.map!;
  const entries = written.lock.entries;
  const red = entries.filter((e) => e.colour === "red");
  const yellow = entries.filter((e) => e.colour === "yellow");
  const lines = ["", `${many(result.actions.length, "action")} tried in ${many(result.tries.filter((t) => t.result !== "skipped").length, "way")}.`];
  if (red.length) {
    // One line per action: the same hole often shows up several ways.
    const byAction = new Map<string, LockEntry[]>();
    for (const e of red) byAction.set(e.action, [...(byAction.get(e.action) ?? []), e]);
    lines.push("", `${many(byAction.size, "action")} look${byAction.size === 1 ? "s" : ""} risky:`);
    for (const [, list] of [...byAction].slice(0, 10)) lines.push(`  ✗ ${sentence(list[0]!)}${list.length > 1 ? ` (and ${list.length - 1} more like it)` : ""}`);
    if (byAction.size > 10) lines.push(`  … and ${byAction.size - 10} more, in the report`);
  } else lines.push("Nothing looks risky.");
  if (yellow.length) lines.push(`${many(yellow.length, "result")} worth a look, in the report.`);
  if (o.assumed) {
    const { roles, allowed } = o.assumed;
    lines.push(`${allowed.length ? `Counted as allowed to see and change other people's things: ${allowed.join(", ")}. Not allowed: ${roles.filter((r) => !allowed.includes(r)).join(", ") || "none"}` : `None of ${roles.join(", ")} was counted as allowed to see or change other people's things`}. That's a guess from the names. If it's wrong, change can_access_others in sentinly.yml and run again.`);
  }
  lines.push(...copyLimits(result));
  if (result.skipped.length) lines.push(`${many(result.skipped.length, "action")} not tried. The report says why.`);
  lines.push("", `Report: ${o.report}`);
  if (o.copy) lines.push(`The copy is deleted, and ${result.unwatched?.length ? "nothing Sentinly could watch touched your app and data" : "your app and data weren't touched"}. Run sentinly again any time to see what changed.`);
  else {
    lines.push(own);
    if (result.leftovers.length) lines.push(`Couldn't clean up: ${result.leftovers.join("; ")}`);
    lines.push("Run sentinly again any time to see what changed.");
  }
  return lines.join("\n");
}
