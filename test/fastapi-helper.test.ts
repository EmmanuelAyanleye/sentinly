import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runInit } from "../src/commands/init.js";
import { parseConfig } from "../src/config/load.js";
import { helperConfigText } from "../src/helpers/config-text.js";
import { bodyFor, buildFastApiSetup, fastapiSetup, findFastApiApp, type Probe } from "../src/helpers/fastapi.js";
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
        body: { due: "2027-01-10", qty: 2, title: "{marker}" },
        routes: ["GET /items/{item_id}", "DELETE /items/{item_id}", "POST /items/{item_id}/archive"],
        destructive: ["POST /items/{item_id}/archive"],
      },
    ]);
    // Tags have no field long enough for a marker: left out, with a note.
    expect(setup.notes.join(" ")).toContain("POST /tags: no text field");

    const text = helperConfigText(setup);
    const cfg = parseConfig(text, { SENTINLY_ADMIN_EMAIL: "a@t", SENTINLY_ADMIN_PASSWORD: "p" });
    expect(cfg.framework).toBe("fastapi");
    expect(cfg.resources.items?.body).toEqual({ due: "2027-01-10", qty: 2, title: "{marker}" });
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
