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

/** The lock's entries outside the scope, plus the new run's entries inside it, in lock order. */
export function mergeScoped(old: LockEntry[], fresh: LockEntry[], scope: Scope, config: Config): LockEntry[] {
  if (!isScoped(scope)) return fresh;
  const kept = old.filter((e) => !inScope(scope, e));
  const ids = new Set(kept.map((e) => e.id));
  return sortEntries([...kept, ...fresh.filter((e) => inScope(scope, e) && !ids.has(e.id))], config);
}
