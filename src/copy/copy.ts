// A throwaway copy of the developer's app: their files copied to a temp folder, started on a
// free port with a new, empty database, and deleted afterwards. Their own folder, database and
// running server are never touched: see guard.ts for what the copy can't do.
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, closeSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { Printed } from "../auth/link.js";
import { plain, whatFailed } from "../said.js";
import { redact } from "../secrets.js";
import { copyRootOf, realpath } from "./folder.js";
import { guardSource } from "./guard.js";
import { PrismaError, readyPrisma, type ReadyPrisma } from "./prisma.js";
import { cantGuard } from "./scripts.js";

export class CopyError extends Error {}
/** The copy couldn't be kept away from the developer's things, so nothing was started. */
export class NotStartedError extends CopyError {}
/** Something ran without the guard, and was stopped. Trying another way would only run it again. */
export class UnguardedError extends CopyError {}

const PREFIX = "sentinly-copy-";
/** Never copied, whatever git says: installed packages are linked, the rest isn't the app's code. */
const NEVER = new Set([".git", ".hg", ".svn", "node_modules", "sentinly", "sentinly.yml", ".DS_Store", "coverage", ".next", ".nuxt", ".turbo", ".cache", ".vercel", ".netlify", ".idea", ".vscode"]);
const ENV_FILE = /^\.env(\..+)?$/;
const EXAMPLE_ENV = /^\.env\.(example|sample|template|dist)$/;
const DATABASE_FILE = /\.(db|sqlite|sqlite3|db3|mdb)(-wal|-shm|-journal)?$/i;
/** Ignored by git, but often needed to run: code a build step made. */
const BUILT = /^(dist|build|lib|out|generated|\.prisma)$/i;
const TOO_BIG = 50 * 1024 * 1024;

/** The entries git ignores under a folder, or none when it isn't a repository. */
function gitIgnored(dir: string): Set<string> {
  const run = spawnSync("git", ["ls-files", "-o", "-i", "--exclude-standard", "--directory", "-z"], { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) return new Set();
  return new Set(run.stdout.split("\0").filter(Boolean).map((p) => join(dir, p.replace(/\/$/, ""))));
}

const isSqlite = (path: string): boolean => {
  try {
    const fd = openSync(path, "r");
    const head = Buffer.alloc(15);
    readSync(fd, head, 0, 15, 0);
    closeSync(fd);
    return head.toString("latin1") === "SQLite format 3";
  } catch {
    return false;
  }
};

/** Copy the project's own files. Installed packages are linked, so nothing big moves. */
export function copyProject(from: string, to: string): void {
  const ignored = gitIgnored(from);
  const root = realpath(from);
  const walk = (src: string, dst: string) => {
    mkdirSync(dst, { recursive: true });
    for (const name of readdirSync(src)) {
      const path = join(src, name);
      const target = join(dst, name);
      if (name === "node_modules") {
        linkPackages(path, target, [[root, to]]);
        continue;
      }
      if (NEVER.has(name) || (ENV_FILE.test(name) && !EXAMPLE_ENV.test(name)) || DATABASE_FILE.test(name)) continue;
      if (ignored.has(path) && !BUILT.test(name)) continue;
      const st = lstatSync(path);
      if (st.isSymbolicLink()) {
        // A link inside the project points at the copy's own file. One that leaves it isn't followed.
        let real: string;
        try {
          real = realpath(path);
        } catch {
          continue;
        }
        if (real.startsWith(root + sep)) symlinkSync(join(to, relative(root, real)), target);
      } else if (st.isDirectory()) walk(path, target);
      else if (st.isFile() && st.size <= TOO_BIG && !(st.size > 0 && isSqlite(path))) copyFileSync(path, target, constants.COPYFILE_FICLONE);
    }
  };
  walk(from, to);
}

/** Packages that open SQLite files: the copy gets a wrapper that keeps them to files of its own. */
const OPENS_FILES = new Set(["better-sqlite3", "better-sqlite3-multiple-ciphers", "sqlite3", "@vscode/sqlite3"]);

/** In place of the package itself, so it holds however the app loads it and whatever Node it runs on. */
function wrapPackage(name: string, real: string, target: string): void {
  mkdirSync(target, { recursive: true });
  let version = "0.0.0";
  try {
    version = (JSON.parse(readFileSync(join(real, "package.json"), "utf8")) as { version?: string }).version ?? version;
  } catch {
    // Only some tools read it.
  }
  writeFileSync(join(target, "package.json"), JSON.stringify({ name, version, main: "index.js" }));
  // No guard (it should always be there): no database either, rather than the developer's.
  writeFileSync(join(target, "index.js"), `const guard = globalThis.__sentinlyGuard;\nif (!guard) throw new Error("Sentinly's guard isn't loaded, so this copy can't open a database");\nmodule.exports = guard(require(${JSON.stringify(real)}));\n`);
}

/** Folders of the developer's, and where each one is in the copy. The project itself is first. */
type Places = Array<[from: string, to: string]>;

/** Where a file of the developer's would be in the copy. */
function inCopy(real: string, places: Places): string | undefined {
  const at = places.find(([from]) => real.startsWith(from + sep));
  return at && join(at[1], relative(at[0], real));
}

/** An installed package as files of the copy's own, for one that something is generated into. */
function copyPackage(from: string, to: string, places: Places): void {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const path = join(from, name);
    const target = join(to, name);
    if (name === "node_modules") linkPackages(path, target, places);
    else if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) copyPackage(path, target, places);
    else if (existsSync(path)) copyFileSync(path, target, constants.COPYFILE_FICLONE);
  }
}

/** Prisma generates its client into node_modules, so what it writes to and reads from is copied, not linked. */
const generatedInto = (name: string, path: string) => name === ".prisma" || name === "@prisma/client" || existsSync(join(path, "schema.prisma"));

/** pnpm and Bun keep packages one level down, and link to them from node_modules. */
const STORES = new Set([".pnpm", ".bun"]);

/** node_modules in the copy: a link per package. A workspace package links to the copy's own source. */
function linkPackages(from: string, to: string, places: Places): void {
  mkdirSync(to, { recursive: true });
  const [root, copyRoot] = places[0]!;
  for (const name of readdirSync(from)) {
    if (name === ".cache" || name === ".vite" || name === ".vite-temp") continue;
    const path = join(from, name);
    const target = join(to, name);
    if (name.startsWith("@") && lstatSync(path).isDirectory()) {
      linkPackages(path, target, places);
      continue;
    }
    let real: string;
    try {
      real = realpath(path);
    } catch {
      continue;
    }
    // Package managers write these. The copy has its own.
    if (name === ".bin") {
      linkCommands(path, target, places);
      continue;
    }
    if (statSync(real).isFile()) {
      copyFileSync(real, target, constants.COPYFILE_FICLONE);
      continue;
    }
    const full = basename(from).startsWith("@") ? `${basename(from)}/${name}` : name;
    if (OPENS_FILES.has(full)) {
      wrapPackage(full, real, target);
      continue;
    }
    if (STORES.has(name)) {
      linkStore(path, target, places);
      continue;
    }
    if (generatedInto(full, path)) {
      // Linked from a store: the store's own copy is in the copy too.
      const own = lstatSync(path).isSymbolicLink() ? inCopy(real, places) : undefined;
      if (own) symlinkSync(own, target, "junction");
      else copyPackage(path, target, places);
      continue;
    }
    const own = real.startsWith(root + sep) && !relative(root, real).split(sep).includes("node_modules");
    symlinkSync(own ? join(copyRoot, relative(root, real)) : real, target, "junction");
  }
}

/** node_modules/.bin: links to each command's file, or small scripts that find it from where they are. */
function linkCommands(from: string, to: string, places: Places): void {
  mkdirSync(to, { recursive: true });
  const [root, copyRoot] = places[0]!;
  for (const name of readdirSync(from)) {
    const path = join(from, name);
    try {
      const real = realpath(path);
      if (!lstatSync(path).isSymbolicLink()) copyFileSync(path, join(to, name));
      else symlinkSync(real.startsWith(root + sep) && !relative(root, real).split(sep).includes("node_modules") ? join(copyRoot, relative(root, real)) : real, join(to, name), "file");
    } catch {
      // A command whose package is gone.
    }
  }
}

function linkStore(from: string, to: string, places: Places): void {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const path = join(from, name);
    const packages = join(path, "node_modules");
    const client = join(packages, "@prisma", "client");
    const own = existsSync(join(packages, ".prisma")) || (existsSync(client) && !lstatSync(client).isSymbolicLink());
    if (own && name !== "node_modules") linkPackages(packages, join(to, name, "node_modules"), places);
    else symlinkSync(realpath(path), join(to, name), statSync(path).isDirectory() ? "junction" : "file");
  }
}

/** A port nothing listens on right now. */
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((ok, bad) => server.once("error", bad).listen(0, "127.0.0.1", ok));
  const { port } = server.address() as { port: number };
  await new Promise((ok) => server.close(ok));
  return port;
}

/** Several at once, all different: each is held until the last one is found. */
export async function freePorts(count: number): Promise<number[]> {
  const servers = Array.from({ length: count }, () => createServer());
  try {
    await Promise.all(servers.map((s) => new Promise<void>((ok, bad) => s.once("error", bad).listen(0, "127.0.0.1", ok))));
    return servers.map((s) => (s.address() as { port: number }).port);
  } finally {
    await Promise.all(servers.map((s) => new Promise((ok) => s.close(ok))));
  }
}

/** What the app's processes get from the developer's own environment: nothing that could hold a setting of theirs. */
export const PASSED_ON = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_.*|TZ|TERM|TMPDIR|TEMP|TMP|SystemRoot|SYSTEMROOT|windir|ComSpec|PATHEXT|APPDATA|LOCALAPPDATA|USERPROFILE|ProgramFiles.*|NVM_.*|VOLTA_HOME|FNM_.*|ASDF_.*|PNPM_HOME|BUN_INSTALL|COREPACK_.*)$/i;

export interface StartSettings {
  /** The command, like npm run dev. */
  command: string;
  /** The folder to run it in, from the project's. */
  folder: string;
  /** Run first, to make the empty database's tables, like npm run db:migrate. */
  prepare?: string | undefined;
  /** Settings only the copy gets. */
  env: Record<string, string>;
}

export interface Copy {
  /** http://127.0.0.1:<port>, with no path. */
  origin: string;
  /** The project's folder in the copy. */
  dir: string;
  /** Services the guard kept it from, like "smtp.example.com:587". */
  refused: () => string[];
  /** Files and programs the guard kept it from, like "/data/users.json". */
  blocked: () => string[];
  /** What ran that the guard can't see inside, like a program that isn't Node.js. */
  unwatched: () => string[];
  /** Why the copy was stopped in the middle, when something ran without the guard. */
  problem: () => string | undefined;
  /** The app's own output so far. */
  output: () => string;
  /** The same from a point on, for a sign-in link that's printed. */
  printed: Printed;
  /** SQLite files the app has made in the copy. */
  databases: () => string[];
  stop: () => Promise<void>;
}

const alive = new Set<() => void>();
let hooked = false;
/** Have this done if Sentinly ends before it could stop things itself. Call what it gives back once that's no longer needed. */
export function stopWithUs(stopNow: () => void): () => void {
  alive.add(stopNow);
  if (!hooked) hook();
  return () => alive.delete(stopNow);
}
function hook(): void {
  hooked = true;
  process.on("exit", () => {
    // Newest first: the app stops before its folder goes.
    for (const s of [...alive].reverse()) {
      try {
        s();
      } catch {
        // The next run removes what's left.
      }
    }
  });
  // Ctrl+C, a plain kill and a closed terminal end a process without that, unless it's asked for.
  // A run under way has a way of its own to stop, so then it's left to that.
  for (const [signal, number] of [["SIGINT", 2], ["SIGTERM", 15], ["SIGHUP", 1]] as const) {
    process.on(signal, () => {
      if (process.listenerCount(signal) <= 1) process.exit(128 + number);
    });
  }
}

/**
 * Remove a copy's folder. Processes that were just stopped may still be writing in it, so it's
 * tried for a few seconds. The owner's name goes last: with it, the next run can finish the job.
 */
function removeCopy(temp: string): void {
  const until = Date.now() + 3000;
  for (;;) {
    try {
      if (existsSync(temp)) for (const name of readdirSync(temp)) if (name !== "owner") rmSync(join(temp, name), { recursive: true, force: true });
      return rmSync(temp, { recursive: true, force: true });
    } catch (err) {
      if (Date.now() > until) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

/** Folders a killed run left behind: its process is gone, so nothing uses them. */
function removeOldCopies(): void {
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(PREFIX)) continue;
    const dir = join(tmpdir(), name);
    try {
      const pid = Number(readFileSync(join(dir, "owner"), "utf8"));
      try {
        process.kill(pid, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ESRCH") removeCopy(dir);
      }
    } catch {
      // Not one of ours, or still being made.
    }
  }
}

/** SQLite files in the copy, outside node_modules. */
function databasesIn(dir: string, out: string[] = [], depth = 0): string[] {
  if (depth > 8) return out;
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    if (name.isSymbolicLink() || name.name === "node_modules") continue;
    const path = join(dir, name.name);
    if (name.isDirectory()) databasesIn(path, out, depth + 1);
    else if (name.isFile() && isSqlite(path)) out.push(path);
  }
  return out;
}

export interface CopyFiles {
  /** The temp folder that holds everything. */
  temp: string;
  /** The project's folder inside it. */
  dir: string;
  /** The copied workspace's folder: the same one, or a parent of it. */
  root: string;
  /** The developer's own folders, which nothing in the copy may write to. */
  keep: string[];
  remove: () => void;
}

/** Make the copy's folder, without starting anything. */
export function makeCopy(projectDir: string): CopyFiles {
  removeOldCopies();
  const temp = realpath(mkdtempSync(join(tmpdir(), PREFIX)));
  writeFileSync(join(temp, "owner"), String(process.pid));
  const remove = () => {
    alive.delete(remove);
    removeCopy(temp);
  };
  stopWithUs(remove);
  try {
    const root = copyRootOf(projectDir);
    const to = join(temp, "app", basename(root) || "project");
    copyProject(root, to);
    const keep = [realpath(root)];
    // Packages installed further up (a repository's root) are found where Node looks for them.
    for (let up = dirname(root); ; up = dirname(up)) {
      const packages = join(up, "node_modules");
      if (existsSync(packages)) {
        linkPackages(packages, join(temp, "app", "node_modules"), [[realpath(root), to], [realpath(up), join(temp, "app")]]);
        keep.push(realpath(packages));
        break;
      }
      if (dirname(up) === up || existsSync(join(up, ".git"))) break;
    }
    return { temp, dir: join(to, relative(root, resolve(projectDir))), root: to, keep, remove };
  } catch (err) {
    remove();
    throw new CopyError(`Couldn't copy the project: ${(err as Error).message}`);
  }
}

/** What the copy has run so far that the guard can't see inside, whether or not the app came up. */
export const unwatchedIn = (files: CopyFiles): string[] => lines(join(files.temp, "control", "unwatched"));

/** The environment for anything run in the copy: guarded, and with none of the developer's settings. */
export function copyEnv(files: CopyFiles, port: number, extra: Record<string, string>, owner = process.pid): NodeJS.ProcessEnv {
  const control = join(files.temp, "control");
  mkdirSync(join(control, "ports"), { recursive: true });
  mkdirSync(join(control, "guarded"), { recursive: true });
  const guard = join(files.temp, "guard.cjs");
  writeFileSync(guard, guardSource({ control, root: files.temp, port, owner, temps: [tmpdir(), ...(process.platform === "win32" ? [] : ["/tmp"])], keep: files.keep }));
  const options = `--require ${JSON.stringify(guard.split(sep).join("/"))}`;
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (PASSED_ON.test(k)) env[k] = v;
  return {
    ...env,
    ...extra,
    PORT: String(port),
    HOST: "127.0.0.1",
    BROWSER: "none",
    NEXT_TELEMETRY_DISABLED: "1",
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    CHECKPOINT_DISABLE: "1",
    PRISMA_HIDE_UPDATE_MESSAGE: "1",
    PRISMA_GENERATE_SKIP_AUTOINSTALL: "1",
    NODE_OPTIONS: options,
    // npm and pnpm can set it for scripts, from an .npmrc. This wins over that.
    npm_config_node_options: options,
    // pnpm would install the packages again before a script, seeing that they're links.
    npm_config_verify_deps_before_run: "false",
    pnpm_config_verify_deps_before_run: "false",
  };
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    // The command's own process group: only what this run started.
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-child.pid, signal);
  } catch {
    // Already gone.
  }
}

const lines = (path: string): string[] => (existsSync(path) ? [...new Set(readFileSync(path, "utf8").split("\n").filter(Boolean))].sort() : []);

interface Running {
  pid: number;
  parent: number;
  group: number;
  name: string;
}

/** What runs on this machine now, by the program's own name rather than what it calls itself. */
async function running(): Promise<Running[]> {
  if (process.platform === "linux") {
    const out: Running[] = [];
    for (const pid of readdirSync("/proc").filter((n) => /^\d+$/.test(n))) {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        const [, parent, group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        out.push({ pid: Number(pid), parent: Number(parent), group: Number(group), name: basename(readlinkSync(`/proc/${pid}/exe`)) });
      } catch {
        // Gone already, or somebody else's.
      }
    }
    return out;
  }
  const [command, args] =
    process.platform === "win32"
      ? ["powershell", ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) 0 $($_.Name)\" }"]]
      : ["ps", ["-axo", "pid=,ppid=,pgid=,ucomm="]];
  const text = await new Promise<string>((ok) => execFile(command as string, args as string[], { maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (_err, out) => ok(out ?? "")));
  return [...text.matchAll(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/gm)].map((m) => ({ pid: Number(m[1]), parent: Number(m[2]), group: Number(m[3]), name: m[4]! }));
}

/** A process's whole command line. */
async function commandLine(pid: number): Promise<string> {
  if (process.platform === "linux") {
    try {
      return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
    } catch {
      return "";
    }
  }
  const [command, args] = process.platform === "win32" ? ["powershell", ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`]] : ["ps", ["-o", "args=", "-p", String(pid)]];
  return await new Promise<string>((ok) => execFile(command as string, args as string[], { windowsHide: true }, (_err, out) => ok(out ?? "")));
}

/** node --watch, --run and --test only start other processes, which are looked at themselves. They run no code of the app's, and load no guard. */
export function onlyStartsOthers(line: string): boolean {
  const words = line.trim().replace(/^("[^"]*"|\S+)\s*/, "").split(/\s+/);
  for (let i = 0; i < words.length && words[i]!.startsWith("-"); i++) {
    if (/^--(watch|watch-path|run|test)(=|$)/.test(words[i]!)) return true;
    if (/^(-r|--require|--import|--loader|--experimental-loader|--env-file|--env-file-if-exists|-C|--conditions|--inspect-port)$/.test(words[i]!)) i++;
  }
  return false;
}

/** Was this process started with the guard in its NODE_OPTIONS? Undefined on Windows, which doesn't say. */
async function toldToLoad(pid: number, guard: string): Promise<boolean | undefined> {
  if (process.platform === "win32") return undefined;
  let options: string | undefined;
  if (process.platform === "linux") {
    try {
      options = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").find((v) => v.startsWith("NODE_OPTIONS="));
    } catch {
      return false;
    }
  } else {
    const all = await new Promise<string>((ok) => execFile("ps", ["-Eww", "-o", "command=", "-p", String(pid)], { maxBuffer: 16 * 1024 * 1024 }, (_err, out) => ok(out ?? "")));
    // Up to the next variable. npm has settings with the same options in them, which Node.js doesn't read.
    options = /(?:^|\s)NODE_OPTIONS=(.*?)(?=\s[A-Za-z_]\w*=|$)/s.exec(all)?.[1];
  }
  return Boolean(options?.includes(guard));
}

/** How long a process can go without the guard before it's stopped. */
const GRACE_MS = 1500;
/** How long it gets when it was told to load the guard. That comes before any code of the app's, but takes a while on a busy computer. */
const LOADING_MS = 20_000;

/** Look for a process of the copy's that runs JavaScript without the guard. `found` is called once, at most. */
export function watchFor(top: number, control: string, found: (what: string) => void, loadingMs = LOADING_MS): () => void {
  const guard = JSON.stringify(join(dirname(control), "guard.cjs").split(sep).join("/"));
  const seen = new Map<number, { at: number; looks: number }>();
  const fine = new Set<number>();
  let over = false;
  const look = async () => {
    const all = await running();
    if (over) return;
    const ours = new Set([top]);
    for (let size = 0; size !== ours.size; ) {
      size = ours.size;
      for (const p of all) if (ours.has(p.parent) || (process.platform !== "win32" && p.group === top)) ours.add(p.pid);
    }
    for (const p of all) {
      if (!ours.has(p.pid) || fine.has(p.pid) || existsSync(join(control, "guarded", String(p.pid)))) continue;
      const other = /^(bun|deno)(\.exe)?$/i.test(p.name);
      if (!other && !/^node(js)?[\d.]*(\.exe)?$/i.test(p.name)) continue;
      const first = seen.get(p.pid) ?? { at: Date.now(), looks: 0 };
      seen.set(p.pid, first);
      first.looks++;
      const waited = Date.now() - first.at;
      if (!other && waited < GRACE_MS) continue;
      if (!other && waited < loadingMs) {
        const told = await toldToLoad(p.pid, guard);
        // On Windows, each look starts a program too: when that's slow, so is Node.js.
        if (told ?? first.looks < 4) continue;
      }
      if (!other && onlyStartsOthers(await commandLine(p.pid))) {
        fine.add(p.pid);
        continue;
      }
      if (over || existsSync(join(control, "guarded", String(p.pid)))) continue;
      // It may have ended in the meantime, having done whatever it did.
      over = true;
      return found(p.name.replace(/\.exe$/i, ""));
    }
  };
  void (async () => {
    while (!over) {
      await look();
      // Looking is slow on Windows, so less often there.
      await new Promise((r) => setTimeout(r, process.platform === "win32" ? 1000 : 250).unref());
    }
  })();
  return () => {
    over = true;
  };
}

const unguarded = (what: string) => `Part of your app (${what}) ran without the protection Sentinly runs it under, so Sentinly stopped the copy. For a moment it could have reached your own files and services, so have a look at them. Sentinly can't run this app by itself`;

/** Run a command in the copy to its end. One that asks whether to go on is told yes: it's only the copy's empty database. */
async function runToEnd(command: string | string[], cwd: string, env: NodeJS.ProcessEnv, control: string, timeoutMs: number): Promise<{ ok: boolean; output: string }> {
  const options = { cwd, env, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"] };
  const child = typeof command === "string" ? spawn(command, { ...options, shell: true }) : spawn(command[0]!, command.slice(1), options);
  // It may be gone before it reads the answer.
  child.stdin!.on("error", () => {});
  const nobody = setTimeout(() => child.stdin!.end(), 15_000);
  const now = () => killGroup(child, "SIGKILL");
  stopWithUs(now);
  let output = "";
  let bad: string | undefined;
  const keep = (c: Buffer) => {
    output = (output + c.toString()).slice(-20_000);
    // A line that's left open at a question mark or a bracket: "Apply these? (y/N) ".
    if (/[?:)\]>][ \t]*$/.test(plain(output).split("\n").at(-1)!)) child.stdin!.write("y\n");
  };
  child.stdout!.on("data", keep);
  child.stderr!.on("data", keep);
  const stopWatching = child.pid === undefined ? () => {} : watchFor(child.pid, control, (what) => ((bad = what), now()));
  const timer = setTimeout(now, timeoutMs);
  const code = await new Promise<number | null>((ok) => child.on("error", () => ok(-1)).on("close", ok));
  clearTimeout(timer);
  clearTimeout(nobody);
  stopWatching();
  alive.delete(now);
  if (bad) throw new UnguardedError(unguarded(bad));
  return { ok: code === 0, output };
}

/** Everything that has to be certain before the app is started, on the developer's folder or on the copy. */
export function checkStart(projectDir: string, start: Pick<StartSettings, "command" | "folder" | "prepare">): void {
  for (const command of [start.command, start.prepare]) {
    const why = command && cantGuard(command, start.folder, projectDir);
    if (why) throw new NotStartedError(why);
  }
}

/** The folder to run in, which has to be the copy's own whatever the caller was given. */
function folderInCopy(files: CopyFiles, folder: string): string {
  const cwd = resolve(files.dir, folder);
  if (existsSync(cwd)) {
    const real = realpath(cwd);
    if (real === files.root || real.startsWith(files.root + sep)) return real;
  }
  throw new NotStartedError(`The folder to start your app in, ${folder}, isn't in the copy Sentinly makes`);
}

/** Start the app in the copy and wait until it answers. */
export async function startCopy(files: CopyFiles, start: StartSettings, options: { timeoutMs?: number; owner?: number } = {}): Promise<Copy> {
  const cwd = folderInCopy(files, start.folder);
  checkStart(files.dir, start);
  const port = await freePort();
  let prisma: ReadyPrisma | undefined;
  try {
    prisma = readyPrisma({ temp: files.temp, root: files.root, api: cwd }, start.env, (extra) => copyEnv(files, port, extra, options.owner));
  } catch (err) {
    if (err instanceof PrismaError) throw new NotStartedError(err.message);
    throw err;
  }
  const env = copyEnv(files, port, { ...prisma?.env, ...start.env }, options.owner);
  const control = join(files.temp, "control");
  const before = new Set(databasesIn(files.temp));
  // Prisma's tables, when its schema is in another package than the app and nothing else makes them.
  const tables = start.prepare ? undefined : prisma?.tables;
  if (start.prepare || tables) {
    const made = tables ? await runToEnd(tables.command, tables.cwd, env, control, 60_000) : await runToEnd(start.prepare!, cwd, env, control, 60_000);
    if (!made.ok) {
      const tail = redact(whatFailed(made.output));
      throw new CopyError(`${tables ? tables.says : start.prepare}, which makes the database's tables, didn't work${tail ? `:\n${tail}` : ""}`);
    }
    // Nothing it listened on for a moment counts as the app.
    rmSync(join(control, "main"), { force: true });
  }
  const child = spawn(start.command, { cwd, env, shell: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  let total = 0;
  const keep = (c: Buffer) => {
    const text = c.toString();
    total += text.length;
    output = (output + text).slice(-20_000);
  };
  child.stdout!.on("data", keep);
  child.stderr!.on("data", keep);
  let exited: number | undefined;
  child.on("error", () => (exited = -1));
  child.on("exit", (code) => (exited = code ?? -1));
  const now = () => killGroup(child, "SIGKILL");
  stopWithUs(now);
  let bad: string | undefined;
  const stopWatching = child.pid === undefined ? () => {} : watchFor(child.pid, control, (what) => ((bad = unguarded(what)), now()));
  const stop = async () => {
    alive.delete(now);
    stopWatching();
    killGroup(child, "SIGTERM");
    for (let i = 0; i < 30 && exited === undefined; i++) await new Promise((r) => setTimeout(r, 100));
    killGroup(child, "SIGKILL");
  };

  const origin = `http://127.0.0.1:${port}`;
  const until = Date.now() + (options.timeoutMs ?? 60_000);
  for (;;) {
    if (existsSync(join(control, "ports", String(port)))) {
      const up = await fetch(origin, { redirect: "manual", signal: AbortSignal.timeout(5000) }).then(
        () => true,
        () => false,
      );
      if (up) break;
    }
    if (bad || exited !== undefined || Date.now() > until) {
      await stop();
      if (bad) throw new UnguardedError(bad);
      const tail = redact(whatFailed(output));
      throw new CopyError(`${start.command} ${exited !== undefined ? "stopped before the app was up" : "didn't bring the app up in time"}${tail ? `:\n${tail}` : ""}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    origin,
    dir: files.dir,
    refused: () => lines(join(control, "refused")),
    blocked: () => lines(join(control, "blocked")),
    unwatched: () => lines(join(control, "unwatched")),
    problem: () => bad,
    output: () => output,
    printed: { mark: () => total, since: (mark) => (total > mark ? output.slice(-(total - mark)) : "") },
    databases: () => databasesIn(files.temp).filter((d) => !before.has(d)),
    stop,
  };
}
