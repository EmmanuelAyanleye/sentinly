// The FastAPI helper: reads the app's routes and OpenAPI description from inside,
// with the project's own Python, and writes a sentinly.yml with nothing left to fill.
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { HelperResource, HelperSetup } from "./config-text.js";
import { findPython, HelperError, moduleOf, pythonFiles, read, remoteDatabaseSetting, runPython } from "./python.js";

interface ProbeRoute {
  path: string;
  methods: string[];
  /** Names of the dependencies the route runs, nested ones included, like require_admin. */
  deps: string[];
}
export interface Probe {
  routes: ProbeRoute[];
  openapi_url: string | null;
  openapi: OpenApi;
}
type Schema = {
  $ref?: string;
  type?: string;
  format?: string;
  enum?: unknown[];
  examples?: unknown[];
  example?: unknown;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  properties?: Record<string, Schema>;
  required?: string[];
  anyOf?: Schema[];
  oneOf?: Schema[];
  allOf?: Schema[];
  items?: Schema;
};
interface Operation {
  requestBody?: { content?: Record<string, { schema?: Schema }> };
  responses?: Record<string, { content?: Record<string, { schema?: Schema }> }>;
}
interface OpenApi {
  paths?: Record<string, Record<string, Operation>>;
  components?: { schemas?: Record<string, Schema> };
}

/** Reads the app from inside: every APIRoute with its dependencies, and app.openapi(). */
const PROBE = `
import importlib, json, sys
sys.path.insert(0, ".")
module_name, var = sys.argv[1], sys.argv[2]
mod = importlib.import_module(module_name)
app = getattr(mod, var)
from fastapi.routing import APIRoute
def deps(d, out):
    for x in d.dependencies:
        name = getattr(x.call, "__name__", None)
        if name:
            out.append(name)
        deps(x, out)
    return out
routes = [{"path": r.path, "methods": sorted(r.methods or []), "deps": deps(r.dependant, [])} for r in app.routes if isinstance(r, APIRoute)]
print(json.dumps({"routes": routes, "openapi_url": app.openapi_url, "openapi": app.openapi() if app.openapi_url else {}}, default=str))
`;

/** The module and variable that hold the FastAPI app, like app.main and app. */
export function findFastApiApp(dir: string): { module: string; variable: string; file: string } | undefined {
  for (const file of pythonFiles(dir)) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?::\s*FastAPI\s*)?=\s*FastAPI\(/m.exec(read(file));
    if (m) return { module: moduleOf(dir, file), variable: m[1]!, file };
  }
  return undefined;
}

export function probeFastApi(dir: string): { probe: Probe; python: string; app: NonNullable<ReturnType<typeof findFastApiApp>> } {
  const app = findFastApiApp(dir);
  if (!app) throw new HelperError("No `app = FastAPI(...)` found in the project's Python files.");
  // Importing the app runs its module code, which often opens the database: never toward another machine.
  const remote = remoteDatabaseSetting(dir);
  if (remote) throw new HelperError(remote);
  const python = findPython(dir);
  const probe = runPython<Probe>(dir, python.command, PROBE, [app.module, app.variable]);
  return { probe, python: python.relative, app };
}

// ---------- reading the description ----------

function resolve(spec: OpenApi, s: Schema | undefined): Schema | undefined {
  if (!s) return undefined;
  if (s.$ref) return resolve(spec, spec.components?.schemas?.[s.$ref.split("/").at(-1)!]);
  // Optional[X] is anyOf [X, null]: use X.
  const choice = s.anyOf ?? s.oneOf;
  if (choice) return resolve(spec, choice.find((c) => c.type !== "null"));
  if (s.allOf?.length === 1) return resolve(spec, s.allOf[0]);
  return s;
}

const json = (m?: { content?: Record<string, { schema?: Schema }> }) => m?.content?.["application/json"]?.schema;

function requestSchema(spec: OpenApi, method: string, path: string): Schema | undefined {
  return resolve(spec, json(spec.paths?.[path]?.[method.toLowerCase()]?.requestBody));
}

function responseSchema(spec: OpenApi, method: string, path: string): Schema | undefined {
  const responses = spec.paths?.[path]?.[method.toLowerCase()]?.responses ?? {};
  const ok = Object.keys(responses).find((c) => /^2/.test(c));
  return ok ? resolve(spec, json(responses[ok])) : undefined;
}

const MARKER_FIELD = /^(note|notes|text|title|name|description|comment|body|content|message|summary|label)$/i;

/** A value the app will accept for one field. */
function sample(spec: OpenApi, name: string, raw: Schema): unknown {
  const s = resolve(spec, raw) ?? {};
  if (s.examples?.length) return s.examples[0];
  if (s.example !== undefined) return s.example;
  if (s.enum?.length) return s.enum[0];
  if (s.default !== undefined && s.default !== null && s.default !== "") return s.default;
  switch (s.type) {
    case "integer":
    case "number":
      return Math.max(s.minimum ?? 1, Math.min(s.maximum ?? 2, 2));
    case "boolean":
      return false;
    case "array":
      return [];
    case "object":
      return {};
    default:
      if (s.format === "date" || (/date/i.test(name) && s.minLength === 10)) return "2027-01-10";
      if (s.format === "date-time") return "2027-01-10T10:00:00Z";
      if (s.format === "email" || /email/i.test(name)) return "sentinly@example.com";
      if (s.format === "uuid") return "00000000-0000-4000-8000-000000000000";
      return "x".repeat(Math.max(1, Math.min(s.minLength ?? 1, s.maxLength ?? 1)));
  }
}

/** A create body: every required field, plus "{marker}" in a free text field. */
export function bodyFor(spec: OpenApi, schema: Schema | undefined): Record<string, unknown> | undefined {
  if (!schema?.properties) return undefined;
  const props = schema.properties;
  const required = new Set(schema.required ?? []);
  const body: Record<string, unknown> = {};
  for (const [name, p] of Object.entries(props)) if (required.has(name)) body[name] = sample(spec, name, p);
  // The marker needs a string field with room for it (about 40 characters).
  const roomy = (n: string) => {
    const s = resolve(spec, props[n]!);
    return s?.type === "string" && !s.enum && !s.format && (s.maxLength ?? 1000) >= 40;
  };
  const markerField = Object.keys(props).find((n) => MARKER_FIELD.test(n) && roomy(n)) ?? Object.keys(props).find(roomy);
  if (!markerField) return undefined;
  body[markerField] = "{marker}";
  return body;
}

// ---------- building the config ----------

const LOGIN = /\/(log-?in|sign-?in|token|auth\/token|session)s?$/i;
const SIGNUP = /\/(sign-?up|register|users)$/i;
const TENANT = /\/(orgs|organi[sz]ations|teams|workspaces|tenants|companies)$/i;
const HEALTH = /^\/(?:api\/)?(health|healthz|ping|status|ready)$/i;
const USED_UP = /\/(cancel|archive|close|void|deactivate|revoke|complete|finish|expire)$/i;

export interface FastApiAnswers {
  url?: string;
  roles?: string[];
  canAccessOthers?: string[];
}

export function fastapiSetup(dir: string, answers: FastApiAnswers = {}): HelperSetup {
  const { probe, python, app } = probeFastApi(dir);
  return buildFastApiSetup(probe, answers, { python, appModule: app.module, dir });
}

export function buildFastApiSetup(probe: Probe, answers: FastApiAnswers, where: { python: string; appModule: string; dir: string }): HelperSetup {
  const spec = probe.openapi;
  const routes = probe.routes.flatMap((r) => r.methods.filter((m) => m !== "HEAD" && m !== "OPTIONS").map((m) => ({ method: m, path: r.path, deps: r.deps })));
  const notes = [`Read ${routes.length} routes and the OpenAPI description from ${where.appModule}, from inside the app.`];
  const find = (method: string, re: RegExp) => routes.find((r) => r.method === method && re.test(r.path));

  const ready = routes.find((r) => r.method === "GET" && HEALTH.test(r.path))?.path;

  // Sign-in: the login route and the token field its answer carries.
  const login = find("POST", LOGIN);
  if (!login) throw new HelperError("No login route found (like POST /api/login).");
  const loginIn = requestSchema(spec, "POST", login.path);
  const loginOut = responseSchema(spec, "POST", login.path);
  const tokenField = Object.keys(loginOut?.properties ?? {}).find((k) => /token/i.test(k));
  const idField = Object.keys(loginIn?.properties ?? {}).find((k) => /email|username|login/i.test(k)) ?? "email";
  const passField = Object.keys(loginIn?.properties ?? {}).find((k) => /pass/i.test(k)) ?? "password";
  if (!loginIn) throw new HelperError(`${login.method} ${login.path} doesn't take a JSON body, which the helper can't sign in with yet.`);

  // Roles: the enum on a "role" field anywhere in the description.
  const enums = Object.values(spec.components?.schemas ?? {})
    .map((s) => resolve(spec, s.properties?.role)?.enum)
    .filter((e): e is unknown[] => Array.isArray(e) && e.length >= 2)
    .sort((a, b) => b.length - a.length);
  const roles = answers.roles?.length ? answers.roles : ((enums[0] ?? []).map(String) as string[]);
  if (!roles.length) throw new HelperError("No list of roles found (like a role field with an enum). Pass them with --roles.");

  // Organisations: a create route for them, and the field that ties a user to one.
  const tenantCreate = find("POST", TENANT);
  const signup = find("POST", SIGNUP);
  const signupIn = signup ? requestSchema(spec, "POST", signup.path) : undefined;
  const tenantField = tenantCreate ? Object.keys(signupIn?.properties ?? {}).find((k) => /^(org|organi[sz]ation|team|workspace|tenant|company)_?id$/i.test(k)) : undefined;

  // Accounts: signup plus an admin route that sets a user's role.
  const setRole = routes.find((r) => (r.method === "PATCH" || r.method === "PUT") && /users?\/\{[^}]+\}$/.test(r.path) && requestSchema(spec, r.method, r.path)?.properties?.role);
  if (!signup || !signupIn || !setRole) throw new HelperError("No signup route and admin route that sets a user's role were found, so the helper can't make test accounts.");
  const signupBody: Record<string, unknown> = {};
  for (const name of signupIn.required ?? []) signupBody[name] = sample(spec, name, signupIn.properties![name]!);
  // The sign-in name: an email field, else the one login takes (like username).
  const signupProps = Object.keys(signupIn.properties ?? {});
  signupBody[signupProps.find((k) => /email/i.test(k)) ?? (signupProps.includes(idField) ? idField : "email")] = "{email}";
  signupBody[Object.keys(signupIn.properties ?? {}).find((k) => /pass/i.test(k)) ?? "password"] = "{password}";
  if (tenantField) signupBody[tenantField] = "{org_id}";

  // Records: a collection create next to routes on one record.
  const skip = new Set([login.path, signup.path, tenantCreate?.path]);
  const resources: HelperResource[] = [];
  for (const create of routes.filter((r) => r.method === "POST" && !skip.has(r.path) && !r.path.endsWith("}"))) {
    const own = routes.filter((r) => r.path.startsWith(`${create.path}/{`));
    if (!own.length) continue;
    const name = create.path.split("/").filter(Boolean).at(-1)!.replace(/[^A-Za-z0-9_-]/g, "_");
    const body = bodyFor(spec, requestSchema(spec, "POST", create.path));
    if (!body) {
      notes.push(`${create.method} ${create.path}: no text field to put a marker in, so ${name} isn't a record type here.`);
      continue;
    }
    const recordRoutes = own.map((r) => `${r.method} ${r.path}`);
    const destructive = own.filter((r) => r.method === "POST" && USED_UP.test(r.path)).map((r) => `${r.method} ${r.path}`);
    resources.push({ name, create: `POST ${create.path}`, body, routes: recordRoutes, ...(destructive.length ? { destructive } : {}) });
  }

  // A 200 that says it failed: any answer with a "success" (or "ok") true/false field.
  const flags = new Set<string>();
  for (const [path, ops] of Object.entries(spec.paths ?? {})) {
    for (const method of Object.keys(ops)) {
      const out = responseSchema(spec, method, path);
      for (const f of ["success", "ok"]) if (resolve(spec, out?.properties?.[f])?.type === "boolean") flags.add(f);
    }
  }

  // Role-only actions: a dependency named after a role, like require_admin or staff_required.
  const only: Record<string, string[]> = {};
  for (const r of routes) {
    const named = r.deps.flatMap((d) => roles.filter((role) => new RegExp(`(^|_)${role}(_|$)`, "i").test(d)));
    if (named.length) only[`${r.method} ${r.path}`] = [...new Set(named)];
  }

  // A reset module next to the app, like app/reset.py with a __main__ block.
  const pkg = dirname(where.appModule.split(".").join("/"));
  const resetFile = join(where.dir, pkg, "reset.py");
  const reset = existsSync(resetFile) && /__main__/.test(read(resetFile)) ? `${where.python} -m ${[...pkg.split("/").filter((p) => p && p !== "."), "reset"].join(".")}` : undefined;
  if (reset) notes.push(`reset runs ${pkg === "." ? "" : `${pkg}/`}reset.py, which wipes the test database before and after each run.`);

  return {
    framework: "fastapi",
    notes,
    url: answers.url ?? "http://localhost:8000",
    ...(ready ? { ready, ignore: [`GET ${ready}`] } : {}),
    ...(probe.openapi_url ? { openapi: probe.openapi_url } : {}),
    resources,
    auth: { type: tokenField ? "token" : "cookie", login: `POST ${login.path}`, body: { [idField]: "{email}", [passField]: "{password}" }, ...(tokenField && tokenField !== "access_token" ? { token_field: tokenField } : {}) },
    accounts: {
      method: "signup",
      signup: `POST ${signup.path}`,
      signup_body: signupBody,
      signup_role: roles[0]!,
      set_role: `${setRole.method} ${setRole.path.replace(/\{[^}]+\}$/, "{user_id}")}`,
      set_role_body: { role: "{role}" },
    },
    roles,
    ...(answers.canAccessOthers ? { canAccessOthers: answers.canAccessOthers } : {}),
    ...(tenantCreate && tenantField ? { tenants: { create: `POST ${tenantCreate.path}`, field: tenantField } } : {}),
    ...(flags.size ? { deniedWhen: [...flags].map((f) => ({ status: 200, body_contains: `"${f}":false` })) } : {}),
    ...(Object.keys(only).length ? { only } : {}),
    ...(reset ? { reset } : {}),
  };
}
