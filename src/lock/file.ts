// sentinly/sentinly.lock: the approved map, committed. One entry per line,
// always in the same order with the same keys, so a changed permission is one
// changed line in a diff and two runs on the same code give the same bytes.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { ensureGitignore, STATE_DIR } from "../config/confirm.js";
import type { Config } from "../config/schema.js";
import type { LockEntry } from "./entries.js";
import { ME } from "../version.js";

export const LOCK_FILE = "sentinly.lock";
export const NEW_LOCK_FILE = "sentinly.lock.new";

export interface Lock {
  version: 1;
  app: string;
  roles: string[];
  can_access_others?: string[];
  entries: LockEntry[];
}

export class LockError extends Error {}

export function lockPath(projectDir: string, file = LOCK_FILE): string {
  return join(projectDir, STATE_DIR, file);
}

/** An entry with its keys in the one order the file uses. */
function ordered(e: LockEntry): LockEntry {
  return {
    id: e.id,
    action: e.action,
    role: e.role,
    target: e.target,
    pass: e.pass,
    result: e.result,
    ...(e.status !== undefined ? { status: e.status } : {}),
    fields: e.fields,
    leaks: e.leaks,
    ...(e.theirs?.length ? { theirs: e.theirs } : {}),
    ...(e.exposed?.length ? { exposed: e.exposed } : {}),
    ...(e.checked ? { checked: e.checked } : {}),
    ...(e.noEffect ? { noEffect: true } : {}),
    ...(e.notes?.length ? { notes: e.notes } : {}),
    ...(e.stuck?.length ? { stuck: e.stuck } : {}),
    ...(e.op ? { op: e.op } : {}),
    ...(e.unowned ? { unowned: true as const } : {}),
    ...(e.granted ? { granted: true as const } : {}),
    ...(e.rule ? { rule: e.rule } : {}),
    ...(e.readBack ? { readBack: e.readBack } : {}),
    ...(e.holds ? { holds: e.holds } : {}),
    ...(e.got ? { got: e.got } : {}),
    ...(e.flaky ? { flaky: true } : {}),
    colour: e.colour,
    why: e.why,
    verdict: e.verdict,
    approved: e.approved,
  };
}

export function formatLock(lock: Lock): string {
  const head = JSON.stringify({
    version: lock.version,
    app: lock.app,
    roles: lock.roles,
    ...(lock.can_access_others ? { can_access_others: lock.can_access_others } : {}),
  });
  const lines = lock.entries.map((e) => JSON.stringify(ordered(e)));
  return `${head.slice(0, -1)},"entries":[\n${lines.join(",\n")}\n]}\n`;
}

export function readLock(path: string): Lock | undefined {
  if (!existsSync(path)) return undefined;
  const text = readFileSync(path, "utf8");
  // sentinly.lock is committed, so two branches that both re-mapped leave a merge conflict in it.
  if (/^(<{7}|={7}|>{7})( |$)/m.test(text)) {
    throw new LockError(`${basename(path)} has a merge conflict: fix it, or run ${ME} map --force to write a new one.`);
  }
  try {
    const lock = JSON.parse(text) as Lock;
    if (lock.version !== 1 || !Array.isArray(lock.entries)) throw new Error("not a version 1 lock file");
    return lock;
  } catch (err) {
    throw new LockError(`${basename(path)} can't be read (${(err as Error).message}): fix it, or run ${ME} map --force to write a new one.`);
  }
}

/**
 * The lock a map starts from, read before the run so a broken one stops it at once.
 * With force it's overwritten anyway: one that can't be read just keeps no verdicts.
 */
export function readLockForMap(projectDir: string, force = false): Lock | undefined {
  try {
    return readLock(lockPath(projectDir));
  } catch (err) {
    if (force && err instanceof LockError) return undefined;
    throw err;
  }
}

/** What was mapped: the app's address, or the rules. */
export const appOf = (config: Config): string => config.firebase?.rules ?? config.app.url;

export function makeLock(config: Config, entries: LockEntry[]): Lock {
  return {
    version: 1,
    app: appOf(config),
    roles: ["anonymous", ...config.roles],
    ...(config.can_access_others ? { can_access_others: config.can_access_others } : {}),
    entries,
  };
}

/** Keep each verdict whose entry still has the same result and colour. A changed entry needs a new look. */
export function carryVerdicts(entries: LockEntry[], old: Lock | undefined): LockEntry[] {
  if (!old) return entries;
  const byId = new Map(old.entries.map((e) => [e.id, e]));
  return entries.map((e) => {
    const was = byId.get(e.id);
    if (!was || was.result !== e.result || was.colour !== e.colour) return e;
    return { ...e, verdict: was.verdict, approved: was.approved };
  });
}

export interface LockDiff {
  added: LockEntry[];
  removed: LockEntry[];
  /** Same id, different result, colour or leaks. */
  changed: Array<{ before: LockEntry; after: LockEntry }>;
}

export function diffLocks(before: Lock | undefined, after: Lock): LockDiff {
  const was = new Map((before?.entries ?? []).map((e) => [e.id, e]));
  const now = new Map(after.entries.map((e) => [e.id, e]));
  const added = after.entries.filter((e) => !was.has(e.id));
  const removed = (before?.entries ?? []).filter((e) => !now.has(e.id));
  const changed: LockDiff["changed"] = [];
  for (const e of after.entries) {
    const b = was.get(e.id);
    if (b && (b.result !== e.result || b.colour !== e.colour || b.leaks.join() !== e.leaks.join() || (b.stuck ?? []).join() !== (e.stuck ?? []).join())) {
      changed.push({ before: b, after: e });
    }
  }
  return { added, removed, changed };
}

export interface WrittenLock {
  /** Relative to the project. */
  path: string;
  /** True when a lock file already existed and the new map went to sentinly.lock.new. */
  asNew: boolean;
  lock: Lock;
  diff: LockDiff;
}

/**
 * map's rule: with no lock file, write sentinly.lock with every entry unreviewed.
 * With one, never overwrite it: write sentinly.lock.new. --force overwrites.
 */
export function writeMapLock(projectDir: string, config: Config, entries: LockEntry[], force = false, old = readLockForMap(projectDir, force)): WrittenLock {
  ensureGitignore(projectDir);
  const path = lockPath(projectDir);
  const lock = makeLock(config, carryVerdicts(entries, old));
  // With force the file is overwritten, readable or not.
  const asNew = existsSync(path) && !force;
  const target = asNew ? lockPath(projectDir, NEW_LOCK_FILE) : path;
  writeFileSync(target, formatLock(lock));
  return { path: `${STATE_DIR}/${asNew ? NEW_LOCK_FILE : LOCK_FILE}`, asNew, lock, diff: diffLocks(old, lock) };
}

/** Write the lock file itself (used by approve and review). */
export function writeLock(projectDir: string, lock: Lock): void {
  ensureGitignore(projectDir);
  writeFileSync(lockPath(projectDir), formatLock(lock));
}
