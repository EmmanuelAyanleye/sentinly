import { SAMPLE_DAY } from "../src/actions/sample-date.js";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runInit } from "../src/commands/init.js";
import { parseConfig } from "../src/config/load.js";
import { helperConfigText } from "../src/helpers/config-text.js";
import { bodyFor, buildFastApiSetup, fastapiSetup, findFastApiApp, type Probe } from "../src/helpers/fastapi.js";
import { remoteDatabaseSetting } from "../src/helpers/python.js";
import type { LockEntry } from "../src/lock/entries.js";
import { hint } from "../src/report/hints.js";
import { tempDir } from "./helpers.js";

const str = (extra: Record<string, unknown> = {}) => ({ type: "string", ...extra });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: unknown) => ({ content: { "application/json": { schema } } });
const op = (request?: unknown, response?: unknown) => ({ ...(request ? { requestBody: json(request) } : {}), responses: { "200": response ? json(response) : {} } });

/** What the probe prints for a small app: shops with items, sign-in, signup and a role route. */
function probe(): Probe {
  const deps = ["current_user"];
  return ({
    openapi_url: "/openapi.json",
    routes: [
      { path: "/healthz", methods: ["GET"], deps: [] },
      { path: "/auth/login", methods: ["POST"], deps: [] },
      { path: "/auth/register", methods: ["POST"], deps: [] },
      { path: "/teams", methods: ["POST"], deps: ["require_owner", ...deps] },
      { path: "/admin/users/{uid}", methods: ["PUT"], deps: ["require_owner", ...deps] },
      { path: "/items", methods: ["POST", "GET"], deps },
      { path: "/items/{item_id}", methods: ["GET", "DELETE"], deps },
      { path: "/items/{item_id}/archive", methods: ["POST"], deps },
      { path: "/tags", methods: ["POST"], deps },
      { path: "/tags/{tag_id}", methods: ["GET"], deps },
    ],
    openapi: {
      paths: {
        "/auth/login": { post: op(ref("Login"), ref("Token")) },
        "/auth/register": { post: op(ref("Register")) },
        "/admin/users/{uid}": { put: op(ref("RoleIn")) },
        "/items": { post: op(ref("ItemIn"), ref("Result")) },
        "/tags": { post: op({ type: "object", properties: { code: str({ maxLength: 4 }) }, required: ["code"] }) },
      },
      components: {
        schemas: {
          Login: { type: "object", properties: { username: str(), password: str() }, required: ["username", "password"] },
          Token: { type: "object", properties: { jwt_token: str() } },
          Register: { type: "object", properties: { username: str(), password: str({ minLength: 8 }), team_id: { anyOf: [{ type: "integer" }, { type: "null" }] }, age: { type: "integer", minimum: 18 } }, required: ["username", "password", "age"] },
          RoleIn: { type: "object", properties: { role: { type: "string", enum: ["member", "owner"] } } },
          ItemIn: { type: "object", properties: { due: str({ format: "date" }), qty: { type: "integer", minimum: 1, maximum: 9 }, title: { anyOf: [str({ maxLength: 200 }), { type: "null" }] } }, required: ["due", "qty"] },
          Result: { type: "object", properties: { ok: { type: "boolean" } } },
        },
      },
    },
  } as unknown) as Probe;
}

describe("the FastAPI helper", () => {
  it("builds a whole config from the app's routes and OpenAPI description", () => {
    const setup = buildFastApiSetup(probe(), { url: "http://127.0.0.1:9000", canAccessOthers: ["owner"] }, { python: ".venv/bin/python", appModule: "app.main", dir: tempDir() });
    expect(setup).toMatchObject({
      ready: "/healthz",
      ignore: ["GET /healthz"],
      openapi: "/openapi.json",
      auth: { type: "token", login: "POST /auth/login", body: { username: "{email}", password: "{password}" }, token_field: "jwt_token" },
      accounts: {
        method: "signup",
        signup: "POST /auth/register",
        signup_body: { username: "{email}", password: "{password}", age: 18, team_id: "{org_id}" },
        signup_role: "member",
        set_role: "PUT /admin/users/{user_id}",
      },
      roles: ["member", "owner"],
      tenants: { create: "POST /teams", field: "team_id" },
      deniedWhen: [{ status: 200, body_contains: '"ok":false' }],
      only: { "POST /teams": ["owner"], "PUT /admin/users/{uid}": ["owner"] },
    });
    // Items: every required field, the marker in the free text field, and archive uses the record up.
    expect(setup.resources).toEqual([
      {
        name: "items",
        create: "POST /items",
        body: { due: SAMPLE_DAY, qty: 2, title: "{marker}" },
        routes: ["GET /items/{item_id}", "DELETE /items/{item_id}", "POST /items/{item_id}/archive"],
        destructive: ["POST /items/{item_id}/archive"],
      },
    ]);
    // Tags have no field long enough for a marker: left out, with a note.
    expect(setup.notes.join(" ")).toContain("POST /tags: no text field");

    const text = helperConfigText(setup);
    const cfg = parseConfig(text, { SENTINLY_ADMIN_EMAIL: "a@t", SENTINLY_ADMIN_PASSWORD: "p" });
    expect(cfg.framework).toBe("fastapi");
    expect(cfg.resources.items?.body).toEqual({ due: SAMPLE_DAY, qty: 2, title: "{marker}" });
    expect(cfg.can_access_others).toEqual(["owner"]);
    expect(cfg.only).toEqual({ "POST /teams": ["owner"], "PUT /admin/users/{uid}": ["owner"] });
  });

  it("leaves can_access_others out when it wasn't answered", () => {
    const text = helperConfigText(buildFastApiSetup(probe(), {}, { python: "python3", appModule: "main", dir: tempDir() }));
    expect(text).not.toMatch(/^can_access_others:/m);
    expect(parseConfig(text, { SENTINLY_ADMIN_EMAIL: "a@t", SENTINLY_ADMIN_PASSWORD: "p" }).can_access_others).toBeUndefined();
  });

  it("puts the marker only where it fits", () => {
    const spec = { components: { schemas: {} } };
    expect(bodyFor(spec, { type: "object", properties: { note: str({ maxLength: 10 }), body: str() }, required: [] })).toEqual({ body: "{marker}" });
    expect(bodyFor(spec, { type: "object", properties: { kind: str({ enum: ["a", "b"] }) }, required: ["kind"] })).toBeUndefined();
  });

  it("finds the app object in the project's files", () => {
    const dir = tempDir({ "requirements.txt": "fastapi\n", "src/server.py": "from fastapi import FastAPI\n\napi: FastAPI = FastAPI(title='x')\n" });
    expect(findFastApiApp(dir)).toMatchObject({ module: "src.server", variable: "api" });
  });

  it("never loads the app's code when a database setting points to another machine", () => {
    const app = "open('imported.txt', 'w').close()\nfrom fastapi import FastAPI\napp = FastAPI()\n";
    for (const env of ["DATABASE_URL=postgresql://u:p@203.0.113.10:5432/prod", "export DB_HOST='db.example.com'", 'APP_DATABASE_URL="mysql://u@[2001:db8::1]:3306/x"']) {
      const dir = tempDir({ "requirements.txt": "fastapi\n", "main.py": app, ".env": `${env}\n` });
      const outcome = runInit(dir, { roles: ["customer", "admin"] });
      expect(outcome.helperSkipped).toMatch(/not this machine/);
      expect(existsSync(join(dir, "imported.txt"))).toBe(false);
    }
    expect(remoteDatabaseSetting(tempDir(), { DATABASE_URL: "postgresql://u:p@localhost:5432/test", PGHOST: "127.0.0.1", MONGO_URL: "mongodb://[::1]:27017" })).toBeUndefined();
    expect(remoteDatabaseSetting(tempDir(), { SQLALCHEMY_DATABASE_URI: "sqlite:///./test.db", POSTGRES_HOST: "/var/run/postgresql" })).toBeUndefined();
    expect(remoteDatabaseSetting(tempDir(), { DATABASE_URL: "postgresql://u:p@localhost:5432,10.0.0.9:5432/x" })).toMatch(/10\.0\.0\.9/);
    expect(remoteDatabaseSetting(tempDir(), { PGHOST: "203.0.113.10" })).toMatch(/PGHOST in the environment points to 203\.0\.113\.10/);
    // libpq takes the host from the query when the URL has none, and hostaddr ahead of the host.
    expect(remoteDatabaseSetting(tempDir(), { DATABASE_URL: "postgresql://u:p@/prod?host=203.0.113.10" })).toMatch(/203\.0\.113\.10/);
    expect(remoteDatabaseSetting(tempDir(), { DATABASE_URL: "postgresql://u:p@localhost/prod?sslmode=disable&hostaddr=10.0.0.9" })).toMatch(/10\.0\.0\.9/);
    expect(remoteDatabaseSetting(tempDir(), { DATABASE_URL: "postgresql:///prod?host=%2Fvar%2Frun%2Fpostgresql,db.example.com" })).toMatch(/db\.example\.com/);
    expect(remoteDatabaseSetting(tempDir(), { DATABASE_URL: "postgresql://u:p@/prod?host=%2Fvar%2Frun%2Fpostgresql" })).toBeUndefined();
  });

  it("says it loads the app's code before it does", () => {
    const lines: string[] = [];
    runInit(tempDir({ "requirements.txt": "fastapi\n", "main.py": "app = FastAPI(\n" }), { roles: ["customer", "admin"] }, { log: (l) => lines.push(l) });
    expect(lines.join(" ")).toContain("loads the app's code with the project's own Python");
  });

  it("falls back to the general setup when the app can't be read, and says why", () => {
    const dir = tempDir({ "requirements.txt": "fastapi\n", "main.py": "app = FastAPI(\n" });
    const outcome = runInit(dir, { roles: ["customer", "admin"] });
    expect(outcome.helper).toBeUndefined();
    expect(outcome.helperSkipped).toBeTruthy();
    expect(readFileSync(join(dir, "sentinly.yml"), "utf8")).toContain("# Written by sentinly init.");
  });

  const demo = join(import.meta.dirname, "..", "demos", "fastapi");
  const python = existsSync(join(demo, ".venv", "bin", "python")) ? join(demo, ".venv", "bin", "python") : "python3";
  const hasFastApi = spawnSync(python, ["-c", "import fastapi"], { cwd: demo }).status === 0;
  it.skipIf(!hasFastApi)("reads the FastAPI demo from inside", () => {
    const setup = fastapiSetup(demo, { canAccessOthers: ["staff", "admin"] });
    expect(setup.roles).toEqual(["customer", "staff", "admin"]);
    expect(setup.resources.map((r) => r.name)).toEqual(["bookings"]);
    expect(setup.resources[0]!.body).toEqual({ date: "2027-01-10", seats: 2, note: "{marker}" });
    expect(setup.tenants).toEqual({ create: "POST /api/orgs", field: "org_id" });
    expect(setup.only).toMatchObject({ "GET /api/admin/stats": ["admin"], "POST /api/orgs": ["admin"] });
    expect(setup.reset).toMatch(/-m app\.reset$/);
  });
});

describe("fix hints in the framework's own terms", () => {
  const entry = { action: "GET /api/bookings/{id}", role: "customer", target: "other", pass: "main", why: "a customer read another account's record" } as LockEntry;
  it("uses FastAPI's and Django's words when the framework is known, and the general hint otherwise", () => {
    expect(hint(entry, "fastapi")).toContain("HTTPException(404)");
    expect(hint(entry, "django")).toContain("get_object_or_404");
    expect(hint(entry)).toContain("compare its owner with the signed-in user");
  });
});

/** What the probe prints for an app shaped like the FastAPI team's full-stack template. */
function templateProbe(): Probe {
  const signedIn = ["get_db", "get_current_user"];
  const superuser = [...signedIn, "get_current_active_superuser"];
  const form = (schema: unknown) => ({ requestBody: { content: { "application/x-www-form-urlencoded": { schema } } }, responses: { "200": json(ref("Token")) } });
  return ({
    openapi_url: "/api/v1/openapi.json",
    routes: [
      { path: "/api/v1/login/access-token", methods: ["POST"], deps: ["get_db"] },
      { path: "/api/v1/login/test-token", methods: ["POST"], deps: signedIn },
      { path: "/api/v1/password-recovery/{email}", methods: ["POST"], deps: ["get_db"] },
      { path: "/api/v1/reset-password/", methods: ["POST"], deps: ["get_db"] },
      { path: "/api/v1/password-recovery-html-content/{email}", methods: ["POST"], deps: superuser },
      { path: "/api/v1/users/", methods: ["GET", "POST"], deps: superuser },
      { path: "/api/v1/users/me", methods: ["GET", "PATCH", "DELETE"], deps: signedIn },
      { path: "/api/v1/users/signup", methods: ["POST"], deps: ["get_db"] },
      { path: "/api/v1/users/{user_id}", methods: ["PATCH", "DELETE"], deps: superuser },
      { path: "/api/v1/items/", methods: ["GET", "POST"], deps: signedIn },
      { path: "/api/v1/items/{id}", methods: ["GET", "PUT", "DELETE"], deps: signedIn },
    ],
    openapi: {
      paths: {
        "/api/v1/login/access-token": { post: form(ref("Body_login")) },
        "/api/v1/users/signup": { post: op(ref("UserRegister")) },
        "/api/v1/users/": { post: op(ref("UserCreate")) },
        "/api/v1/users/{user_id}": { patch: op(ref("UserUpdate")) },
        "/api/v1/items/": { post: op(ref("ItemCreate")) },
      },
      components: {
        schemas: {
          Body_login: { type: "object", properties: { grant_type: str(), username: str(), password: str() }, required: ["username", "password"] },
          Token: { type: "object", properties: { access_token: str(), token_type: str() } },
          UserRegister: { type: "object", properties: { email: str({ format: "email" }), password: str({ minLength: 8 }), full_name: str() }, required: ["email", "password"] },
          UserCreate: { type: "object", properties: { email: str({ format: "email" }), password: str({ minLength: 8 }), full_name: { anyOf: [str({ maxLength: 255 }), { type: "null" }] } }, required: ["email", "password"] },
          UserUpdate: { type: "object", properties: { email: str({ format: "email" }), is_superuser: { type: "boolean" }, full_name: str() } },
          ItemCreate: { type: "object", properties: { title: str({ maxLength: 255 }), description: str() }, required: ["title"] },
        },
      },
    },
  } as unknown) as Probe;
}

describe("the FastAPI helper on an app like the full-stack template", () => {
  const setup = buildFastApiSetup(templateProbe(), {}, { python: "../.venv/bin/python", appModule: "app.main", dir: tempDir() });

  it("signs in with the OAuth2 form, not a JSON body, and skips the test-token route", () => {
    expect(setup.auth).toEqual({ type: "token", login: "POST /api/v1/login/access-token", body: { username: "{email}", password: "{password}" }, encoding: "form" });
  });

  it("reads an is_superuser flag as two roles, and gives the second one with that flag", () => {
    expect(setup.roles).toEqual(["user", "superuser"]);
    expect(setup.accounts).toMatchObject({ signup: "POST /api/v1/users/signup", signup_role: "user", set_role: "PATCH /api/v1/users/{user_id}", set_role_body: { is_superuser: true } });
  });

  it("matches POST /items/ to /items/{id}, and gives each record a unique email", () => {
    const items = setup.resources.find((r) => r.name === "items");
    expect(items).toMatchObject({ create: "POST /api/v1/items/", body: { title: "{marker}" } });
    expect(items!.routes).toEqual(["GET /api/v1/items/{id}", "PUT /api/v1/items/{id}", "DELETE /api/v1/items/{id}"]);
    expect(setup.resources.find((r) => r.name === "users")?.body).toMatchObject({ email: "sentinly-{unique}@example.com", full_name: "{marker}" });
  });

  it("names only the superuser actions in only, not every signed-in one", () => {
    expect(setup.only).toEqual({
      "POST /api/v1/password-recovery-html-content/{email}": ["superuser"],
      "GET /api/v1/users/": ["superuser"],
      "POST /api/v1/users/": ["superuser"],
      "PATCH /api/v1/users/{user_id}": ["superuser"],
      "DELETE /api/v1/users/{user_id}": ["superuser"],
    });
  });

  it("marks password recovery public only where the route asks for no sign-in", () => {
    expect(setup.public).toEqual(["POST /api/v1/password-recovery/{email}", "POST /api/v1/reset-password/"]);
  });

  it("writes a config that parses, with the form encoding, public list and a superuser guess", () => {
    const text = helperConfigText(setup);
    expect(text).toContain("  encoding: form");
    expect(text).toContain("public:");
    expect(text).toContain("# can_access_others: [superuser]");
    const config = parseConfig(text, { SENTINLY_ADMIN_EMAIL: "admin@example.com", SENTINLY_ADMIN_PASSWORD: "x" });
    expect(config.auth).toMatchObject({ encoding: "form" });
    expect(config.public).toHaveLength(2);
  });
});

describe("the project's own Python and settings, up to the repository's root", () => {
  it("finds the .venv and .env one folder up, where a uv workspace keeps them", async () => {
    const { findPython, projectFolders } = await import("../src/helpers/python.js");
    const dir = tempDir({ ".git/HEAD": "ref: refs/heads/main\n", ".venv/bin/python": "", ".env": "DATABASE_URL=postgresql://u:p@203.0.113.10:5432/app\n", "backend/app/main.py": "" });
    const backend = join(dir, "backend");
    expect(projectFolders(backend)).toEqual([backend, dir]);
    expect(findPython(backend).relative).toBe("../.venv/bin/python");
    expect(remoteDatabaseSetting(backend, {})).toMatch(/DATABASE_URL in \.\.\/\.env points to 203\.0\.113\.10/);
  });

  it("doesn't look above a folder that isn't in a repository", async () => {
    const { projectFolders } = await import("../src/helpers/python.js");
    const dir = tempDir({ "backend/app/main.py": "" });
    expect(projectFolders(join(dir, "backend"))).toEqual([join(dir, "backend")]);
  });
});
