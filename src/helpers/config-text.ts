// The sentinly.yml a framework helper writes: everything filled in, nothing to fill by hand.
// Every value is either a plain path-like word or JSON, which YAML reads as it is.
import { ME } from "../version.js";

export interface HelperResource {
  name: string;
  parent?: string;
  create: string;
  body: Record<string, unknown>;
  routes: string[];
  destructive?: string[];
}

export interface HelperSetup {
  framework: "fastapi" | "django" | "supabase";
  /** How many routes the helper read, for init's summary. */
  routeCount?: number;
  /** Lines put at the top as comments: what the helper read and what it guessed. */
  notes: string[];
  url: string;
  ready?: string;
  openapi?: string;
  extra?: string[];
  ignore?: string[];
  resources: HelperResource[];
  auth: { type: "token" | "cookie"; login: string; body: Record<string, unknown>; encoding?: "form"; token_field?: string };
  accounts:
    | { method: "helper" }
    | {
        method: "signup";
        signup: string;
        signup_body: Record<string, unknown>;
        signup_role: string;
        set_role: string;
        set_role_body: Record<string, unknown>;
      };
  roles: string[];
  /** Left out when it wasn't answered, so cross-record tries are "needs review". */
  canAccessOthers?: string[];
  tenants?: { create: string; field: string };
  deniedWhen?: Array<{ status: number; body_contains: string }>;
  only?: Record<string, string[]>;
  /** Actions open to everyone on purpose. */
  public?: string[];
  reset?: string;
  /** Supabase: where a user's role lives, like public.profiles.role. */
  supabaseRoleColumn?: string;
  /** A suggested reset, written as a comment when reset isn't set. */
  resetHint?: string;
}

const WORD = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** An action or path: plain when it's only path characters, else JSON. */
export const q = (value: string): string => (/^(?:[A-Z]+ )?\/[A-Za-z0-9_\-./{}]*$/.test(value) && !/^[A-Z]+ \/?$/.test(value) ? value : JSON.stringify(value));

const key = (k: string) => (WORD.test(k) ? k : JSON.stringify(k));

/** A body as a one-line YAML map: { date: "2027-01-10", seats: 2 }. */
export function flow(value: unknown): string {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const parts = Object.entries(value).map(([k, v]) => `${key(k)}: ${flow(v)}`);
    return parts.length ? `{ ${parts.join(", ")} }` : "{}";
  }
  if (Array.isArray(value)) return `[${value.map(flow).join(", ")}]`;
  return JSON.stringify(value) ?? "null";
}

const list = (items: string[]) => `[${items.map((i) => (WORD.test(i) ? i : JSON.stringify(i))).join(", ")}]`;

export function helperConfigText(s: HelperSetup): string {
  const L: string[] = [];
  L.push(`# Written by the Sentinly ${{ fastapi: "FastAPI", django: "Django", supabase: "Supabase" }[s.framework]} helper. Check the guesses, then run: ${ME} doctor`);
  for (const n of s.notes) L.push(`# ${n.replace(/[\r\n]+/g, " ")}`);
  L.push("version: 1", "app:", `  url: ${JSON.stringify(s.url)}`);
  if (s.ready) L.push(`  ready: ${q(s.ready)}`);
  L.push(`framework: ${s.framework}`);
  if (s.openapi || s.extra?.length || s.ignore?.length) L.push("actions:");
  if (s.openapi) L.push(`  openapi: ${q(s.openapi)}`);
  if (s.extra?.length) L.push("  extra:", ...s.extra.map((a) => `    - ${q(a)}`));
  if (s.ignore?.length) L.push("  ignore:", ...s.ignore.map((a) => `    - ${q(a)}`));
  if (s.resources.length) {
    L.push("resources:                          # how each account makes records of its own");
    for (const r of s.resources) {
      L.push(`  ${key(r.name)}:`);
      if (r.parent) L.push(`    parent: ${key(r.parent)}`);
      L.push(`    create: ${q(r.create)}`, `    body: ${flow(r.body)}`, "    routes:", ...r.routes.map((x) => `      - ${q(x)}`));
      if (r.destructive?.length) L.push("    destructive:                    # used up by these, so each try gets a fresh copy", ...r.destructive.map((x) => `      - ${q(x)}`));
    }
  }
  L.push("auth:", `  type: ${s.auth.type}`, `  login: ${q(s.auth.login)}`, `  body: ${flow(s.auth.body)}`);
  if (s.auth.encoding) L.push(`  encoding: ${s.auth.encoding}`);
  if (s.auth.token_field) L.push(`  token_field: ${key(s.auth.token_field)}`);
  L.push("accounts:");
  if (s.accounts.method === "helper") {
    L.push("  method: helper                    # the helper makes the test accounts straight in the test database");
  } else {
    const a = s.accounts;
    L.push("  method: signup", `  signup: ${q(a.signup)}`, `  signup_body: ${flow(a.signup_body)}`, `  signup_role: ${key(a.signup_role)}              # the role a new signup gets`);
    L.push(`  set_role: ${q(a.set_role)}`, `  set_role_body: ${flow(a.set_role_body)}`);
    L.push('  admin: { email: "${SENTINLY_ADMIN_EMAIL}", password: "${SENTINLY_ADMIN_PASSWORD}" }   # the test super admin, from your environment');
  }
  L.push(`roles: ${list(s.roles)}`);
  if (s.canAccessOthers) {
    L.push(`can_access_others: ${list(s.canAccessOthers)}   # roles allowed to act on other people's records`);
  } else {
    const guess = s.roles.filter((r) => /staff|admin|support|manager|owner|moderator|superuser/i.test(r));
    L.push(`# can_access_others: ${list(guess)}   # roles allowed to act on other people's records. Until it's set, every`);
    L.push('#                                       try on another account\'s record is marked "needs review".');
  }
  if (s.tenants) L.push("tenants:                            # users belong to organisations", `  create: ${q(s.tenants.create)}`, `  field: ${key(s.tenants.field)}`);
  if (s.deniedWhen?.length) {
    L.push("denied_when:                        # the app's own sign that a request was refused");
    for (const d of s.deniedWhen) L.push(`  - status: ${d.status}`, `    body_contains: ${JSON.stringify(d.body_contains)}`);
  }
  const only = Object.entries(s.only ?? {});
  if (only.length) {
    L.push("only:                               # actions only these roles may use, read from the code");
    for (const [action, roles] of only) L.push(`  ${q(action)}: ${list(roles)}`);
  }
  if (s.public?.length) {
    L.push("public:                             # open to everyone on purpose: check these");
    for (const action of s.public) L.push(`  - ${q(action)}`);
  }
  if (s.supabaseRoleColumn) L.push("supabase:", `  role_column: ${s.supabaseRoleColumn}         # where each test user's role is set`);
  if (s.reset) L.push(`reset: ${JSON.stringify(s.reset)}`);
  else L.push(`# reset: ${s.resetHint ?? "a command that resets the test database"}   (strongly recommended)`);
  return `${L.join("\n")}\n`;
}
