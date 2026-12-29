// The repo as it's handed over to be tested: which one it is, only the files Git tracks, and how its
// packages install. Everything here only reads.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync } from "node:fs";
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path";

/** Something the developer has to know or do. The message is the whole story. */
export class ContributeError extends Error {}
/** It couldn't be started. With another command or folder it may be. */
export class NotStartedError extends ContributeError {}
/** The packages didn't install. Another version of Node may do better. */
export class InstallError extends ContributeError {}

export interface Repo {
  root: string;
  /** "owner/name" on GitHub, else the folder's name. */
  name: string;
  /** The same for every clone of it. Safe as a folder's name. */
  key: string;
  github?: { owner: string; repo: string };
  commit: string;
  /** There are changes that aren't committed: what's tested is what's in the folder. */
  changed: boolean;
}

function git(dir: string, ...args: string[]): string | undefined {
  // A repo's own settings can name a program to run. None of them is needed here.
  const run = spawnSync("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: dir, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return run.status === 0 ? run.stdout : undefined;
}

/** "git@github.com:owner/repo.git" or the https kind. A name and password in it are left behind. */
export function githubOf(remote: string): { owner: string; repo: string } | undefined {
  const m = /^(?:(?:https?|ssh|git):\/\/)?(?:[^@/\s]+@)?(?:www\.)?github\.com(?::\d+)?[:/]+([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(remote.trim());
  return m ? { owner: m[1]!, repo: m[2]! } : undefined;
}

export function repoAt(cwd: string): Repo {
  const root = git(cwd, "rev-parse", "--show-toplevel")?.trim();
  if (!root) throw new ContributeError("This folder isn't a clone of a repo. Clone the project you want to contribute to, go into its folder and run this again.");
  const commit = git(root, "rev-parse", "HEAD")?.trim();
  if (!commit) throw new ContributeError("This repo has no commits yet, so there's nothing to test.");
  // The original first: a fork's own remote is usually called origin.
  const remotes = ["upstream", "origin"].map((r) => git(root, "config", "--get", `remote.${r}.url`)?.trim()).filter((r): r is string => Boolean(r));
  const github = remotes.map(githubOf).find(Boolean);
  const name = github ? `${github.owner}/${github.repo}` : basename(root);
  const id = createHash("sha256").update(github ? `github.com/${name.toLowerCase()}` : root).digest("hex").slice(0, 8);
  return {
    root: resolve(root),
    name,
    key: `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "repo"}-${id}`,
    ...(github ? { github } : {}),
    commit,
    changed: Boolean(git(root, "status", "--porcelain", "--untracked-files=no")?.trim()),
  };
}

const ENV_FILE = /^\.env(\..+)?$/;
const EXAMPLE_ENV = /^\.env\.(example|sample|template|dist)$/;
const TOO_BIG = 50 * 1024 * 1024;

/** Copy what Git tracks, as it is in the folder now. No settings files, nothing Git ignores, and no way out through a link. */
export function copyTracked(root: string, to: string): number {
  const listed = git(root, "ls-files", "-z");
  if (listed === undefined) throw new ContributeError("Git couldn't list this repo's files.");
  let copied = 0;
  mkdirSync(to, { recursive: true });
  chmodSync(to, 0o755);
  const made = new Set<string>();
  for (const file of new Set(listed.split("\0").filter(Boolean))) {
    const name = posix.basename(file);
    if (ENV_FILE.test(name) && !EXAMPLE_ENV.test(name)) continue;
    // The maintainer's own Sentinly results would only be compared with. This is a fresh look.
    if (/^sentinly(\.yml$|\/)/.test(file)) continue;
    const [from, target] = [join(root, file), join(to, file)];
    if (relative(to, target).startsWith("..")) continue;
    const st = lstatSync(from, { throwIfNoEntry: false });
    if (!st || st.isDirectory()) continue;
    // A folder on the way that's a link would lead somewhere else.
    if (!inside(root, dirname(from))) continue;
    for (let at = dirname(target); at.startsWith(to + sep) && !made.has(at); at = dirname(at)) made.add(at);
    mkdirSync(dirname(target), { recursive: true });
    if (st.isSymbolicLink()) {
      const link = readlinkSync(from);
      const leads = resolve(dirname(from), link);
      if (!leads.startsWith(root + sep)) continue;
      symlinkSync(relative(dirname(from), leads), target);
    } else if (st.isFile() && st.size <= TOO_BIG) {
      copyFileSync(from, target);
      chmodSync(target, st.mode & 0o111 ? 0o755 : 0o644);
    } else continue;
    copied++;
  }
  for (const dir of made) chmodSync(dir, 0o755);
  return copied;
}

/** One value for everything in the copy: the same again only when no file in it changed. A commit by itself changes nothing. */
export function printOf(files: string): string {
  const hash = createHash("sha256");
  const add = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(dir, e.name);
      if (e.isDirectory()) add(path);
      else {
        const what = e.isSymbolicLink() ? Buffer.from(`-> ${readlinkSync(path)}`) : readFileSync(path);
        hash.update(`${relative(files, path).split(sep).join("/")}\0${what.length}\0`).update(what);
      }
    }
  };
  add(files);
  return hash.digest("hex");
}

/** New files Git doesn't track yet, so they aren't tested. The ones it ignores aren't meant to be. */
export const untracked = (root: string): string[] => (git(root, "ls-files", "--others", "--exclude-standard", "-z") ?? "").split("\0").filter((f) => f && !/^sentinly(\.yml$|\/)/.test(f));

/** What's different from a commit: each file, with the lines added and removed. Undefined when that commit is gone. */
export function changedSince(root: string, commit: string): Array<{ file: string; added?: number; removed?: number }> | undefined {
  return git(root, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--numstat", "-z", commit, "--")
    ?.split("\0")
    .filter(Boolean)
    .map((line) => {
      const [added, removed, ...file] = line.split("\t");
      return { file: file.join("\t"), ...(added === "-" ? {} : { added: Number(added), removed: Number(removed) }) };
    });
}

function inside(root: string, dir: string): boolean {
  for (let at = dir; at !== root; at = dirname(at)) {
    if (at === dirname(at) || lstatSync(at).isSymbolicLink()) return false;
  }
  return true;
}

// ---------- Its packages ----------

export interface Step {
  /** The folder, from the repo's. */
  folder: string;
  /** Tried in this order until one works. */
  tries: string[];
  what: "packages" | "build";
}

interface Package {
  scripts?: Record<string, string>;
  workspaces?: unknown;
  engines?: { node?: string };
  dependencies?: Record<string, string>;
}
const packageAt = (dir: string): Package | undefined => {
  try {
    return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Package;
  } catch {
    return undefined;
  }
};

/** Does the API, or the project it's in, use any packages? */
export const needsPackages = (dir: string, folder: string): boolean => [join(dir, folder), dir].some((at) => Object.keys(packageAt(at)?.dependencies ?? {}).length > 0);

const LOCKS: Array<[string, "npm" | "pnpm" | "yarn"]> = [["pnpm-lock.yaml", "pnpm"], ["yarn.lock", "yarn"], ["package-lock.json", "npm"], ["npm-shrinkwrap.json", "npm"]];
const INSTALL = {
  npm: (locked: boolean) => [...(locked ? ["npm ci --no-audit --no-fund"] : []), "npm install --no-audit --no-fund", "npm install --no-audit --no-fund --legacy-peer-deps"],
  pnpm: () => ["pnpm install --frozen-lockfile", "pnpm install --no-frozen-lockfile"],
  yarn: () => ["yarn install"],
};

/** How to install what the API needs, and build it: in its own folder, or where the workspace it's in is. */
export function stepsFor(dir: string, folder: string): Step[] {
  const api = join(dir, folder);
  const up: string[] = [];
  for (let at = api; ; at = dirname(at)) {
    up.push(at);
    if (at === dir || !at.startsWith(dir + sep)) break;
  }
  const lockAt = (at: string) => LOCKS.find(([file]) => existsSync(join(at, file)));
  const at = up.find(lockAt) ?? up.find((d) => packageAt(d)?.workspaces || existsSync(join(d, "pnpm-workspace.yaml"))) ?? api;
  const [file, manager] = lockAt(at) ?? [undefined, existsSync(join(at, "pnpm-workspace.yaml")) ? "pnpm" : "npm"] as const;
  const from = (d: string) => relative(dir, d).split(sep).join("/") || ".";
  const steps: Step[] = [{ folder: from(at), what: "packages", tries: INSTALL[manager](file !== undefined) }];
  // Its own packages, when the lock file further up isn't about them.
  if (at !== api && manager === "npm" && packageAt(api) && !packageAt(at)?.workspaces) steps.push({ folder: from(api), what: "packages", tries: INSTALL.npm(false) });
  const builds = [api, at].filter((d, i, all) => all.indexOf(d) === i && packageAt(d)?.scripts?.build);
  if (builds.length) steps.push({ folder: from(builds[0]!), what: "build", tries: [`${manager} run build`] });
  return steps;
}

/** Does a range like ">=18 <23" or "^20 || ^22" take this version of Node? Unreadable ones take any. */
export function takesNode(range: string, major: number): boolean {
  const ways = range.split("||").map((w) => w.trim());
  return ways.some((way) => {
    const between = /^v?(\d+)[\d.x*]*\s+-\s+v?(\d+)/.exec(way);
    if (between) return major >= Number(between[1]) && major <= Number(between[2]);
    const parts = [...way.matchAll(/(>=|<=|>|<|\^|~|=)?\s*v?(\d+)((?:\.[\dx*]+)*)/g)];
    return parts.every(([, op, n, rest]) => {
      const at = Number(n);
      const exact = /[1-9]/.test(rest ?? "");
      if (op === ">=" || (op === ">" && exact)) return major >= at;
      if (op === ">") return major > at;
      if (op === "<") return exact ? major <= at : major < at;
      if (op === "<=") return major <= at;
      return major === at;
    });
  });
}

/** 24, or 22 for a project that can't use it. Sentinly itself needs one of those. */
export function nodeFor(dir: string, folder: string): 22 | 24 {
  for (const at of [join(dir, folder), dir]) {
    for (const file of [".nvmrc", ".node-version"]) {
      if (!existsSync(join(at, file))) continue;
      const wanted = /^v?(\d+)/.exec(readFileSync(join(at, file), "utf8").trim());
      if (wanted) return Number(wanted[1]) <= 22 ? 22 : 24;
    }
    const range = packageAt(at)?.engines?.node;
    if (range) return takesNode(range, 24) ? 24 : 22;
  }
  return 24;
}

/** Whether to try 22 when the packages don't install on 24: an old one with C++ in it often can't. */
export function mayUse22(dir: string, folder: string): boolean {
  const range = [join(dir, folder), dir].map((at) => packageAt(at)?.engines?.node).find(Boolean);
  return !range || takesNode(range, 22);
}
