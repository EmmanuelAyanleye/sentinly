// `sentinly approve <ids>` and `approve --all`: accept what the last check
// (or map's sentinly.lock.new) found into the lock file, as expected.
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { STATE_DIR } from "../config/confirm.js";
import { loadConfig } from "../config/load.js";
import { sortEntries, type LockEntry } from "../lock/entries.js";
import { diffLocks, lockPath, makeLock, NEW_LOCK_FILE, readLock, writeLock } from "../lock/file.js";
import { isUntested } from "../lock/scope.js";
import { sentence } from "../report/hints.js";
import { PROPOSED_FILE } from "./check.js";
import { ME } from "../version.js";

export class ApproveError extends Error {}

export interface ApproveOutcome {
  approved: Array<{ id: string; kind: "added" | "changed" | "removed" | "reviewed"; entry: LockEntry }>;
  /** Risky in the lock, and not tested by the last run: --all leaves these as they are. */
  left: LockEntry[];
  /** What the next check would still report, after this approval. */
  remaining: number;
  /** Which run's results were approved, like "sentinly check, 2026-12-21 10:04". */
  from?: string;
}

export function runApprove(options: { ids?: string[]; all?: boolean; configPath?: string; cwd?: string; env?: NodeJS.ProcessEnv }): ApproveOutcome {
  const loaded = loadConfig(options.configPath, options.cwd, options.env);
  // The newest of the last check's proposal and map's sentinly.lock.new: an older one is out of date.
  const candidates = [
    { path: join(loaded.dir, STATE_DIR, PROPOSED_FILE), by: "sentinly check" },
    { path: lockPath(loaded.dir, NEW_LOCK_FILE), by: "sentinly map" },
  ]
    .filter((c) => existsSync(c.path))
    .map((c) => ({ ...c, at: statSync(c.path).mtimeMs }))
    .sort((a, b) => b.at - a.at);
  const newest = candidates[0];
  const proposed = newest ? readLock(newest.path) : undefined;
  const from = newest ? `${newest.by}, ${new Date(newest.at).toISOString().slice(0, 16).replace("T", " ")} UTC` : undefined;
  const current = readLock(lockPath(loaded.dir)) ?? makeLock(loaded.config, []);
  if (!proposed && !options.ids?.length) throw new ApproveError(`Nothing to approve: run ${ME} check (or map) first.`);
  if (!options.all && !options.ids?.length) throw new ApproveError(`Name the entries to approve, like ${ME} approve e1a2b3c, or use --all.`);

  const diff = diffLocks(current, proposed ?? current);
  const differing = new Map<string, { kind: "added" | "changed" | "removed"; entry: LockEntry }>([
    ...diff.added.map((e) => [e.id, { kind: "added" as const, entry: e }] as const),
    ...diff.changed.map((c) => [c.after.id, { kind: "changed" as const, entry: c.after }] as const),
    ...diff.removed.map((e) => [e.id, { kind: "removed" as const, entry: e }] as const),
  ]);
  const byId = new Map(current.entries.map((e) => [e.id, e]));
  // Nothing says that these are fixed. Somebody who knows can still name them.
  const left = options.all ? [...differing].filter(([id, d]) => d.kind === "changed" && byId.get(id)!.colour === "red" && isUntested(d.entry)).map(([id]) => byId.get(id)!) : [];
  const ids = options.all ? [...differing.keys()].filter((id) => !left.some((e) => e.id === id)) : options.ids!;
  const unknown = ids.filter((id) => !differing.has(id) && !byId.has(id));
  if (unknown.length) throw new ApproveError(`No entry with id ${unknown.join(", ")}. Ids are in the check output and the report.`);

  const approved: ApproveOutcome["approved"] = [];
  for (const id of ids) {
    const d = differing.get(id);
    if (d?.kind === "removed") {
      byId.delete(id);
      approved.push({ id, kind: "removed", entry: d.entry });
      continue;
    }
    // A new or changed entry takes its new result; an unchanged one is just marked as reviewed.
    const base = d?.entry ?? byId.get(id)!;
    const entry: LockEntry = { ...base, verdict: "expected", approved: true };
    byId.set(id, entry);
    approved.push({ id, kind: d?.kind ?? "reviewed", entry });
  }
  const lock = makeLock(loaded.config, sortEntries([...byId.values()], loaded.config));
  writeLock(loaded.dir, lock);
  const after = diffLocks(lock, proposed ?? lock);
  return { approved, left, remaining: after.added.length + after.changed.length + after.removed.length, ...(from ? { from } : {}) };
}

export function formatApprove(o: ApproveOutcome): string {
  const left = o.left.length ? [`Left ${o.left.length} as ${o.left.length === 1 ? "it was" : "they were"}. ${o.left.length === 1 ? "It was" : "They were"} risky before, and the last run got no answer about ${o.left.length === 1 ? "it" : "them"} or didn't try ${o.left.length === 1 ? "it" : "them"}:`, ...o.left.map((e) => `  ${e.id}  ${e.colour}  ${sentence(e)}`), `Run ${ME} check again. To approve one all the same, name its id.`] : [];
  if (o.approved.length === 0 && left.length) return left.join("\n");
  if (o.approved.length === 0) return `Nothing to approve: the lock file already matches the last ${o.from ?? "check"}.`;
  const lines = [`Approved ${o.approved.length} into sentinly/sentinly.lock${o.from ? `, from the last ${o.from}` : ""}:`];
  for (const a of o.approved) lines.push(`  ${a.kind === "removed" ? "-" : "✓"} ${a.id}  ${a.kind === "removed" ? "removed" : a.entry.colour}  ${sentence(a.entry)}`);
  lines.push(...left);
  const more = o.remaining - o.left.length;
  if (more > 0) lines.push(`${more} change${more === 1 ? "" : "s"} from the last check not approved yet.`);
  return lines.join("\n");
}
