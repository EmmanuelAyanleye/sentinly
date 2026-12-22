// A throwaway copy of the developer's app: their files copied to a temp folder, started on a
// free port with a new, empty database, and deleted afterwards. Their own folder, database and
// running server are never touched: see guard.ts for what the copy can't do.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, closeSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { redact } from "../secrets.js";
import { GUARD } from "./guard.js";

export class CopyError extends Error {}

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
  const root = realpathSync(from);
  const walk = (src: string, dst: string) => {
    mkdirSync(dst, { recursive: true });
    for (const name of readdirSync(src)) {
      const path = join(src, name);
      const target = join(dst, name);
      if (name === "node_modules") {
        linkPackages(path, target, root, to);
        continue;
      }
      if (NEVER.has(name) || (ENV_FILE.test(name) && !EXAMPLE_ENV.test(name)) || DATABASE_FILE.test(name)) continue;
      if (ignored.has(path) && !BUILT.test(name)) continue;
      const st = lstatSync(path);
      if (st.isSymbolicLink()) {
        // A link inside the project points at the copy's own file. One that leaves it isn't followed.
        let real: string;
        try {
          real = realpathSync(path);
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
  writeFileSync(join(target, "index.js"), `const guard = globalThis.__sentinlyGuard;\nif (!guard) throw new Error("Sentinly's guard isn't loaded, so this copy can't open a database");\nmodule.exports = guard.sqlite(require(${JSON.stringify(real)}));\n`);
}

/** node_modules in the copy: a link per package. A workspace package links to the copy's own source. */
function linkPackages(from: string, to: string, root: string, copyRoot: string): void {
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    if (name === ".cache" || name === ".vite") continue;
    const path = join(from, name);
    const target = join(to, name);
    if (name.startsWith("@") && lstatSync(path).isDirectory()) {
      linkPackages(path, target, root, copyRoot);
      continue;
    }
    let real: string;
    try {
      real = realpathSync(path);
    } catch {
      continue;
    }
    const full = basename(from).startsWith("@") ? `${basename(from)}/${name}` : name;
    if (OPENS_FILES.has(full)) {
      wrapPackage(full, real, target);
      continue;
    }
    const own = real.startsWith(root + sep) && !relative(root, real).split(sep).includes("node_modules");
    symlinkSync(own ? join(copyRoot, relative(root, real)) : real, target, statSync(real).isDirectory() ? "junction" : "file");
  }
}

/** The folder to copy: the workspace root the project belongs to, else the project itself. */
export function copyRootOf(dir: string): string {
  let at = resolve(dir);
  for (;;) {
    const up = dirname(at);
    if (up === at || existsSync(join(at, ".git"))) return resolve(dir);
    const pkg = join(up, "package.json");
    if (existsSync(join(up, "pnpm-workspace.yaml")) || (existsSync(pkg) && /"workspaces"\s*:/.test(readFileSync(pkg, "utf8")))) return up;
    at = up;
  }
}

/** A port nothing listens on right now. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((ok, bad) => server.once("error", bad).listen(0, "127.0.0.1", ok));
  const { port } = server.address() as { port: number };
  await new Promise((ok) => server.close(ok));
  return port;
}

/** What the app's processes get from the developer's own environment: nothing that could hold a setting of theirs. */
const PASSED_ON = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_.*|TZ|TERM|TMPDIR|TEMP|TMP|SystemRoot|SYSTEMROOT|windir|ComSpec|PATHEXT|APPDATA|LOCALAPPDATA|USERPROFILE|ProgramFiles.*|NVM_.*|VOLTA_HOME|FNM_.*|ASDF_.*|PNPM_HOME|BUN_INSTALL|COREPACK_.*)$/i;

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
  /** What the guard stopped, like "smtp.example.com:587". */
  refused: () => string[];
  /** The app's own output so far. */
  output: () => string;
  /** SQLite files the app has made in the copy. */
  databases: () => string[];
  stop: () => Promise<void>;
}

const alive = new Set<() => void>();
let hooked = false;
function stopWithUs(stopNow: () => void): void {
  alive.add(stopNow);
  if (hooked) return;
  hooked = true;
  process.on("exit", () => {
    // Newest first: the app stops before its folder goes.
    for (const s of [...alive].reverse()) s();
  });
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
        if ((err as NodeJS.ErrnoException).code === "ESRCH") rmSync(dir, { recursive: true, force: true });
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
  remove: () => void;
}

/** Make the copy's folder, without starting anything. */
export function makeCopy(projectDir: string): CopyFiles {
  removeOldCopies();
  const temp = realpathSync(mkdtempSync(join(tmpdir(), PREFIX)));
  writeFileSync(join(temp, "owner"), String(process.pid));
  const remove = () => {
    alive.delete(remove);
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  stopWithUs(remove);
  try {
    const root = copyRootOf(projectDir);
    const to = join(temp, "app", basename(root) || "project");
    copyProject(root, to);
    // Packages installed further up (a repository's root) are found where Node looks for them.
    for (let up = dirname(root); ; up = dirname(up)) {
      const packages = join(up, "node_modules");
      if (existsSync(packages)) {
        linkPackages(packages, join(temp, "app", "node_modules"), realpathSync(root), to);
        break;
      }
      if (dirname(up) === up || existsSync(join(up, ".git"))) break;
    }
    return { temp, dir: join(to, relative(root, resolve(projectDir))), remove };
  } catch (err) {
    remove();
    throw new CopyError(`Couldn't copy the project: ${(err as Error).message}`);
  }
}

/** The environment for anything run in the copy: guarded, and with none of the developer's settings. */
export function copyEnv(files: CopyFiles, port: number, extra: Record<string, string>, owner = process.pid): NodeJS.ProcessEnv {
  const control = join(files.temp, "control");
  mkdirSync(join(control, "ports"), { recursive: true });
  const guard = join(files.temp, "guard.cjs");
  writeFileSync(guard, GUARD);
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
    NODE_OPTIONS: `--require ${JSON.stringify(guard.split(sep).join("/"))}`,
    SENTINLY_COPY_CONTROL: control,
    SENTINLY_COPY_ROOT: files.temp,
    SENTINLY_COPY_PORT: String(port),
    SENTINLY_COPY_OWNER: String(owner),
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

/** Start the app in the copy and wait until it answers. */
export async function startCopy(files: CopyFiles, start: StartSettings, options: { timeoutMs?: number; owner?: number } = {}): Promise<Copy> {
  const port = await freePort();
  const env = copyEnv(files, port, start.env, options.owner);
  const control = env.SENTINLY_COPY_CONTROL!;
  const cwd = resolve(files.dir, start.folder);
  const before = new Set(databasesIn(files.temp));
  if (start.prepare) {
    const made = spawnSync(start.prepare, { cwd, env, shell: true, encoding: "utf8", timeout: 60_000, killSignal: "SIGKILL" });
    if (made.status !== 0) {
      const tail = redact(`${made.stdout ?? ""}${made.stderr ?? ""}`.trim().split("\n").slice(-6).join("\n"));
      throw new CopyError(`${start.prepare}, which makes the database's tables, didn't work${tail ? `:\n${tail}` : ""}`);
    }
    // Nothing it listened on for a moment counts as the app.
    rmSync(join(control, "main"), { force: true });
  }
  const child = spawn(start.command, { cwd, env, shell: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const keep = (c: Buffer) => (output = (output + c.toString()).slice(-20_000));
  child.stdout!.on("data", keep);
  child.stderr!.on("data", keep);
  let exited: number | undefined;
  child.on("error", () => (exited = -1));
  child.on("exit", (code) => (exited = code ?? -1));
  const now = () => killGroup(child, "SIGKILL");
  stopWithUs(now);
  const stop = async () => {
    alive.delete(now);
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
    if (exited !== undefined || Date.now() > until) {
      await stop();
      const tail = redact(output.trim().split("\n").filter((l) => !/^> |^$/.test(l)).slice(-8).join("\n"));
      throw new CopyError(`${start.command} ${exited !== undefined ? "stopped before the app was up" : "didn't bring the app up in time"}${tail ? `:\n${tail}` : ""}`);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    origin,
    dir: files.dir,
    refused: () => lines(join(control, "refused")),
    output: () => output,
    databases: () => databasesIn(files.temp).filter((d) => !before.has(d)),
    stop,
  };
}
