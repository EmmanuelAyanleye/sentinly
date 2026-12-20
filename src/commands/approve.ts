// `sentinly approve <ids>` and `approve --all`: accept what the last check
// (or map's sentinly.lock.new) found into the lock file, as expected.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { STATE_DIR } from "../config/confirm.js";
import { loadConfig } from "../config/load.js";
import { sortEntries, type LockEntry } from "../lock/entries.js";
import { diffLocks, lockPath, makeLock, NEW_LOCK_FILE, readLock, writeLock } from "../lock/file.js";
import { sentence } from "../report/hints.js";
import { PROPOSED_FILE } from "./check.js";

export class ApproveError extends Error {}

export interface ApproveOutcome {
  approved: Array<{ id: string; kind: "added" | "changed" | "removed" | "reviewed"; entry: LockEntry }>;
  /** What the next check would still report, after this approval. */
  remaining: number;
}

export function runApprove(options: { ids?: string[]; all?: boolean; configPath?: string; cwd?: string; env?: NodeJS.ProcessEnv }): ApproveOutcome {
  const loaded = loadConfig(options.configPath, options.cwd, options.env);
  const proposedPath = [join(loaded.dir, STATE_DIR, PROPOSED_FILE), lockPath(loaded.dir, NEW_LOCK_FILE)].find((p) => existsSync(p));
  const proposed = proposedPath ? readLock(proposedPath) : undefined;
  const current = readLock(lockPath(loaded.dir)) ?? makeLock(loaded.config, []);
  if (!proposed && !options.ids?.length) throw new ApproveError("Nothing to approve: run sentinly check (or map) first.");
  if (!options.all && !options.ids?.length) throw new ApproveError("Name the entries to approve, like sentinly approve e1a2b3c, or use --all.");

  const diff = diffLocks(current, proposed ?? current);
  const differing = new Map<string, { kind: "added" | "changed" | "removed"; entry: LockEntry }>([
    ...diff.added.map((e) => [e.id, { kind: "added" as const, entry: e }] as const),
    ...diff.changed.map((c) => [c.after.id, { kind: "changed" as const, entry: c.after }] as const),
    ...diff.removed.map((e) => [e.id, { kind: "removed" as const, entry: e }] as const),
  ]);
  const ids = options.all ? [...differing.keys()] : options.ids!;
  const byId = new Map(current.entries.map((e) => [e.id, e]));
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
  return { approved, remaining: after.added.length + after.changed.length + after.removed.length };
}

export function formatApprove(o: ApproveOutcome): string {
  if (o.approved.length === 0) return "Nothing to approve: the lock file already matches the last check.";
  const lines = [`Approved ${o.approved.length} into sentinly/sentinly.lock:`];
  for (const a of o.approved) lines.push(`  ${a.kind === "removed" ? "-" : "✓"} ${a.id}  ${a.kind === "removed" ? "removed" : a.entry.colour}  ${sentence(a.entry)}`);
  if (o.remaining) lines.push(`${o.remaining} change${o.remaining === 1 ? "" : "s"} from the last check not approved yet.`);
  return lines.join("\n");
}
