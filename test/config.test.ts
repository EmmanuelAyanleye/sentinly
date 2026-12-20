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

describe("config", () => {
  it("accepts the full format from the build spec", () => {
    const cfg = parseConfig(FULL, { ADMIN_EMAIL: "admin@demo.local", ADMIN_PASSWORD: "secret" });
    expect(cfg.app.url).toBe("http://localhost:8000");
    expect(cfg.can_access_others).toEqual(["staff", "admin"]);
    expect(cfg.resources.bookings?.routes).toHaveLength(2);
    expect(cfg.accounts.method === "signup" && cfg.accounts.admin.password).toBe("secret");
  });

  it("fills in defaults", () => {
    const cfg = parseConfig(minimalConfig("http://localhost:1"));
    expect(cfg.framework).toBe("auto");
    expect(cfg.actions.extra).toEqual([]);
    expect(cfg.resources).toEqual({});
    expect(cfg.auth.type === "token" && cfg.auth.token_field).toBe("access_token");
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
