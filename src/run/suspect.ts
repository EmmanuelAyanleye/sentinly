// Which tries look like a hole, before any person has looked. Used to choose
// what to run a second time; section 9's colours build on the same rules.
import type { FoundAction } from "../actions/collect.js";
import type { Config } from "../config/schema.js";
import type { Try } from "./results.js";

const CROSS = /^(other(:.*)?|mixed|seen)$/;
const OTHER_TENANT = /^other_tenant(:.*)?$/;

export function looksLikeHole(t: Try, config: Config, action: FoundAction | undefined): boolean {
  if (t.result !== "allowed" || action?.public) return false;
  const mayCross = new Set(config.can_access_others ?? []);
  const mayCrossTenants = new Set(config.can_access_other_tenants);
  if (t.pass === "broken_token" || t.pass.startsWith("variant:")) return true;
  if ((t.stuck ?? []).length > 0) return true;
  if (t.role === "anonymous" && t.request.method !== "GET") return true;
  if (OTHER_TENANT.test(t.target) && !mayCrossTenants.has(t.role)) return true;
  if (CROSS.test(t.target) && !mayCross.has(t.role)) return true;
  if (t.leaks.length > 0 && !mayCross.has(t.role)) return true;
  if (action?.onlyRoles && !action.onlyRoles.includes(t.role)) return true;
  return false;
}
