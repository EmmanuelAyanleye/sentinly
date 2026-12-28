// A folder as somebody's clone of a repo.
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { entryId, type LockEntry } from "../src/lock/entries.js";

export const git = (dir: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@test.local", ...args], { cwd: dir, stdio: "pipe" }).toString();
/** A folder as a clone: committed, with a remote. */
export function clone(dir: string, remote?: string): string {
  git(dir, "init", "-q", ".");
  if (remote) git(dir, "remote", "add", "origin", remote);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "first");
  return realpathSync(dir);
}

/** One result: a user reading another user's note, unless said otherwise. */
export const entry = (over: Partial<LockEntry>): LockEntry => {
  const e = { action: "GET /notes/{id}", role: "user", target: "other", pass: "main", result: "allowed" as const, status: 200, fields: [], leaks: [], colour: "red" as const, why: "allowed on another account's record", verdict: "unreviewed" as const, approved: false, ...over };
  return { ...e, id: entryId(e.action, e.role, e.target, e.pass) };
};
