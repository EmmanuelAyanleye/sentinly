// `sentinly check`: the same run as map, compared with the lock file. Reports
// only what changed, plus entries still marked wrong. Never changes the lock.
import { projectName } from "../report/project.js";
import { frameworkOf } from "./init.js";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import type { ConfirmOptions } from "../config/confirm.js";
import { STATE_DIR } from "../config/confirm.js";
import { assumptionsOf, type Assumption } from "../config/assumptions.js";
import { loadConfig, type LoadedConfig } from "../config/load.js";
import { HttpClient, type FetchLike } from "../http.js";
import { buildEntries, type LockEntry } from "../lock/entries.js";
import { carryVerdicts, diffLocks, formatLock, lockPath, makeLock, readLock, type Lock } from "../lock/file.js";
import { contextFromLock, inScope, keepUntried, mergeScoped, type Scope } from "../lock/scope.js";
import { sentence } from "../report/hints.js";
import { writeReport } from "../report/write.js";
import { runMainPass, type RunResult } from "../run/engine.js";
import { runFirebase } from "../firebase/check.js";
import { copyLimits, withCopy } from "../copy/run.js";
import { WHOSE_NOT_SAID } from "../auth/whose.js";
import { ensureGitignore } from "../run/store.js";
import { saveRun } from "../run/store.js";
import { ME } from "../version.js";
import type { Sent } from "../run/results.js";

export class CheckError extends Error {}

/** Where check leaves the map it found, for approve. In runs/, so never committed. */
export const PROPOSED_FILE = join("runs", "proposed.lock");

export interface RunOptionsBase {
  configPath?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  confirm?: ConfirmOptions;
  log?: (line: string) => void;
  scope?: Scope;
  /** Called with what happened, before it's judged: the place to settle what's meant to be public. */
  decide?: (result: RunResult, loaded: LoadedConfig) => Promise<void> | void;
}

export interface Change {
  kind: "added" | "removed" | "changed";
  /** The entry as it is now (or as it was, when removed). */
  entry: LockEntry;
  before?: LockEntry;
}

export interface CheckOutcome {
  changes: Change[];
  /** Entries marked wrong whose result hasn't changed. */
  open: LockEntry[];
  /** Entries marked wrong whose result changed: ready to approve. */
  fixed: Array<{ before: LockEntry; after?: LockEntry }>;
  /** Routes added to the code that couldn't be tried, and why. */
  untried: Array<{ action: string; reason: string }>;
  exit: 0 | 1 | 2;
  saved: string;
  report: string;
  result: RunResult;
  /** The whole map as it is now. */
  now: LockEntry[];
  /** What Sentinly worked out by itself, and who has checked it. */
  assumptions: Assumption[];
}

/** What JSON says of a run that can't tell whose account was whose, so nobody takes an empty list for a clean one. */
export const unsureOf = (run: Pick<RunResult, "whoseUnknown">): { whoseUnknown?: true; unsure?: string[] } => (run.whoseUnknown ? { whoseUnknown: true, unsure: [WHOSE_NOT_SAID] } : {});

/** Run the app and build its entries, saving the raw results. Shared by map, check and replay. */
export async function runAndBuild(loaded: LoadedConfig, options: RunOptionsBase & { keepAnswers?: boolean; again?: Sent[]; save?: boolean; old?: Lock }) {
  const http = new HttpClient(options.fetchImpl);
  // With start in the config, the run gets a throwaway copy of the app, gone when it's done.
  const result = loaded.config.framework === "firebase" ? await runFirebase(loaded, options) : await withCopy(loaded, options.log ?? (() => {}), () =>
    runMainPass(loaded, http, {
      confirm: options.confirm ?? {},
      ...(options.log ? { log: options.log } : {}),
      ...(options.scope ? { scope: options.scope } : {}),
      ...(options.keepAnswers ? { keepAnswers: true } : {}),
      ...(options.old ? { corsMarked: options.old.entries.filter((e) => e.pass === "main" && e.notes?.includes("cors_any_origin")).map((e) => `${e.action}\n${e.role}\n${e.target}`) } : {}),
    }),
  );
  for (const what of ["refused", "blocked", "unwatched"] as const) if (loaded[what]?.length) result[what] = loaded[what];
  await options.decide?.(result, loaded);
  const saved = options.save === false ? "" : saveRun(loaded.dir, result);
  return { result, saved, entries: buildEntries(result.tries, loaded.config, contextFromLock(options.old?.entries, options.scope)) };
}

export async function runCheck(options: RunOptionsBase = {}): Promise<CheckOutcome> {
  const loaded = loadConfig(options.configPath, options.cwd, options.env);
  const lock = readLock(lockPath(loaded.dir));
  if (!lock) throw new CheckError(`There's no sentinly/sentinly.lock yet. Run ${ME} map first, then review and commit it.`);
  const scope = options.scope ?? {};
  const { result, saved, entries } = await runAndBuild(loaded, { ...options, old: lock });

  const all = keepUntried(lock.entries, mergeScoped(lock.entries, entries, scope, loaded.config), result, loaded.config);
  if (all.kept) result.kept = all.kept;
  const proposed: Lock = makeLock(loaded.config, carryVerdicts(all.entries, lock));
  ensureGitignore(loaded.dir);
  writeFileSync(join(loaded.dir, STATE_DIR, PROPOSED_FILE), formatLock(proposed));
  const assumptions = assumptionsOf(loaded.config, proposed.entries);
  const report = writeReport(loaded.dir, { run: result, project: projectName(loaded.dir), lock: proposed, assumptions, framework: frameworkOf(loaded.dir, loaded.config.framework) });

  const before = { ...lock, entries: lock.entries.filter((e) => inScope(scope, e)) };
  const after = { ...proposed, entries: proposed.entries.filter((e) => inScope(scope, e)) };
  const diff = diffLocks(before, after);
  const changes: Change[] = [
    ...diff.added.map((entry) => ({ kind: "added" as const, entry })),
    ...diff.changed.map((c) => ({ kind: "changed" as const, entry: c.after, before: c.before })),
    ...diff.removed.map((entry) => ({ kind: "removed" as const, entry })),
  ];
  const now = new Map(after.entries.map((e) => [e.id, e]));
  const open: LockEntry[] = [];
  const fixed: CheckOutcome["fixed"] = [];
  for (const e of before.entries.filter((x) => x.verdict === "wrong")) {
    const n = now.get(e.id);
    if (n && n.result === e.result && n.colour === e.colour) open.push(e);
    else fixed.push({ before: e, ...(n ? { after: n } : {}) });
  }
  const untried = result.skipped.filter((s) => result.fresh?.includes(s.action));
  return { changes, open, fixed, untried, exit: changes.length || open.length || untried.length ? 1 : result.gone ? 2 : 0, saved, report, result, now: proposed.entries, assumptions };
}

const mark = { added: "+", removed: "-", changed: "~" } as const;

export function formatCheck(o: CheckOutcome): string {
  const lines: string[] = [];
  const news = `${o.untried.length} new route${o.untried.length === 1 ? "" : "s"} in your code couldn't be tried`;
  if (o.changes.length === 0) lines.push(o.untried.length ? `${news}. Nothing else changed since your last approval.` : o.result.gone ? "No changes in what Sentinly got to." : "No changes since your last approval.");
  else lines.push(`${o.changes.length} change${o.changes.length === 1 ? "" : "s"} since your last approval:`);
  for (const c of o.changes) {
    const what = c.kind === "changed" ? `${c.before!.colour} → ${c.entry.colour}` : c.entry.colour;
    lines.push(`  ${mark[c.kind]} ${c.entry.id}  ${what.padEnd(16)} ${sentence(c.entry)}`);
  }
  if (o.untried.length) {
    if (o.changes.length) lines.push("", `${news}:`);
    for (const u of o.untried) lines.push(`  ? ${u.action}: ${u.reason}`);
  }
  if (o.fixed.length) {
    lines.push("", "Fixed (marked wrong before, different now). Approve the new result:");
    for (const f of o.fixed) lines.push(`  ✓ ${f.before.id}  ${sentence(f.before)}`);
  }
  if (o.open.length) {
    lines.push("", `Still marked wrong (${o.open.length}):`);
    for (const e of o.open) lines.push(`  ✗ ${e.id}  ${sentence(e)}`);
  }
  const limits = copyLimits(o.result);
  if (o.result.leftovers.length) limits.push(`Couldn't clean up: ${o.result.leftovers.join("; ")}`);
  if (limits.length) lines.push("", ...limits);
  if (o.changes.length) lines.push("", `Approve what's right with: ${ME} approve <ids> (or --all). Replay one with: ${ME} replay <id>`);
  lines.push(`Report: ${o.report}`);
  return lines.join("\n");
}
