// The Django helper: reads the URL patterns and views from inside the project with
// its own Python, writes a whole sentinly.yml, and makes the test accounts (users
// in groups named after the roles) straight in the test database.
import { SAMPLE_DAY, SAMPLE_TIME } from "../actions/sample-date.js";
import { runEmailSuffix, TEST_EMAIL_DOMAIN } from "../auth/test-email.js";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { HelperResource, HelperSetup } from "./config-text.js";
import { findPython, HelperError, isLocalHost, read, remoteDatabaseSetting, runPython } from "./python.js";

interface ModelField {
  name: string;
  type: string;
  max_length: number | null;
  blank: boolean;
  has_default: boolean;
  choices: unknown[];
  min: number | null;
  max: number | null;
}
interface ProbeView {
  path: string;
  methods: string[];
  view: string;
  model: string | null;
  fields: ModelField[];
  /** Words from the view's source that tell how it signs in, like "access_token". */
  token_field: string | null;
  login_fields: string[];
}
export interface DjangoProbe {
  views: ProbeView[];
  database: { engine: string; host: string; name: string; service?: string; alias?: string };
  roles: string[];
  reset_commands: string[];
}

/**
 * Loads the settings, then works out the database the users are written to and the host its
 * driver will really use, and stops before any query when that isn't this machine.
 */
const SETUP = `
import os, sys, json, re, inspect
sys.path.insert(0, ".")
os.environ.setdefault("DJANGO_SETTINGS_MODULE", sys.argv[1])
import django
django.setup()
from django.conf import settings
from django.contrib.auth import get_user_model
from django.db import router
alias = router.db_for_write(get_user_model()) or "default"
db = settings.DATABASES.get(alias, {})
engine = str(db.get("ENGINE", ""))
opts = db.get("OPTIONS") or {}
host = str(db.get("HOST") or opts.get("host") or "")
service = ""
if "postgres" in engine or "postgis" in engine:
    # libpq connects to hostaddr when it's set, whatever host says; an empty HOST falls back
    # to PGHOST; and a service file can name any host. Every one of them is checked.
    service = str(opts.get("service") or os.environ.get("PGSERVICE") or "")
    hostaddr = str(opts.get("hostaddr") or os.environ.get("PGHOSTADDR") or "")
    host = ",".join(h for h in [hostaddr, host or os.environ.get("PGHOST", "")] if h)
elif "mysql" in engine:
    if opts.get("read_default_file"):
        service = "the option file " + str(opts.get("read_default_file"))
    host = host or os.environ.get("MYSQL_HOST", "")
hosts = [h.strip().strip("[]") for h in host.split(",") if h.strip()]
local = "sqlite" in engine or (not service and all(h.lower() in ("localhost", "127.0.0.1", "::1") or h.startswith("/") for h in hosts))
database = {"engine": engine, "host": host, "service": service, "alias": alias, "name": str(db.get("NAME", ""))}
if not local:
    where = service or ", ".join(h for h in hosts if not (h.lower() in ("localhost", "127.0.0.1", "::1") or h.startswith("/")))
    print(json.dumps({"error": "The Django database is at " + where + ", not on this machine. The helper only reads and writes a local test database.", "database": database}))
    sys.exit(0)
`;

/** Lists every URL pattern with the methods its view handles and the model it works on. */
const PROBE = `${SETUP}
from django.urls import get_resolver, URLPattern, URLResolver
from django.contrib.auth.models import Group

def route_of(p):
    route = getattr(p, "_route", None)
    if route is None:
        route = p.regex.pattern.lstrip("^").rstrip("$").replace("\\\\Z", "").replace("\\\\/", "/")
        route = re.sub(r"\\(\\?P<(\\w+)>[^)]*\\)", r"<\\1>", route)
    return str(route)

def walk(patterns, prefix):
    for p in patterns:
        if isinstance(p, URLResolver):
            yield from walk(p.url_patterns, prefix + route_of(p.pattern))
        elif isinstance(p, URLPattern):
            yield prefix + route_of(p.pattern), p.callback

def methods_of(cb):
    cls = getattr(cb, "view_class", None) or getattr(cb, "cls", None)
    actions = getattr(cb, "actions", None)
    if actions:
        return sorted(m.upper() for m in actions)
    if cls is not None:
        return [m.upper() for m in cls.http_method_names if m not in ("options", "head") and hasattr(cls, m)]
    for cell in (cb.__closure__ or []):
        v = cell.cell_contents
        if isinstance(v, (list, tuple)) and v and all(isinstance(x, str) and x.isupper() for x in v):
            return [m for m in v if m not in ("OPTIONS", "HEAD")]
    return ["GET"]

def fields_of(cls):
    model = getattr(cls, "model", None)
    if model is None:
        return None, []
    wanted = getattr(cls, "fields", None)
    out = []
    for f in model._meta.concrete_fields:
        if f.primary_key or f.is_relation or (wanted and f.name not in wanted):
            continue
        lo = hi = None
        for v in getattr(f, "validators", []):
            if type(v).__name__ == "MinValueValidator": lo = v.limit_value
            if type(v).__name__ == "MaxValueValidator": hi = v.limit_value
        out.append({"name": f.name, "type": f.get_internal_type(), "max_length": f.max_length, "blank": f.blank,
                    "has_default": f.has_default(), "choices": [c[0] for c in (f.choices or [])], "min": lo, "max": hi})
    return model.__name__, out

views = []
for path, cb in walk(get_resolver().url_patterns, "/"):
    cls = getattr(cb, "view_class", None) or getattr(cb, "cls", None)
    model, fields = fields_of(cls) if cls is not None else (None, [])
    try:
        source = inspect.getsource(cls or cb)
    except (OSError, TypeError):
        source = ""
    token = re.search(r"[\\"'](\\w*token\\w*)[\\"']\\s*:", source)
    login_fields = re.findall(r"data(?:\\.get\\(|\\[)\\s*[\\"'](\\w+)[\\"']", source)
    views.append({"path": path, "methods": methods_of(cb), "view": getattr(cls or cb, "__name__", ""), "model": model, "fields": fields,
                  "token_field": token.group(1) if token else None, "login_fields": login_fields})

roles = list(Group.objects.order_by("pk").values_list("name", flat=True)) if "django.contrib.auth" in settings.INSTALLED_APPS else []
commands = []
from django.core.management import get_commands
for name, app in get_commands().items():
    if not app.startswith("django") and re.match(r"^reset", name):
        commands.append(name)
print(json.dumps({"views": views, "database": database, "roles": roles, "reset_commands": sorted(commands)}, default=str))
`;

/** Makes (or removes) the test users, each in the group named after its role. Reads its list from stdin. */
const ACCOUNTS = `${SETUP}
from django.contrib.auth import get_user_model
from django.contrib.auth.models import Group
User = get_user_model()
job = json.loads(sys.stdin.read())
if job["action"] == "remove":
    users = User.objects.filter(**{User.USERNAME_FIELD + "__endswith": job["suffix"]})
    print(json.dumps({"removed": users.delete()[1].get(User._meta.label, 0)}))
    sys.exit(0)
ids = []
for a in job["accounts"]:
    fields = {User.USERNAME_FIELD: a["email"]}
    if "email" in [f.name for f in User._meta.fields] and User.USERNAME_FIELD != "email":
        fields["email"] = a["email"]
    user = User.objects.create_user(password=a["password"], **fields)
    user.groups.add(Group.objects.get_or_create(name=a["role"])[0])
    ids.append(user.pk)
print(json.dumps({"ids": ids}))
`;

/** The settings module manage.py names, like demo_site.settings. */
export function settingsModule(dir: string): string | undefined {
  const manage = join(dir, "manage.py");
  if (!existsSync(manage)) return undefined;
  return /DJANGO_SETTINGS_MODULE["']\s*,\s*["']([\w.]+)["']/.exec(read(manage))?.[1];
}

function settingsOrFail(dir: string): string {
  const settings = settingsModule(dir);
  if (!settings) throw new HelperError("No manage.py naming DJANGO_SETTINGS_MODULE was found.");
  return settings;
}

export function probeDjango(dir: string): { probe: DjangoProbe; python: string } {
  // Loading the settings runs the project's code: never with a database setting toward another machine.
  const remote = remoteDatabaseSetting(dir);
  if (remote) throw new HelperError(remote);
  const python = findPython(dir);
  const probe = runPython<DjangoProbe & { error?: string }>(dir, python.command, PROBE, [settingsOrFail(dir)]);
  if (probe.error) throw new HelperError(probe.error);
  return { probe, python: python.relative };
}

/** Refuse a database that isn't on this machine: the helper writes users straight into it. */
export function checkLocalDatabase(db: DjangoProbe["database"]): void {
  if (/sqlite/.test(db.engine)) return;
  const hosts = db.host.split(",").map((h) => h.trim().replace(/^\[|\]$/g, "")).filter(Boolean);
  const remote = db.service || hosts.find((h) => !isLocalHost(h));
  if (remote) throw new HelperError(`The Django database is at ${remote}, not on this machine. The helper only reads and writes a local test database.`);
}

/** Role names: groups in the database, else a ROLES list in the project's code. */
function rolesFrom(dir: string, probe: DjangoProbe): string[] {
  if (probe.roles.length >= 2) return probe.roles;
  const files: string[] = [];
  const walk = (d: string, depth: number) => {
    for (const name of readdirSync(d, { withFileTypes: true })) {
      if (name.name.startsWith(".") || ["node_modules", "__pycache__", "migrations", "venv", "env"].includes(name.name)) continue;
      const p = join(d, name.name);
      if (name.isDirectory() && depth > 0) walk(p, depth - 1);
      else if (name.name.endsWith(".py")) files.push(p);
    }
  };
  walk(dir, 3);
  for (const f of files) {
    const m = /^ROLES\s*=\s*[[(]([^\])]+)[\])]/m.exec(read(f));
    const names = m ? [...m[1]!.matchAll(/["']([A-Za-z][\w-]*)["']/g)].map((x) => x[1]!) : [];
    if (names.length >= 2) return names;
  }
  return [];
}

const MARKER_FIELD = /^(note|notes|text|title|name|description|comment|body|content|message|summary|label)$/i;

function sample(f: ModelField): unknown {
  if (f.choices.length) return f.choices[0];
  switch (f.type) {
    case "DateField":
      return SAMPLE_DAY;
    case "DateTimeField":
      return SAMPLE_TIME;
    case "BooleanField":
      return false;
    case "EmailField":
      return `sentinly@${TEST_EMAIL_DOMAIN}`;
    case "UUIDField":
      return "00000000-0000-4000-8000-000000000000";
    case "DecimalField":
    case "FloatField":
    case "IntegerField":
    case "BigIntegerField":
    case "SmallIntegerField":
    case "PositiveIntegerField":
    case "PositiveSmallIntegerField":
    case "PositiveBigIntegerField":
      return Math.max(f.min ?? 1, Math.min(f.max ?? 2, 2));
    default:
      return "x".repeat(Math.max(1, Math.min(f.max_length ?? 1, 1)));
  }
}

/** A create body from the view's model fields: the required ones, and "{marker}" in a text field. */
export function bodyFromFields(fields: ModelField[]): Record<string, unknown> | undefined {
  const text = (f: ModelField) => ["CharField", "TextField"].includes(f.type) && !f.choices.length && (f.max_length ?? 1000) >= 40;
  const marker = fields.find((f) => MARKER_FIELD.test(f.name) && text(f)) ?? fields.find(text);
  if (!marker) return undefined;
  const body: Record<string, unknown> = {};
  for (const f of fields) if (!f.blank && !f.has_default && f !== marker) body[f.name] = sample(f);
  body[marker.name] = "{marker}";
  return body;
}

const singularOf = (w: string) => (/ies$/.test(w) ? `${w.slice(0, -3)}y` : /[^s]s$/.test(w) ? w.slice(0, -1) : w);

/**
 * "/api/users/<int:pk>" → "/api/users/{user_id}". Django's usual pk and id say nothing about
 * what the id is of, so they're named after the segment before them: that's how Sentinly
 * knows which ids to fill in. Only the placeholder's name changes, never the address.
 */
export function djangoPath(route: string): string {
  const path = `/${route.replace(/^\/+/, "")}`.replace(/<(?:\w+:)?(\w+)>/g, "{$1}").replace(/\/{2,}/g, "/");
  return path.replace(/([A-Za-z][\w-]*)\/\{(pk|id)\}/g, (_, seg: string) => `${seg}/{${singularOf(seg).replace(/-/g, "_")}_id}`);
}

const LOGIN = /\/(log-?in|sign-?in|token|auth\/token|session)s?\/?$/i;
const HEALTH = /^\/(?:api\/)?(health|healthz|ping|status|ready)\/?$/i;
const USED_UP = /\/(cancel|archive|close|void|deactivate|revoke|complete|finish|expire)\/?$/i;

export interface DjangoAnswers {
  url?: string;
  roles?: string[];
  canAccessOthers?: string[];
}

export function djangoSetup(dir: string, answers: DjangoAnswers = {}): HelperSetup {
  const { probe, python } = probeDjango(dir);
  return buildDjangoSetup(probe, answers, { python, dir });
}

export function buildDjangoSetup(probe: DjangoProbe, answers: DjangoAnswers, where: { python: string; dir: string }): HelperSetup {
  checkLocalDatabase(probe.database);
  const views = probe.views.map((v) => ({ ...v, path: djangoPath(v.path) }));
  const routes = views.flatMap((v) => v.methods.map((m) => ({ method: m, path: v.path, view: v })));
  const notes = [`Read ${routes.length} routes from the URL patterns, from inside the project.`];

  const ready = routes.find((r) => r.method === "GET" && HEALTH.test(r.path))?.path;
  const login = routes.find((r) => r.method === "POST" && LOGIN.test(r.path));
  if (!login) throw new HelperError("No login view found (like POST /api/login).");
  const idField = login.view.login_fields.find((f) => /email|username|login/i.test(f)) ?? "username";
  const passField = login.view.login_fields.find((f) => /pass/i.test(f)) ?? "password";

  const roles = answers.roles?.length ? answers.roles : rolesFrom(where.dir, probe);
  if (!roles.length) throw new HelperError("No roles found: no groups in the database and no ROLES list in the code. Pass them with --roles.");

  // Records: a collection view with a model that takes POST, next to views on one record of it.
  const resources: HelperResource[] = [];
  for (const create of routes.filter((r) => r.method === "POST" && r.view.model && !r.path.endsWith("}"))) {
    const base = create.path.replace(/\/$/, "");
    const own = routes.filter((r) => r.path.startsWith(`${base}/{`));
    if (!own.length) continue;
    const name = base.split("/").filter(Boolean).at(-1)!.replace(/[^A-Za-z0-9_-]/g, "_");
    const body = bodyFromFields(create.view.fields);
    if (!body) {
      notes.push(`${create.method} ${create.path}: no text field to put a marker in, so ${name} isn't a record type here.`);
      continue;
    }
    const destructive = own.filter((r) => r.method === "POST" && USED_UP.test(r.path)).map((r) => `${r.method} ${r.path}`);
    resources.push({ name, create: `POST ${create.path}`, body, routes: own.map((r) => `${r.method} ${r.path}`), ...(destructive.length ? { destructive } : {}) });
  }

  // Every other route, so actions are found without an API description.
  const covered = new Set(resources.flatMap((r) => [r.create, ...r.routes]));
  const extra = routes.map((r) => `${r.method} ${r.path}`).filter((a) => !covered.has(a) && a !== `GET ${ready}`);

  const reset = probe.reset_commands[0] ? `${where.python} manage.py ${probe.reset_commands[0]}` : undefined;
  if (reset) notes.push(`reset runs manage.py ${probe.reset_commands[0]}, which wipes the test database before and after each run.`);
  else notes.push(`No reset command found. Something like "${where.python} manage.py flush --no-input" wipes the test database; add it as reset if that's safe here.`);
  notes.push("Test accounts are made by the helper: users in groups named after the roles, straight in the test database.");

  return {
    framework: "django",
    notes,
    url: answers.url ?? "http://localhost:8000",
    ...(ready ? { ready, ignore: [`GET ${ready}`] } : {}),
    extra,
    resources,
    auth: {
      type: login.view.token_field ? "token" : "cookie",
      login: `POST ${login.path}`,
      body: { [idField]: "{email}", [passField]: "{password}" },
      ...(login.view.token_field && login.view.token_field !== "access_token" ? { token_field: login.view.token_field } : {}),
    },
    accounts: { method: "helper" },
    roles,
    ...(answers.canAccessOthers ? { canAccessOthers: answers.canAccessOthers } : {}),
    ...(reset ? { reset } : {}),
  };
}

// ---------- test accounts, at run time ----------

export interface HelperAccount {
  email: string;
  password: string;
  role: string;
}

/** Make each account as a user in its role's group, straight in the local test database. Returns their ids. */
export function makeDjangoAccounts(dir: string, accounts: HelperAccount[]): Array<string | number> {
  const remote = remoteDatabaseSetting(dir);
  if (remote) throw new HelperError(remote);
  const python = findPython(dir);
  const out = runPython<{ ids?: Array<string | number>; error?: string }>(dir, python.command, ACCOUNTS, [settingsOrFail(dir)], process.env, JSON.stringify({ action: "make", accounts }));
  if (out.error) throw new HelperError(`The Django helper didn't make test users: ${out.error}`);
  return out.ids ?? [];
}

/** Remove a run's test users. Returns how many went. */
export function removeDjangoAccounts(dir: string, runId: string): number {
  const remote = remoteDatabaseSetting(dir);
  if (remote) throw new HelperError(remote);
  const python = findPython(dir);
  const out = runPython<{ removed?: number; error?: string }>(dir, python.command, ACCOUNTS, [settingsOrFail(dir)], process.env, JSON.stringify({ action: "remove", suffix: runEmailSuffix(runId) }));
  if (out.error) throw new HelperError(`The Django helper didn't remove test users: ${out.error}`);
  return out.removed ?? 0;
}
