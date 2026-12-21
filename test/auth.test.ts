import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { AccountsError, prepareAccounts, signInAll } from "../src/auth/accounts.js";
import { cookieHeader, signIn, SignInError } from "../src/auth/signin.js";
import { fillPath, fillValue, readField } from "../src/auth/template.js";
import { loadConfig } from "../src/config/load.js";
import type { AuthConfig } from "../src/config/schema.js";
import { HttpClient } from "../src/http.js";
import { startFakeApp, type FakeApp } from "./fake-app.js";
import { tempDir } from "./helpers.js";

let app: FakeApp;
afterEach(async () => app?.close());
const http = new HttpClient();

describe("templates", () => {
  it("keeps a whole-placeholder value's type and fills inside strings", () => {
    expect(fillValue({ id: "{user_id}", note: "for {email}", n: 2 }, { user_id: 42, email: "a@b" })).toEqual({
      id: 42,
      note: "for a@b",
      n: 2,
    });
  });
  it("leaves unknown placeholders alone", () => {
    expect(fillValue("{nope}", {})).toBe("{nope}");
  });
  it("URL-encodes path values", () => {
    expect(fillPath("/api/users/{user_id}/x", { user_id: "a/b" })).toBe("/api/users/a%2Fb/x");
  });
  it("reads dotted fields", () => {
    expect(readField({ data: { user: { id: 7 } } }, "data.user.id")).toBe(7);
    expect(readField({ data: null }, "data.id")).toBeUndefined();
  });
});

describe("sign-in", () => {
  const admin = { email: "admin@demo.local", password: "admin-pass" };

  it("token: reads the token from the answer and sends it as a bearer header", async () => {
    app = await startFakeApp();
    const auth: AuthConfig = {
      type: "token",
      login: "POST /api/login",
      body: { email: "{email}", password: "{password}" },
      encoding: "json",
      token_field: "data.access_token",
      header: "Authorization",
      scheme: "Bearer",
    };
    const headers = await signIn(http, app.url, auth, admin);
    expect(headers.Authorization).toMatch(/^Bearer [0-9a-f]{16}$/);
    const me = await http.request("GET", `${app.url}/api/me`, { headers });
    expect(me.json).toEqual({ id: 1, role: "admin" });
  });

  it("cookie: a form login that redirects and sets several cookies", async () => {
    app = await startFakeApp();
    const auth: AuthConfig = {
      type: "cookie",
      login: "POST /form-login",
      body: { email: "{email}", password: "{password}" },
      encoding: "form",
    };
    const headers = await signIn(http, app.url, auth, admin);
    expect(headers.Cookie).toMatch(/^sid=[0-9a-f]{16}; theme=dark$/);
    const me = await http.request("GET", `${app.url}/api/me`, { headers });
    expect(me.status).toBe(200);
  });

  it("header: uses the account's own token without calling the app", async () => {
    const auth: AuthConfig = { type: "header", header: "X-Api-Key", scheme: "" };
    expect(await signIn(http, "http://localhost:1", auth, { token: "abc" })).toEqual({ "X-Api-Key": "abc" });
  });

  it("explains a wrong password", async () => {
    app = await startFakeApp();
    const auth: AuthConfig = { type: "cookie", login: "POST /api/login", body: { email: "{email}", password: "{password}" }, encoding: "json" };
    await expect(signIn(http, app.url, auth, { email: "admin@demo.local", password: "nope" })).rejects.toThrow(
      /POST \/api\/login answered 401/,
    );
  });

  it("explains a missing token field", async () => {
    app = await startFakeApp();
    const auth: AuthConfig = {
      type: "token",
      login: "POST /api/login",
      body: { email: "{email}", password: "{password}" },
      encoding: "json",
      token_field: "token",
      header: "Authorization",
      scheme: "Bearer",
    };
    await expect(signIn(http, app.url, auth, admin)).rejects.toThrow(SignInError);
  });

  it("ignores cookies that are being cleared", () => {
    const h = new Headers();
    h.append("Set-Cookie", "old=; Max-Age=0");
    h.append("Set-Cookie", "sid=abc; Path=/");
    expect(cookieHeader(h)).toBe("sid=abc");
  });
});

function config(
  url: string,
  accounts: string,
  auth = "type: token\n  login: POST /api/login\n  body: { email: \"{email}\", password: \"{password}\" }\n  token_field: data.access_token",
  roles = "customer, staff, admin",
  extra = "",
) {
  return `version: 1
app: { url: ${url} }
actions: { openapi: /openapi.json }
auth:
  ${auth}
accounts:
${accounts}
roles: [${roles}]
${extra}`;
}

const SIGNUP = `  method: signup
  signup: POST /api/signup
  signup_body: { email: "{email}", password: "{password}" }
  signup_role: customer
  set_role: PATCH /api/admin/users/{user_id}
  set_role_body: { role: "{role}" }
  admin: { email: admin@demo.local, password: admin-pass }`;

describe("test accounts", () => {
  it("signup: creates two accounts per role, gives each its role, and signs them all in", async () => {
    app = await startFakeApp();
    const dir = tempDir({ "sentinly.yml": config(app.url, SIGNUP) });
    const loaded = loadConfig("sentinly.yml", dir, {});
    const accounts = await prepareAccounts(loaded, http, "run1");
    expect(accounts.map((a) => a.label)).toEqual(["customer 1", "customer 2", "staff 1", "staff 2", "admin 1", "admin 2"]);
    expect(accounts[2]?.email).toBe("sentinly-staff-1-run1@example.com");
    expect(app.users.slice(1).map((u) => u.role)).toEqual(["customer", "customer", "staff", "staff", "admin", "admin"]);
    // Customers come out of signup already as customers, so only 4 role changes are made.
    expect(app.requests.filter((r) => r.startsWith("PATCH")).length).toBe(4);

    const { sessions, failures } = await signInAll(loaded, http, accounts);
    expect(failures).toEqual([]);
    for (const s of sessions) {
      const me = await http.request("GET", `${app.url}/api/me`, { headers: s.headers });
      expect((me.json as { role: string }).role).toBe(s.role);
    }
  });

  it("signup: a fresh run never reuses the last run's emails", async () => {
    app = await startFakeApp();
    const loaded = loadConfig("sentinly.yml", tempDir({ "sentinly.yml": config(app.url, SIGNUP) }), {});
    const a = await prepareAccounts(loaded, http);
    const b = await prepareAccounts(loaded, http);
    expect(new Set([...a, ...b].map((x) => x.email)).size).toBe(12);
  });

  it("signup: names the problem when the admin can't sign in", async () => {
    app = await startFakeApp();
    const text = config(app.url, SIGNUP.replace("admin-pass", "wrong"));
    const loaded = loadConfig("sentinly.yml", tempDir({ "sentinly.yml": text }), {});
    await expect(prepareAccounts(loaded, http)).rejects.toThrow(/admin account couldn't sign in/);
  });

  it("manual: reports each account that can't sign in, and signs in the rest", async () => {
    app = await startFakeApp();
    app.users.push({ id: 2, email: "c1@t", password: "pw", role: "customer" });
    const manual = `  method: manual
  accounts:
    customer: [{ email: c1@t, password: pw }, { email: c2@t, password: pw }]
    staff: [{ email: admin@demo.local, password: admin-pass }, { email: admin@demo.local, password: admin-pass }]
    admin: [{ email: admin@demo.local, password: admin-pass }, { email: admin@demo.local, password: admin-pass }]`;
    const loaded = loadConfig("sentinly.yml", tempDir({ "sentinly.yml": config(app.url, manual) }), {});
    const { sessions, failures } = await signInAll(loaded, http, await prepareAccounts(loaded, http));
    expect(sessions).toHaveLength(5);
    expect(failures.map((f) => f.account.label)).toEqual(["customer 2"]);
  });

  it("seed: runs the command in the config's folder first", async () => {
    app = await startFakeApp();
    const seed = `  method: seed
  command: touch seeded.txt
  accounts:
    customer: [{ email: a@t, password: p }, { email: b@t, password: p }]
    staff: [{ email: c@t, password: p }, { email: d@t, password: p }]
    admin: [{ email: e@t, password: p }, { email: f@t, password: p }]`;
    const dir = tempDir({ "sentinly.yml": config(app.url, seed) });
    const accounts = await prepareAccounts(loadConfig("sentinly.yml", dir, {}), http);
    expect(existsSync(join(dir, "seeded.txt"))).toBe(true);
    expect(accounts).toHaveLength(6);
  });

  it("seed: shows the command's output when it fails", async () => {
    app = await startFakeApp();
    const seed = `  method: seed
  command: echo "table users is missing" && exit 3
  accounts:
    customer: [{ email: a@t, password: p }, { email: b@t, password: p }]
    staff: [{ email: c@t, password: p }, { email: d@t, password: p }]
    admin: [{ email: e@t, password: p }, { email: f@t, password: p }]`;
    const loaded = loadConfig("sentinly.yml", tempDir({ "sentinly.yml": config(app.url, seed) }), {});
    await expect(prepareAccounts(loaded, http)).rejects.toThrow(/exited with 3:\ntable users is missing/);
  });

  it("tenants: makes two organisations, two accounts per role in the first and one in the second", async () => {
    app = await startFakeApp();
    const signup = SIGNUP.replace('signup_body: { email: "{email}", password: "{password}" }', 'signup_body: { email: "{email}", password: "{password}", org_id: "{org_id}" }');
    const tenants = "tenants:\n  create: POST /api/orgs\n  field: org_id\n";
    const loaded = loadConfig("sentinly.yml", tempDir({ "sentinly.yml": config(app.url, signup, undefined, "customer, staff", tenants) }), {});
    const accounts = await prepareAccounts(loaded, http, "run2");
    expect(app.orgs.map((o) => o.name)).toEqual(["sentinly-org-1-run2", "sentinly-org-2-run2"]);
    expect(accounts.map((a) => a.label)).toEqual(["customer 1", "customer 2", "customer 3 (org 2)", "staff 1", "staff 2", "staff 3 (org 2)"]);
    expect(accounts.map((a) => a.orgId)).toEqual([10, 10, 11, 10, 10, 11]);
    expect(app.users.slice(1).map((u) => u.org_id)).toEqual([10, 10, 11, 10, 10, 11]);
  });

  it("role_bodies: gives a plan role its own set_role body", async () => {
    app = await startFakeApp();
    const signup = `${SIGNUP}\n  role_bodies:\n    pro_customer: { role: customer, plan: pro }`;
    const loaded = loadConfig("sentinly.yml", tempDir({ "sentinly.yml": config(app.url, signup, undefined, "customer, pro_customer") }), {});
    const { sessions } = await signInAll(loaded, http, await prepareAccounts(loaded, http));
    const pro = sessions.find((s) => s.role === "pro_customer")!;
    const me = await http.request("GET", `${app.url}/api/me`, { headers: pro.headers });
    expect(me.json).toMatchObject({ role: "customer", plan: "pro" });
  });

  it("api_keys: makes a key for each account of the owning role and signs in with it", async () => {
    app = await startFakeApp();
    const keys = "api_keys:\n  readonly_key:\n    of: customer\n    create: POST /api/keys\n    body: { scope: read }\n";
    const loaded = loadConfig("sentinly.yml", tempDir({ "sentinly.yml": config(app.url, SIGNUP, undefined, "customer, readonly_key", keys) }), {});
    const accounts = await prepareAccounts(loaded, http);
    const keyAccounts = accounts.filter((a) => a.role === "readonly_key");
    expect(keyAccounts.map((a) => [a.label, a.keyOf])).toEqual([
      ["readonly_key 1", "customer 1"],
      ["readonly_key 2", "customer 2"],
    ]);
    const { sessions, failures } = await signInAll(loaded, http, accounts);
    expect(failures).toEqual([]);
    const key1 = sessions.find((s) => s.label === "readonly_key 1")!;
    expect(Object.keys(key1.headers)).toEqual(["X-API-Key"]);
    const me = await http.request("GET", `${app.url}/api/me`, { headers: key1.headers });
    expect(me.json).toMatchObject({ id: keyAccounts[0]!.userId, scope: "read" });
  });

  it("manual: sorts listed accounts by organisation and uses listed keys as they are", async () => {
    app = await startFakeApp();
    const manual = `  method: manual
  accounts:
    customer: [{ email: c3@t, password: pw, tenant: 2 }, { email: c1@t, password: pw }, { email: c2@t, password: pw }]
    readonly_key: [{ token: k1 }, { token: k2 }, { token: k3, tenant: 2 }]`;
    const extra = "tenants:\n  field: org_id\napi_keys:\n  readonly_key:\n    of: customer\n    header: X-Key\n    scheme: Key\n";
    const loaded = loadConfig("sentinly.yml", tempDir({ "sentinly.yml": config(app.url, manual, undefined, "customer, readonly_key", extra) }), {});
    const accounts = await prepareAccounts(loaded, http);
    expect(accounts.map((a) => a.label)).toEqual([
      "customer 1",
      "customer 2",
      "customer 3 (org 2)",
      "readonly_key 1",
      "readonly_key 2",
      "readonly_key 3 (org 2)",
    ]);
    expect(accounts[2]?.email).toBe("c3@t");
    const { sessions } = await signInAll(loaded, http, accounts.filter((a) => a.role === "readonly_key"));
    expect(sessions[0]?.headers).toEqual({ "X-Key": "Key k1" });
  });

  it("helper: says helpers come later", async () => {
    const loaded = loadConfig("sentinly.yml", tempDir({ "sentinly.yml": config("http://localhost:1", "  method: helper") }), {});
    await expect(prepareAccounts(loaded, http)).rejects.toThrow(AccountsError);
  });
});

describe("{unique} in a body", () => {
  it("is different on every fill, and the same everywhere within one", async () => {
    const { fillValue } = await import("../src/auth/template.js");
    const body = { email: "sentinly-{unique}@example.com", copy: "{unique}", note: "{marker}" };
    const a = fillValue(body, { marker: "sn-mark-1" }) as Record<string, string>;
    const b = fillValue(body, { marker: "sn-mark-1" }) as Record<string, string>;
    expect(a.email).toMatch(/^sentinly-[0-9a-f]{8}@example\.com$/);
    expect(a.email).toBe(`sentinly-${a.copy}@example.com`);
    expect(a.email).not.toBe(b.email);
    expect(a.note).toBe("sn-mark-1");
  });
});

describe("a repeat's {unique}", () => {
  it("swaps every value {unique} gave for a new one, the same new one everywhere, and nothing else", async () => {
    const { fillValue, withFreshUnique } = await import("../src/auth/template.js");
    const sent = fillValue({ email: "sentinly-{unique}@example.com", again: "{unique}", id: "deadbeef", n: 3 }, {}) as Record<string, unknown>;
    const fresh = withFreshUnique(sent) as Record<string, unknown>;
    expect(fresh.email).not.toBe(sent.email);
    expect(fresh.email).toBe(`sentinly-${fresh.again}@example.com`);
    expect(fresh).toMatchObject({ id: "deadbeef", n: 3 });
  });

  it("swaps it right after a digit or a-f too, where a hex scan would start a character early", async () => {
    const { fillValue, withFreshUnique } = await import("../src/auth/template.js");
    for (const template of ["test1{unique}@x.io", "abc{unique}", "{unique}f", "x-{unique}-{unique}"]) {
      for (let i = 0; i < 20; i++) {
        const sent = fillValue({ v: template }, {}) as { v: string };
        const again = withFreshUnique(sent);
        expect(again.v).not.toBe(sent.v);
        // Only the {unique} part changes: the text around it stays.
        const parts = template.split("{unique}");
        expect(again.v.startsWith(parts[0]!)).toBe(true);
        expect(again.v.endsWith(parts.at(-1)!)).toBe(true);
        expect(again.v.length).toBe(sent.v.length);
      }
    }
  });

  it("swaps again on a second repeat, and leaves bodies with no {unique} alone", async () => {
    const { fillValue, withFreshUnique } = await import("../src/auth/template.js");
    const sent = fillValue({ v: "abc{unique}" }, {}) as { v: string };
    const once = withFreshUnique(sent);
    const twice = withFreshUnique(once);
    expect(new Set([sent.v, once.v, twice.v]).size).toBe(3);
    const plain = fillValue({ note: "sn-mark-1", hex: "a11e9d99" }, { marker: "sn-mark-1" });
    expect(withFreshUnique(plain)).toEqual(plain);
  });
});
