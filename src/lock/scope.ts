// Running part of the app: --role and --action. Entries outside the scope are
// left as they are in the lock; entries inside it are replaced by the new run.
import { shapeOf } from "../actions/types.js";
import { splitAction } from "../auth/template.js";
import type { Config } from "../config/schema.js";
import { sortEntries, type LockEntry } from "./entries.js";

export interface Scope {
  /** Roles to send requests as. "anonymous" for signed out, "broken_token" for tampered sign-ins. */
  roles?: string[];
  /** Actions to try, as "METHOD /path". Any spelling of the placeholders matches. */
  actions?: string[];
}

const shapeOfText = (text: string): string => {
  const { method, path } = splitAction(text.trim());
  return shapeOf(method.toUpperCase(), path.split("?")[0]!);
};

export function inScope(scope: Scope, e: { action: string; role: string }): boolean {
  if (scope.roles?.length && !scope.roles.includes(e.role)) return false;
  if (scope.actions?.length && !scope.actions.some((a) => shapeOfText(a) === shapeOfText(e.action))) return false;
  return true;
}

export function actionInScope(scope: Scope, action: string): boolean {
  return !scope.actions?.length || scope.actions.some((a) => shapeOfText(a) === shapeOfText(action));
}

export function isScoped(scope: Scope): boolean {
  return Boolean(scope.roles?.length || scope.actions?.length);
}

/**
 * Entries a run can only make with other roles' answers: file links, ids seen in another
 * account's answer, and values swapped in from other accounts. A run scoped away from those
 * roles can't make them again exactly: one that's missing isn't gone, and one with the same
 * result and colour hasn't changed. Either way it stays as the lock has it.
 */
const needsOthers = (e: LockEntry) => e.pass === "file_link" || e.pass === "param_swap" || e.target === "seen";

/** For a run that tried only part of the app: what the lock says signed out gets through, outside the scope. */
export function contextFromLock(old: LockEntry[] | undefined, scope: Scope | undefined): { openSignedOut: string[] } {
  if (!old || !scope || !isScoped(scope)) return { openSignedOut: [] };
  return { openSignedOut: old.filter((e) => e.role === "anonymous" && e.pass === "main" && e.result === "allowed" && !inScope(scope, e)).map((e) => e.action) };
}

/** The lock's entries outside the scope, plus the new run's entries inside it, in lock order. */
export function mergeScoped(old: LockEntry[], fresh: LockEntry[], scope: Scope, config: Config): LockEntry[] {
  if (!isScoped(scope)) return fresh;
  const made = new Map(fresh.map((e) => [e.id, e]));
  const same = (e: LockEntry) => {
    const now = made.get(e.id);
    return !now || (now.result === e.result && now.colour === e.colour);
  };
  const kept = old.filter((e) => !inScope(scope, e) || (needsOthers(e) && same(e)));
  const ids = new Set(kept.map((e) => e.id));
  return sortEntries([...kept, ...fresh.filter((e) => inScope(scope, e) && !ids.has(e.id))], config);
}
