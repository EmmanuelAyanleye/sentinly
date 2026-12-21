import { describe, expect, it } from "vitest";
import { ConfigError, interpolateEnv, loadConfig, parseConfig } from "../src/config/load.js";
import { minimalConfig, tempDir } from "./helpers.js";

function problems(text: string, env: NodeJS.ProcessEnv = {}): string[] {
  try {
    parseConfig(text, env);
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  return [];
}

const FULL = `version: 1
app:
  url: http://localhost:8000
  ready: /health
framework: auto
actions:
  openapi: /openapi.json
  har: ./recording.har
  extra:
    - POST /api/bookings/{id}/cancel
  ignore:
    - POST /api/logout
resources:
  bookings:
    create: POST /api/bookings
    body: { date: "2027-01-10", seats: 2, note: "{marker}" }
    id_field: id
    routes:
      - GET /api/bookings/{id}
      - PATCH /api/bookings/{id}
    update_body: { seats: 3 }
    destructive:
      - POST /api/bookings/{id}/cancel
auth:
  type: token
  login: POST /api/login
  body: { email: "{email}", password: "{password}" }
  token_field: access_token
accounts:
  method: signup
  signup: POST /api/signup
  signup_body: { email: "{email}", password: "{password}" }
  set_role: PATCH /api/admin/users/{user_id}
  set_role_body: { role: "{role}" }
  admin: { email: "\${ADMIN_EMAIL}", password: "\${ADMIN_PASSWORD}" }
roles: [customer, staff, admin]
can_access_others: [staff, admin]
reset: python manage.py flush --no-input
`;

// The scenario-check settings from the build spec, added to FULL.
const SCENARIO = FULL.replace("reset: python manage.py flush --no-input\n", "") + `tenants:
  count: 2
  create: POST /api/orgs
  field: org_id
can_access_other_tenants: []
public:
  - GET /api/posts/{id}
denied_when:
  - status: 200
    body_contains: '"success":false'
extra_fields: [plan, credits]
max_pages: 5
only:
  GET /api/admin/stats: [admin]
  GET /api/reports/summary: [pro_customer, admin]
api_keys:
  readonly_key:
    of: customer
    create: POST /api/keys
    body: { scope: read }
`;

const ENV = { ADMIN_EMAIL: "admin@demo.local", ADMIN_PASSWORD: "secret" };

function withRoles(text: string, roles: string): string {
  return text.replace("roles: [customer, staff, admin]", `roles: [${roles}]`);
}

describe("config", () => {
  it("accepts the full format from the build spec", () => {
    const cfg = parseConfig(FULL, { ADMIN_EMAIL: "admin@demo.local", ADMIN_PASSWORD: "secret" });
    expect(cfg.app.url).toBe("http://localhost:8000");
    expect(cfg.can_access_others).toEqual(["staff", "admin"]);
    expect(cfg.resources.bookings?.routes).toHaveLength(2);
    expect(cfg.accounts.method === "signup" && cfg.accounts.admin?.password).toBe("secret");
  });

  it("accepts the scenario-check settings", () => {
    const text = withRoles(SCENARIO, "customer, pro_customer, staff, admin, readonly_key")
      .replace("  set_role_body: { role: \"{role}\" }\n", "  set_role_body: { role: \"{role}\" }\n  role_bodies:\n    pro_customer: { role: customer, plan: pro }\n")
      .replace("resources:\n", "resources:\n  posts:\n    create: POST /api/posts\n  comments:\n    parent: posts\n    create: POST /api/posts/{post_id}/comments\n    routes: [\"GET /api/posts/{post_id}/comments/{id}\"]\n");
    const cfg = parseConfig(text, ENV);
    expect(cfg.tenants).toEqual({ count: 2, create: "POST /api/orgs", body: { name: "{marker}" }, id_field: "id", field: "org_id" });
    expect(cfg.denied_when).toEqual([{ status: 200, body_contains: '"success":false' }]);
    expect(cfg.only["GET /api/reports/summary"]).toEqual(["pro_customer", "admin"]);
    expect(cfg.api_keys.readonly_key).toMatchObject({ of: "customer", header: "X-API-Key", key_field: "key", scheme: "" });
    expect(cfg.accounts.method === "signup" && cfg.accounts.role_bodies.pro_customer).toEqual({ role: "customer", plan: "pro" });
    expect(cfg.resources.comments?.parent).toBe("posts");
  });

  it("checks roles named in the scenario settings", () => {
    const text = withRoles(SCENARIO, "customer, staff, admin").replace("can_access_other_tenants: []", "can_access_other_tenants: [platform]");
    expect(problems(text, ENV)).toEqual([
      expect.stringContaining('can_access_other_tenants.0: "platform" isn\'t one of the roles'),
      expect.stringContaining('only.GET /api/reports/summary.0: "pro_customer" isn\'t one of the roles'),
      expect.stringContaining('api_keys.readonly_key: "readonly_key" isn\'t one of the roles'),
    ]);
  });

  it("needs a way to make organisations and keys for signup accounts", () => {
    const text = withRoles(SCENARIO, "customer, pro_customer, staff, admin, readonly_key")
      .replace("  create: POST /api/orgs\n", "")
      .replace("    create: POST /api/keys\n", "");
    expect(problems(text, ENV)).toEqual([
      expect.stringContaining("api_keys.readonly_key.create: accounts made by signup need the action that makes a key"),
      expect.stringContaining("tenants.create: accounts made by signup need the action that creates an organisation"),
    ]);
  });

  it("rejects a denied_when rule with nothing to match", () => {
    const text = minimalConfig("http://localhost:1", "denied_when:\n  - {}");
    expect(problems(text).join("\n")).toContain("denied_when.0: give a status, body_contains, or both");
  });

  it("checks resource parents exist and don't go in a circle", () => {
    const resources = `resources:
  posts:
    parent: comments
    create: POST /api/posts
  comments:
    parent: posts
    create: POST /api/posts/{post_id}/comments
  likes:
    parent: photos
    create: POST /api/likes
`;
    const found = problems(minimalConfig("http://localhost:1", resources));
    expect(found).toEqual([
      expect.stringContaining("resources.posts.parent: parents go round in a circle"),
      expect.stringContaining("resources.comments.parent: parents go round in a circle"),
      expect.stringContaining('resources.likes.parent: "photos" isn\'t one of the resources'),
    ]);
  });

  it("needs 2 accounts in the first organisation and 1 in the second for listed accounts", () => {
    const tenantsBlock = "tenants:\n  field: org_id\n";
    expect(problems(minimalConfig("http://localhost:1", tenantsBlock))).toEqual([
      expect.stringContaining('role "customer" needs 2 accounts with tenant 1 and 1 with tenant 2, found 2 and 0'),
    ]);
    const ok = minimalConfig("http://localhost:1", tenantsBlock).replace(
      "      - { email: b@test.local, password: pw2 }\n",
      "      - { email: b@test.local, password: pw2 }\n      - { email: c@test.local, password: pw3, tenant: 2 }\n",
    );
    expect(problems(ok)).toEqual([]);
  });

  it("lets API key roles list tokens instead of logins", () => {
    const keys = "api_keys:\n  readonly_key:\n    of: customer\n";
    const text = minimalConfig("http://localhost:1", keys)
      .replace("roles: [customer]", "roles: [customer, readonly_key]")
      .replace("    customer:\n", "    readonly_key:\n      - { token: k1 }\n      - { email: x@test.local, password: pw }\n    customer:\n");
    expect(problems(text)).toEqual([
      expect.stringContaining('accounts.accounts.readonly_key.1: role "readonly_key" signs in with an API key, so every account needs a token'),
    ]);
  });

  it("fills in defaults", () => {
    const cfg = parseConfig(minimalConfig("http://localhost:1"));
    expect(cfg.framework).toBe("auto");
    expect(cfg.actions.extra).toEqual([]);
    expect(cfg.resources).toEqual({});
    expect(cfg.auth.type === "token" && cfg.auth.token_field).toBe("access_token");
    expect(cfg.max_pages).toBe(5);
    expect(cfg.public).toEqual([]);
    expect(cfg.only).toEqual({});
    expect(cfg.can_access_other_tenants).toEqual([]);
    expect(cfg.tenants).toBeUndefined();
  });

  it("names every missing environment variable", () => {
    expect(problems(FULL)).toEqual(["ADMIN_EMAIL is not set", "ADMIN_PASSWORD is not set"]);
  });

  it("explains a bad action with its path", () => {
    const text = minimalConfig("http://localhost:1", "").replace("openapi: /openapi.json", "extra: [bookings]");
    expect(problems(text)).toEqual([expect.stringContaining('actions.extra.0: must look like "METHOD /path"')]);
  });

  it("rejects can_access_others roles that don't exist", () => {
    const text = minimalConfig("http://localhost:1", "can_access_others: [manager]");
    expect(problems(text)).toEqual([expect.stringContaining('can_access_others.0: "manager" isn\'t one of the roles')]);
  });

  it("needs exactly two test accounts per role for manual accounts", () => {
    const text = minimalConfig("http://localhost:1").replace("roles: [customer]", "roles: [customer, staff]");
    expect(problems(text)).toEqual([expect.stringContaining('accounts.accounts.staff: needs exactly 2 test accounts for role "staff"')]);
  });

  it("reserves the anonymous role", () => {
    const text = minimalConfig("http://localhost:1").replace("roles: [customer]", "roles: [customer, anonymous]");
    expect(problems(text).join("\n")).toContain('"anonymous" is reserved');
  });

  it("rejects unknown keys so typos don't pass silently", () => {
    const text = minimalConfig("http://localhost:1", "can_acess_others: [customer]");
    expect(problems(text).join("\n")).toContain("can_acess_others");
  });

  it("reports invalid YAML plainly", () => {
    expect(() => parseConfig("app: [unclosed")).toThrow("isn't valid YAML");
  });

  it("interpolates environment variables in nested values", () => {
    const missing = new Set<string>();
    expect(interpolateEnv({ a: ["${X}-y"], b: 2 }, { X: "x" }, missing)).toEqual({ a: ["x-y"], b: 2 });
    expect(missing.size).toBe(0);
  });

  it("loads from a file and remembers its folder", () => {
    const dir = tempDir({ "sentinly.yml": minimalConfig("http://localhost:1") });
    const loaded = loadConfig("sentinly.yml", dir, {});
    expect(loaded.dir).toBe(dir);
    expect(loaded.config.roles).toEqual(["customer"]);
  });

  it("says how to create a config when none exists", () => {
    const dir = tempDir();
    expect(() => loadConfig("sentinly.yml", dir)).toThrow("No config file");
  });
});
