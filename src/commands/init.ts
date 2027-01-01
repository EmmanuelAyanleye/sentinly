// `sentinly init`: look at the project, ask a few questions, and write
// sentinly.yml with everything it can guess filled in and clear blanks for the
// rest, plus the sentinly/ folder. The developer checks the guesses and fills
// the blanks; `sentinly doctor` then confirms it works.
import { findFirebase } from "../firebase/project.js";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { ensureGitignore } from "../config/confirm.js";
import { helperConfigText, type HelperSetup } from "../helpers/config-text.js";
import { djangoSetup } from "../helpers/django.js";
import { fastapiSetup } from "../helpers/fastapi.js";
import { supabaseSetup } from "../helpers/supabase-run.js";
import { isSupabaseProject } from "../helpers/supabase.js";
import { HelperError } from "../helpers/python.js";
import { readApp, type HiddenRoute } from "../copy/routes.js";

/** Every blank in the written file starts with this, so doctor can find what's left. */
import { BLANK, findBlanks } from "../config/blanks.js";
import { ME } from "../version.js";

export { BLANK, findBlanks };

export type Framework = "fastapi" | "django" | "flask" | "express" | "nestjs" | "nextjs" | "fastify" | "koa" | "laravel" | "rails" | "supabase" | "unknown";

export interface Route {
  method: string;
  /** With {placeholders}, like /api/bookings/{id}. */
  path: string;
  /** What its router has, like /{id}, when `path` also has where that router is mounted. */
  written?: string;
}

export interface Detected {
  framework: Framework;
  /** Where the app is likely to listen. */
  url: string;
  /** An OpenAPI path on the app, when the framework makes one. */
  openapi?: string;
  /** A health route, if one was found. */
  ready?: string;
  /** Routes read from the source, for frameworks without OpenAPI. */
  routes: Route[];
  /** Role names that appear together in the source, like ["customer", "staff", "admin"]. */
  roles: string[];
  auth: "token" | "cookie";
  login?: Route;
  signup?: Route;
  setRole?: Route;
  logout?: Route;
  /** The path every router is mounted under, like /api: it's part of url. */
  prefix?: string;
  /** A double-submit CSRF guard: the route that hands out the token, its field, and the header. */
  csrf?: { from: string; field?: string; header: string };
  /** The fields signup takes, read from a schema next to it, like ["name", "email", "password"]. */
  signupFields?: string[];
  /** Routes whose path is built at run time (`${...}`): not listed, as the config would read them from the environment. */
  dynamic?: string[];
  /** Settings that are in the routes' paths, with the default each has when nobody sets it. */
  defaults?: Record<string, string>;
  /** Every route has its full path, so there's no prefix left to find. */
  fullPaths?: true;
  /** Routes behind a mount path that can't be read, like app.use(BASE + "/notes", notes). Never tried, always said. */
  hidden?: HiddenRoute[];
  /** The one path in front of every route, when it can't be read. */
  under?: { text: string; where: string };
}

export interface Answers {
  url?: string;
  roles?: string[];
  /** Roles that may act on other accounts' records. */
  canAccessOthers?: string[];
  /** Does every user belong to an organisation? */
  tenants?: boolean;
  /** Roles that are really plans or flags, like pro_customer. */
  plans?: string[];
  /** Roles that sign in with an API key. */
  keys?: string[];
}

const SOURCE_EXT = /\.(js|mjs|cjs|ts|tsx|py|php|rb)$/;
const SKIP_DIR = new Set(["node_modules", ".git", "dist", "build", ".venv", "venv", "__pycache__", "vendor", "sentinly", "coverage", ".next", "test", "tests", "__tests__", "__mocks__"]);
/** Tests declare routes of their own, which the app doesn't have. */
const TEST_FILE = /\.(test|spec|e2e)\.[a-z]+$/;

/** Source files of the project, small enough to read, at most a few hundred. */
export function sourceFiles(dir: string, out: string[] = [], depth = 0): string[] {
  if (depth > 6 || out.length > 400) return out;
  for (const name of readdirSync(dir)) {
    if (name.startsWith(".") && name !== ".") continue;
    const path = join(dir, name);
    let st;
    try {
      st = statSync(path);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      if (!SKIP_DIR.has(name)) sourceFiles(path, out, depth + 1);
    } else if (SOURCE_EXT.test(name) && !TEST_FILE.test(name) && st.size < 500_000) out.push(path);
  }
  return out;
}

const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : "");

export function detectFramework(dir: string): Framework {
  const pkg = read(join(dir, "package.json"));
  const py = read(join(dir, "requirements.txt")) + read(join(dir, "pyproject.toml"));
  if (isSupabaseProject(dir)) return "supabase";
  if (/\bfastapi\b/i.test(py)) return "fastapi";
  if (/\bdjango\b/i.test(py)) return "django";
  if (/\bflask\b/i.test(py)) return "flask";
  if (read(join(dir, "composer.json")).includes("laravel/framework")) return "laravel";
  if (/\brails\b/.test(read(join(dir, "Gemfile")))) return "rails";
  if (pkg) {
    if (pkg.includes('"@nestjs/core"')) return "nestjs";
    if (pkg.includes('"next"')) return "nextjs";
    if (pkg.includes('"fastify"')) return "fastify";
    if (pkg.includes('"koa"')) return "koa";
    if (pkg.includes('"express"')) return "express";
  }
  return "unknown";
}

const DEFAULT_URL: Record<Framework, string> = {
  fastapi: "http://localhost:8000",
  django: "http://localhost:8000",
  flask: "http://localhost:5000",
  express: "http://localhost:3000",
  nestjs: "http://localhost:3000",
  nextjs: "http://localhost:3000",
  fastify: "http://localhost:3000",
  koa: "http://localhost:3000",
  laravel: "http://localhost:8000",
  rails: "http://localhost:3000",
  supabase: "http://localhost:54321",
  unknown: "http://localhost:3000",
};

/** Express-style routes: app.get("/api/x/:id", …), router.post('/y', …). */
export function readRoutes(code: string, dynamic: string[] = []): Route[] {
  const out: Route[] = [];
  const re = /\b(?:app|router|api|server|fastify)\s*\.\s*(get|post|put|patch|delete)\s*\(\s*(["'`])(\/[^"'`]*)\2/gi;
  for (const m of code.matchAll(re)) {
    // A template literal with ${...} is built at run time; sentinly.yml would read it from the environment.
    if (m[3]!.includes("${")) {
      dynamic.push(`${m[1]!.toUpperCase()} ${m[3]}`);
      continue;
    }
    const path = m[3]!.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, "{$1}");
    out.push({ method: m[1]!.toUpperCase(), path });
  }
  return out;
}

/** Role names listed together, like ["customer", "staff", "admin"] or CHECK (role IN (...)). Only names sentinly.yml can spell, unless any case will do. */
export function readRoles(code: string, anyCase = false): string[] {
  const lists = [
    ...code.matchAll(/ROLES\s*=\s*\[([^\]]+)\]/g),
    ...code.matchAll(/role\s+IN\s*\(([^)]+)\)/gi),
    ...code.matchAll(/Literal\[([^\]]+)\]/g),
  ].map((m) => [...m[1]!.matchAll(anyCase ? /["']([a-z][a-z0-9_-]*)["']/gi : /["']([a-z][a-z0-9_-]*)["']/g)].map((x) => x[1]!));
  const best = lists.filter((l) => l.length >= 2).sort((a, b) => b.length - a.length)[0];
  return best ? [...new Set(best)] : [];
}

const find = (routes: Route[], method: string, re: RegExp) => routes.find((r) => r.method === method && re.test(r.path));

/** The port the app listens on, from listen(4000), PORT ?? 4000 or PORT: ….default(4000). */
export function readPort(code: string): number | undefined {
  const m = /\.listen\(\s*(\d{2,5})\b/.exec(code) ?? /\bPORT\b[^\n]{0,80}?(?:\?\?|\|\||\bdefault\(|=)\s*["']?(\d{2,5})\b/.exec(code);
  const port = m ? Number(m[1]) : NaN;
  return port >= 1 && port <= 65535 ? port : undefined;
}

/** The top-level keys of a z.object({ … }) or a plain object, like name, email and password. */
function objectKeys(inner: string): string[] {
  let depth = 0;
  let flat = "";
  for (const ch of inner) {
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    else if (depth === 0) flat += ch;
  }
  return flat
    .split(",")
    .map((part) => /^\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*(?::|$)/.exec(part)?.[1])
    .filter((k): k is string => k !== undefined);
}

/** The fields of a signup schema, like `const signupBody = z.object({ name: …, email, password: … })`. */
export function readSignupFields(code: string): string[] | undefined {
  const m = /\b(?:sign_?up|register)\w*\s*=\s*z\s*\.\s*(?:strict)?[oO]bject\(\s*\{/i.exec(code);
  if (!m) return undefined;
  let depth = 1;
  let i = m.index + m[0].length;
  const start = i;
  for (; i < code.length && depth > 0; i++) {
    if (code[i] === "{") depth++;
    else if (code[i] === "}") depth--;
  }
  const keys = objectKeys(code.slice(start, i - 1));
  return keys.length ? keys : undefined;
}

/**
 * The one path every router is mounted under, like app.use("/api", api). Routes are read without
 * it, so it goes on the app's address. Two or more mount paths: none, since they can't share one.
 */
export function readMountPrefix(code: string, routes: Route[] = []): string | undefined {
  const all = new Set([...code.matchAll(/\b(?:app|server)\s*\.\s*use\(\s*["'`](\/[\w\-/]*[\w-])["'`]\s*,/g)].map((m) => m[1]!));
  // A router: a plain name, like app.use("/api", api). An inline middleware isn't one.
  const routers = new Set([...code.matchAll(/\b(?:app|server)\s*\.\s*use\(\s*["'`](\/[\w\-/]*[\w-])["'`]\s*,\s*[A-Za-z_$][\w$]*\s*\)/g)].map((m) => m[1]!));
  if (all.size !== 1 || routers.size !== 1) return undefined;
  const prefix = [...routers][0]!;
  // Routes that already start with it were written in full.
  return routes.some((r) => r.path === prefix || r.path.startsWith(`${prefix}/`)) ? undefined : prefix;
}

/** A double-submit CSRF guard: a GET route named for the token, the header writes echo it in, and its field. */
export function readCsrf(code: string, routes: Route[]): Detected["csrf"] {
  const route = find(routes, "GET", /csrf|xsrf/i);
  if (!route) return undefined;
  const header = /["'`](x-(?:csrf|xsrf)-token)["'`]/i.exec(code)?.[1] ?? "X-CSRF-Token";
  const field = /\b(csrfToken|csrf_token|xsrfToken|xsrf_token|csrf)\s*:/.exec(code)?.[1];
  return { from: `GET ${route.path}`, header, ...(field ? { field } : {}) };
}

/** Every source file's text, by path from a folder. */
export const sourcesIn = (dir: string): Map<string, string> => new Map(sourceFiles(dir).map((f) => [relative(dir, f).split(sep).join("/"), read(f)]));

/** The route that signs in or up. With full paths, the route's own words count before its router's, and an admin's own sign-in comes last. */
function signRoute(routes: Route[], full: boolean, re: RegExp): Route | undefined {
  if (!full) return find(routes, "POST", re);
  const last = (r: Route) => r.path.split("/").filter((s) => s && !s.startsWith("{")).at(-1) ?? "";
  const rank = (r: Route) => (/(^|\/)(admin|staff|internal)\b/i.test(r.path) ? 4 : 0) + (re.test(last(r)) ? 0 : 2) + (re.test(r.written ?? "") ? 0 : 1);
  return routes.filter((r) => r.method === "POST" && re.test(r.path)).sort((a, b) => rank(a) - rank(b))[0];
}

const HEALTH_WORD = /^(health\w*|ping|status|ready|readyz|live|livez)$/i;
/** A route that only says the app is up. A full path has its router's words in it too, and /shipping isn't a ping. */
export const isHealth = (r: Route, full: boolean): boolean => (full ? HEALTH_WORD.test(r.path.split("/").at(-1) ?? "") : /health|ping|status|ready/i.test(r.path));

export function detect(dir: string, sources = sourcesIn(dir)): Detected {
  const framework = detectFramework(dir);
  const code = [...sources.values()].join("\n");
  const app = framework === "fastapi" ? undefined : readApp(sources);
  const full = app?.paths === "full";
  const dynamic = app?.dynamic ?? [];
  // A template literal with ${...} is built at run time; sentinly.yml would read it from the environment.
  const routes = dedupe((app?.routes ?? []).filter((r) => r.sure && !r.path.includes("${")).map((r) => ({ method: r.method, path: r.path, ...(full ? { written: r.written } : {}) })));
  const health = full
    ? routes.filter((r) => r.method === "GET" && !r.path.includes("{") && isHealth(r, true)).sort((a, b) => a.path.length - b.path.length)[0]?.path
    : /["'`](\/(?:api\/)?(?:health|healthz|ping|status))["'`]/.exec(code)?.[1];
  const tokenish = /access_token|Bearer|jwt|Authorization/i.test(code);
  const cookieish = /res\.cookie\(|set_cookie|Set-Cookie|session/i.test(code);
  const port = framework === "unknown" || !["fastapi", "django", "supabase"].includes(framework) ? readPort(code) : undefined;
  const csrf = readCsrf(code, routes);
  const prefix = app?.paths === "shared" ? app.prefix : app?.paths === "written" ? readMountPrefix(code, routes) : undefined;
  const signupFields = readSignupFields(code);
  return {
    framework,
    url: `${port ? `http://localhost:${port}` : DEFAULT_URL[framework]}${prefix ?? ""}`,
    ...(prefix ? { prefix } : {}),
    ...(csrf ? { csrf } : {}),
    ...(signupFields ? { signupFields } : {}),
    ...(framework === "fastapi" ? { openapi: "/openapi.json" } : {}),
    ...(health ? { ready: health } : {}),
    routes,
    roles: readRoles(code),
    // FastAPI apps sign in with a bearer token far more often than with a cookie.
    auth: cookieish && !/access_token/.test(code) ? "cookie" : tokenish || framework === "fastapi" ? "token" : "cookie",
    ...optional("login", signRoute(routes, full, /log-?in|sign-?in|session|auth\/token/i)),
    ...optional("signup", signRoute(routes, full, /sign-?up|register/i)),
    ...optional("setRole", find(routes, "PATCH", /admin.*users\/\{/i) ?? find(routes, "PUT", /admin.*users\/\{/i)),
    ...optional("logout", find(routes, "POST", /log-?out|sign-?out/i)),
    ...(dynamic.length ? { dynamic } : {}),
    ...(app?.defaults ? { defaults: app.defaults } : {}),
    ...(full ? { fullPaths: true as const } : {}),
    ...(app?.hidden.length ? { hidden: app.hidden } : {}),
    ...(app?.under ? { under: app.under } : {}),
  };
}

function optional<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, V>);
}

function dedupe(routes: Route[]): Route[] {
  const seen = new Set<string>();
  return routes.filter((r) => {
    const k = `${r.method} ${r.path}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** What a path is about: notes, for /api/notes. */
export const thingOf = (path: string): string => path.split("/").filter((s) => s && !s.startsWith("{")).at(-1) ?? "records";

/** Two kinds of record can have one word for a name. The shortest path keeps it: /api/notes is notes, /api/admin/notes admin_notes. */
export function nameApart(list: Array<{ name: string; create: Route }>): void {
  const taken = new Set<string>();
  const length = (r: { create: Route }) => r.create.path.split("/").filter(Boolean).length;
  for (const r of [...list].sort((a, b) => length(a) - length(b))) {
    const words = r.create.path.split("/").filter((s) => s && !s.startsWith("{")).slice(0, -1);
    let name = r.name;
    while (taken.has(name) && words.length) name = `${words.pop()!}_${name}`;
    for (let n = 2; taken.has(name); n++) name = `${r.name}_${n}`;
    taken.add((r.name = name));
  }
}

/** Resources: a POST /x/plural next to routes on /x/plural/{id}. Children go under their parent. */
export function guessResources(routes: Route[]): Array<{ name: string; create: Route; routes: Route[]; parent?: string }> {
  const out: Array<{ name: string; create: Route; routes: Route[]; parent?: string }> = [];
  for (const create of routes.filter((r) => r.method === "POST" && !/\{[^}]+\}$/.test(r.path))) {
    const base = create.path.replace(/\/+$/, "");
    const own = routes.filter((r) => {
      if (!r.path.startsWith(`${base}/{`)) return false;
      const rest = r.path.slice(base.length + 1);
      return !rest.slice(rest.indexOf("}") + 1).includes("{");
    });
    if (!own.length) continue;
    out.push({ name: thingOf(base), create, routes: own });
  }
  nameApart(out);
  // Another resource's create action belongs to that resource, not to its parent.
  const creates = new Set(out.map((r) => `${r.create.method} ${r.create.path}`));
  for (const r of out) r.routes = r.routes.filter((x) => !creates.has(`${x.method} ${x.path}`));
  // A resource whose create path sits under another's record is that one's child.
  for (const r of out) {
    const parent = out.find((p) => p !== r && r.create.path.startsWith(p.create.path.replace(/\/+$/, "") + "/{"));
    if (parent) r.parent = parent.name;
  }
  return out;
}

/** A value read from the source or typed in: plain when it's only path characters, else a JSON string. */
const q = (value: string) => (/^(?:[A-Z]+ )?\/[A-Za-z0-9_\-./]*$/.test(value) ? value : JSON.stringify(value));
/** A role name: a plain word, so it's safe as a YAML key and in a list. */
/** As sentinly.yml spells a role: lowercase. */
export const ROLE_NAME = /^[a-z][a-z0-9_-]*$/;
const blank = (what: string) => JSON.stringify(`${BLANK}: ${what}>`);

/** The sentinly.yml text. Guesses are written as values; blanks as "<FILL IN: …>" strings with a comment. */
export function writeConfigText(d: Detected, a: Answers): string {
  const roles = a.roles?.length ? a.roles : d.roles.length ? d.roles : ["customer", "admin"];
  const keys = a.keys ?? [];
  const plans = a.plans ?? [];
  const allRoles = [...roles, ...plans.filter((p) => !roles.includes(p)), ...keys.filter((k) => !roles.includes(k))];
  const resources = guessResources(d.routes);
  const L: string[] = [];
  L.push(`# Written by sentinly init. Check the guesses, fill every <FILL IN …>, then run: ${ME} doctor`);
  L.push("version: 1", "app:", `  url: ${JSON.stringify(a.url ?? d.url)}        # must be localhost, 127.0.0.1 or ::1${d.prefix ? `; the routes below are served under ${d.prefix}` : ""}`);
  L.push(d.ready ? `  ready: ${q(d.ready)}` : "  # ready: /health                # a route that answers 2xx once the app is up");
  L.push(`framework: ${d.framework === "unknown" ? "none" : ["fastapi", "supabase", "django"].includes(d.framework) ? d.framework : "none"}`);
  L.push("actions:");
  if (d.openapi) L.push(`  openapi: ${q(d.openapi)}`);
  else {
    L.push("  # No API description was found, so these routes were read from the source. A browser recording");
    L.push("  # (actions.har) adds the request bodies for edits; see the README.");
    if (d.ready) L.push("  ignore:", `    - ${q(`GET ${d.ready}`)}`);
    const listed = d.routes.filter((r) => !resources.some((res) => res.create === r || res.routes.includes(r)));
    // Edits outside a resource need a body from somewhere: a recording is the easy way.
    const bare = listed.filter((r) => (r.method === "PATCH" || r.method === "PUT" || r.method === "POST") && !/log-?in|log-?out|sign-?up|register|sign-?out/i.test(r.path));
    if (bare.length) {
      L.push(`  har: ${blank(`a browser recording (.har) with these requests in it, for their bodies: ${bare.map((r) => `${r.method} ${r.path}`).join(", ")}. Or remove this line and list them under ignore`)}`);
    }
    if (listed.length) {
      L.push("  extra:");
      for (const r of listed) L.push(`    - ${q(`${r.method} ${r.path}`)}`);
    }
    for (const [name, value] of Object.entries(d.defaults ?? {})) L.push(`  # ${name} is in some of these paths. They're written for its default, ${JSON.stringify(value)}. If you set it, change them.`);
    if (d.dynamic?.length) {
      L.push("  # Not listed, as their paths are built at run time. Add each by hand with its real path:");
      for (const r of d.dynamic) L.push(`  #   ${r.replace(/[\r\n]/g, " ")}`);
    }
    const hidden = (d.hidden ?? []).filter((r) => r.why !== "beside");
    if (hidden.length) {
      L.push("  # Not listed, as Sentinly can't read where their router is mounted. Add each by hand with its real path,");
      L.push("  # the ones with an {id} under resources, with what makes a record of it:");
      for (const r of hidden) L.push(`  #   ${r.action.replace(/[\r\n]/g, " ")}   (${r.where})`);
    }
    if (d.under) L.push(`  # These are all mounted at ${d.under.text.replace(/[\r\n]/g, " ")} (${d.under.where}), which Sentinly can't read. Put the real path at the end of url.`);
  }
  if (resources.length) {
    L.push("resources:                          # how each account makes records of its own");
    for (const r of resources) {
      L.push(`  ${r.name}:`);
      if (r.parent) L.push(`    parent: ${r.parent}`);
      L.push(`    create: ${q(`${r.create.method} ${r.create.path}`)}`);
      L.push(`    body: ${blank(`a JSON body that creates one ${r.name.replace(/s$/, "")}, with "{marker}" in a text field`)}`);
      L.push("    routes:");
      for (const x of r.routes) L.push(`      - ${q(`${x.method} ${x.path}`)}`);
      if (!d.openapi && r.routes.some((x) => x.method === "PATCH" || x.method === "PUT")) {
        L.push(`    update_body: ${blank("the fields an edit changes, like { seats: 3 }")}`);
      }
    }
  } else if (!d.openapi) {
    L.push(`resources: {}                        # ${BLANK}: add each record type users own, if init missed it>`);
  }
  L.push("auth:");
  L.push(`  type: ${d.auth}`);
  L.push(`  login: ${d.login ? q(`${d.login.method} ${d.login.path}`) : blank('the login action, like "POST /api/login"')}`);
  L.push('  body: { email: "{email}", password: "{password}" }');
  if (d.auth === "token") L.push("  token_field: access_token        # where the token is in the login answer");
  if (d.csrf) {
    L.push("  csrf:                             # every write, the login too, sends back a token from this route");
    L.push(`    from: ${q(d.csrf.from)}`);
    L.push(`    field: ${d.csrf.field ?? blank(`where the token is in the answer of ${d.csrf.from}, like csrfToken (or use cookie: <its cookie's name>)`)}`);
    L.push(`    header: ${d.csrf.header}`);
  }
  // The signup body: the fields read from its schema, else email and password.
  const signupBody = () => {
    const fields = d.signupFields ?? ["email", "password"];
    const value = (f: string) =>
      /e-?mail/i.test(f) ? '"{email}"' : /pass/i.test(f) ? '"{password}"' : a.tenants && /^(org|organi[sz]ation|team|tenant|company)_?id$/i.test(f) ? '"{org_id}"' : '"sentinly"';
    const parts = fields.map((f) => `${f}: ${value(f)}`);
    if (a.tenants && !fields.some((f) => /_?id$/i.test(f))) parts.push('org_id: "{org_id}"');
    return `{ ${parts.join(", ")} }${fields.some((f) => !/e-?mail|pass/i.test(f)) ? "   # check the other fields' values" : ""}`;
  };
  const signInRoles = allRoles.filter((r) => !keys.includes(r));
  L.push("accounts:");
  if (d.signup && !d.setRole && signInRoles.length === 1 && !a.tenants) {
    L.push(`  method: signup                    # every test account signs up as ${signInRoles[0]}`);
    L.push(`  signup: ${q(`${d.signup.method} ${d.signup.path}`)}`);
    L.push(`  signup_body: ${signupBody()}`);
  } else if (d.signup && d.setRole) {
    L.push("  method: signup");
    L.push(`  signup: ${q(`${d.signup.method} ${d.signup.path}`)}`);
    L.push(`  signup_body: ${signupBody()}`);
    if (roles[0]) L.push(`  signup_role: ${roles[0]}              # the role a new signup gets`);
    L.push(`  set_role: ${q(`${d.setRole.method} ${d.setRole.path.replace(/\{[^}]+\}$/, "{user_id}")}`)}`);
    L.push('  set_role_body: { role: "{role}" }');
    if (plans.length) {
      L.push("  role_bodies:");
      for (const p of plans) L.push(`    ${p}: ${blank(`the set_role body that gives ${p}, like { role: customer, plan: pro }`)}`);
    }
    L.push('  admin: { email: "${SENTINLY_ADMIN_EMAIL}", password: "${SENTINLY_ADMIN_PASSWORD}" }   # the test super admin, from your environment');
  } else {
    L.push("  method: manual                    # or seed, with a command that creates them");
    L.push("  accounts:");
    for (const r of allRoles.filter((x) => !keys.includes(x))) {
      L.push(`    ${r}:`);
      for (const n of [1, 2]) L.push(`      - { email: ${blank(`${r} test account ${n}`)}, password: "\${SENTINLY_${r.toUpperCase().replace(/-/g, "_")}_${n}_PASSWORD}" }`);
    }
  }
  L.push(`roles: [${allRoles.join(", ")}]`);
  if (a.canAccessOthers) {
    L.push(`can_access_others: [${a.canAccessOthers.join(", ")}]   # roles allowed to act on other people's records`);
  } else {
    // Not answered: left out, so each cross-record try is "needs review" rather than red.
    const guess = roles.filter((r) => /staff|admin|support|manager|owner|moderator/i.test(r));
    L.push(`# can_access_others: [${guess.join(", ")}]   # roles allowed to act on other people's records. Until it's set, every`);
    L.push("#                                       try on another account's record is marked \"needs review\".");
  }
  if (a.tenants) {
    L.push("tenants:");
    L.push(`  create: ${blank('the action that makes an organisation, like "POST /api/orgs"')}`);
    L.push("  field: org_id");
  }
  if (keys.length) {
    L.push("api_keys:");
    for (const k of keys) {
      L.push(`  ${k}:`);
      L.push(`    of: ${roles[0] ?? "customer"}`);
      L.push(`    create: ${blank('the action that makes a key, like "POST /api/keys"')}`);
      L.push(`    body: ${blank("the body for a key with this role's powers, like { scope: read }")}`);
    }
  }
  L.push(`# reset: ${BLANK}: a command that resets the test database, like "npm run reset">   (strongly recommended)`);
  return L.join("\n") + "\n";
}

export interface InitOutcome {
  path: string;
  framework: Framework;
  /** The framework helper that wrote the file, when one did. */
  helper?: string;
  /** Why the helper couldn't, when it was tried and init fell back to questions and blanks. */
  helperSkipped?: string;
  blanks: string[];
  guessed: { routes: number; resources: number; roles: string[] };
}

/** Write sentinly.yml and the sentinly/ folder. */
export function runInit(dir: string, answers: Answers, options: { force?: boolean; file?: string; log?: (line: string) => void } = {}): InitOutcome {
  const file = options.file ?? "sentinly.yml";
  const path = join(dir, file);
  if (existsSync(path) && !options.force) throw new InitError(alreadyThere(file));
  const none = nothingToSetUp(dir);
  if (none) throw new InitError(none);
  checkAnswers(answers);
  const d = detect(dir);
  const helped = helperText(dir, d.framework, answers, options.log ?? (() => {}));
  const text = helped.text ?? writeConfigText(d, answers);
  writeFileSync(path, text);
  ensureGitignore(dir);
  return {
    path: relative(process.cwd(), path) || file,
    framework: d.framework,
    ...(helped.text ? { helper: d.framework } : {}),
    ...(helped.skipped ? { helperSkipped: helped.skipped } : {}),
    blanks: findBlanks(text),
    guessed: helped.setup
      ? { routes: helped.setup.routeCount ?? helped.setup.resources.reduce((n, r) => n + r.routes.length + 1, 0), resources: helped.setup.resources.length, roles: helped.setup.roles }
      : { routes: d.routes.length, resources: guessResources(d.routes).length, roles: answers.roles ?? d.roles },
  };
}

export class InitError extends Error {}

/** The framework a config is for: its own setting, or what the project's files say when it's auto. */
export function frameworkOf(dir: string, setting: string): string {
  return setting === "auto" ? detectFramework(dir) : setting;
}

/** The framework helpers init can hand over to. */
const HELPERS: Partial<Record<Framework, (dir: string, a: Answers) => HelperSetup>> = {
  fastapi: (dir, a) => fastapiSetup(dir, { ...(a.url ? { url: a.url } : {}), ...(a.roles ? { roles: a.roles } : {}), ...(a.canAccessOthers ? { canAccessOthers: a.canAccessOthers } : {}) }),
  supabase: (dir, a) => supabaseSetup(dir, { ...(a.roles ? { roles: a.roles } : {}), ...(a.canAccessOthers ? { canAccessOthers: a.canAccessOthers } : {}) }),
  django: (dir, a) => djangoSetup(dir, { ...(a.url ? { url: a.url } : {}), ...(a.roles ? { roles: a.roles } : {}), ...(a.canAccessOthers ? { canAccessOthers: a.canAccessOthers } : {}) }),
};

/** The whole file from a helper, or why it couldn't write it (init then asks and leaves blanks as usual). */
function helperText(dir: string, framework: Framework, a: Answers, log: (line: string) => void): { text?: string; skipped?: string; setup?: HelperSetup } {
  const helper = HELPERS[framework];
  if (!helper) return {};
  if (a.plans?.length || a.keys?.length) return { skipped: "plan and API key roles aren't handled by the helper yet" };
  log(
    framework === "supabase"
      ? "The supabase helper reads the local stack (supabase status) and its database schema. It only works with a stack on this machine."
      : `The ${framework} helper loads the app's code with the project's own Python to read its routes. It doesn't start the server or send any request.`,
  );
  try {
    const setup = helper(dir, a);
    return { text: helperConfigText(setup), setup };
  } catch (err) {
    if (err instanceof HelperError) return { skipped: err.message };
    throw err;
  }
}

/**
 * Roles that surely may act on other people's records: the guess for can_access_others. Only plain
 * staff words. An owner, an agent or a team_admin may be a customer like any other, and a wrong
 * guess hides a hole, while a missing one only shows a red that's easy to accept.
 */
export const STAFF_LIKE = /^(((super|site|system|platform)[_-]?)?admin(istrator)?|staff|support|moderator|super[_-]?user)$/i;

/** Names that could be staff, or a customer like any other: a restaurant's owner, a letting agent. */
export const MAYBE_STAFF = /admin|staff|manager|owner|operator|agent|editor|employee|worker|supervisor|lead|support|super|moderat|review|audit|teacher|doctor|coach|root/i;

/** A project that's only Firestore rules has nothing to set up. Undefined when there's an API to set up too. */
export function nothingToSetUp(dir: string): string | undefined {
  const rules = (() => {
    try {
      return findFirebase(dir)?.rules;
    } catch {
      return undefined;
    }
  })();
  return rules && !detect(dir).routes.length ? `This is a Firebase project with its rules in ${rules}, and Sentinly works everything out from those. There's nothing to set up. Just run: ${ME}` : undefined;
}

/** What init says when the config is already there. */
export const alreadyThere = (file: string): string => `${file} already exists. To write over it, run the same command with --force at the end, like: ${ME} init --force`;

/** Typed answers go into the YAML: refuse what isn't a plain role name or a plain URL. */
export function checkAnswers(a: Answers): void {
  const names = [...(a.roles ?? []), ...(a.canAccessOthers ?? []), ...(a.plans ?? []), ...(a.keys ?? [])];
  const bad = names.filter((n) => !ROLE_NAME.test(n));
  if (bad.length) {
    throw new InitError(`Role names must be lowercase plain words (letters, digits, _ and -): ${bad.map((b) => JSON.stringify(b)).join(", ")}`);
  }
  if (a.url !== undefined) {
    let ok = !/\s/.test(a.url);
    try {
      ok &&= ["http:", "https:"].includes(new URL(a.url).protocol);
    } catch {
      ok = false;
    }
    if (!ok) throw new InitError(`${JSON.stringify(a.url)} isn't a web address, like http://localhost:3000`);
  }
}

