// Running part of the app: --role and --action. Entries outside the scope are
// left as they are in the lock; entries inside it are replaced by the new run.
import { shapeOf } from "../actions/types.js";
import { splitAction } from "../auth/template.js";
import type { Config } from "../config/schema.js";
import { gaveNoAnswer, sortEntries, type LockEntry, type EntryContext } from "./entries.js";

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
export function contextFromLock(old: LockEntry[] | undefined, scope: Scope | undefined): EntryContext {
  if (!old || !scope || !isScoped(scope)) return {};
  return { theirs: old, openSignedOut: old.filter((e) => e.role === "anonymous" && e.pass === "main" && e.result === "allowed" && !inScope(scope, e)).map((e) => e.action) };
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

/** Nobody can say from this whether anything changed: it wasn't tried, or the app never answered. */
export const isUntested = (e: Pick<LockEntry, "result" | "status">): boolean => e.result === "skipped" || gaveNoAnswer(e);

/** The same answer as before. Only the checks at the end of a run, which this one didn't get to, would say more about it. */
function sameAnswer(was: LockEntry, now: LockEntry): boolean {
  const all = (e: LockEntry) => [e.status, e.leaks, e.stuck ?? []].join("\n");
  // Whether a write did anything is seen right after it.
  const judged = now.result === was.result || (now.status !== undefined && splitAction(now.action).method === "GET");
  return judged && all(was) === all(now) && (now.notes ?? []).every((n) => n === "not_repeated" || was.notes?.includes(n));
}

/**
 * After a run that the app stopped in the middle of: what wasn't tried stays as the lock has it, and isn't new,
 * changed or gone. Only an action that isn't in the code any more is.
 */
export function keepUntried(old: LockEntry[], now: LockEntry[], run: { gone?: string; actions: string[]; skipped: Array<{ action: string }> }, config: Config): { entries: LockEntry[]; kept: number } {
  if (!run.gone) return { entries: now, kept: 0 };
  const known = new Set([...run.actions, ...run.skipped.map((s) => s.action)].map(shapeOfText));
  const [was, made] = [new Map(old.map((e) => [e.id, e])), new Map(now.map((e) => [e.id, e]))];
  const kept = old.filter((e) => {
    const n = made.get(e.id);
    return n ? sameAnswer(e, n) || (isUntested(n) && !isUntested(e)) : known.has(shapeOfText(e.action));
  });
  const ids = new Set(kept.map((e) => e.id));
  const untried = kept.filter((e) => !isUntested(e) && isUntested(made.get(e.id) ?? { result: "skipped" }));
  return { entries: sortEntries([...kept, ...now.filter((e) => !ids.has(e.id) && (was.has(e.id) || !isUntested(e)))], config), kept: untried.length };
}
