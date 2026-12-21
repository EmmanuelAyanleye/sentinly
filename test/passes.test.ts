import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/load.js";
import { HttpClient } from "../src/http.js";
import { runMainPass, type RunResult } from "../src/run/engine.js";
import { brokenJwts, linkTemplate, tamperedCookie, variantsFor } from "../src/run/passes.js";
import { compareRecord } from "../src/run/results.js";
import { startFakeBookings, type FakeBookings } from "./fake-bookings.js";
import { tempDir } from "./helpers.js";

let app: FakeBookings;
afterEach(async () => app?.close());
const http = new HttpClient();

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as Record<string, unknown>;

describe("request variants", () => {
  const variant = (method: string, name: string, onRecord = true, id: string | number = 42) =>
    variantsFor(method, onRecord, id).find((v) => v.name === name);

  it("tries HEAD on a refused read, and the method-override headers on a refused write", () => {
    expect(variantsFor("GET", false).map((v) => v.name)).toContain("head");
    expect(variant("DELETE", "method_override")).toMatchObject({ method: "POST", headers: { "X-HTTP-Method-Override": "DELETE" } });
    expect(variant("PATCH", "x_http_method")).toMatchObject({ method: "POST", headers: { "X-HTTP-Method": "PATCH" } });
    expect(variantsFor("POST", false).some((v) => v.name === "method_override")).toBe(false);
  });

  it("changes only the fixed words of a path, never the ids", () => {
    const t = "/api/bookings/{id}/receipt";
    const p = "/api/bookings/42/receipt";
    expect(variant("GET", "letter_case")!.path!(p, t)).toBe("/API/BOOKINGS/42/RECEIPT");
    expect(variant("GET", "double_slash")!.path!(p, t)).toBe("/api//bookings/42/receipt");
    expect(variant("GET", "trailing_slash")!.path!(`${p}?x=1`, t)).toBe("/api/bookings/42/receipt/?x=1");
    expect(variant("GET", "encoded")!.path!(p, t)).toBe("/api/bookings/42/%72eceipt");
    expect(variant("GET", "leading_zero")!.path!(p, t, 42)).toBe("/api/bookings/042/receipt");
    expect(variant("GET", "id_list")!.path!(p, t, 42)).toBe("/api/bookings/42%2C42/receipt");
  });

  it("only tries id spellings on numeric record ids", () => {
    expect(variantsFor("GET", true, "a1b2").some((v) => v.name === "leading_zero")).toBe(false);
    expect(variantsFor("GET", false).some((v) => v.name === "leading_zero")).toBe(false);
  });
});

describe("file link names", () => {
  it("names a link the same way every run, whatever record it points at", () => {
    expect(linkTemplate("/files/booking-53.txt")).toBe("/files/{name}");
    expect(linkTemplate("/uploads/7/photo.png")).toBe("/uploads/{id}/{name}");
    expect(linkTemplate("/files/report")).toBe("/files/report");
  });
});

describe("broken sign-ins", () => {
  const token = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "7", role: "customer", exp: 9999999999 })}.c2lnbmF0dXJl`;

  it("makes an expired, a badly signed, a role-edited and an unsigned token", () => {
    const made = Object.fromEntries(brokenJwts(token, "admin").map((b) => [b.name, b.token]));
    expect(Object.keys(made)).toEqual(["expired", "bad_signature", "edited_role", "alg_none"]);
    expect(decode(made.expired!.split(".")[1]!).exp).toBeLessThan(Date.now() / 1000);
    expect(made.bad_signature!.split(".")[2]).not.toBe("c2lnbmF0dXJl");
    expect(decode(made.edited_role!.split(".")[1]!).role).toBe("admin");
    const [h, p, sig] = made.alg_none!.split(".");
    expect(decode(h!)).toEqual({ alg: "none", typ: "JWT" });
    expect(decode(p!).role).toBe("admin");
    expect(sig).toBe("");
  });

  it("skips the role edit when the token already has that role", () => {
    const top = brokenJwts(token, "customer").map((b) => b.name);
    expect(top).not.toContain("edited_role");
    expect(top).toContain("alg_none");
  });

  it("leaves tokens that aren't JWTs alone, and changes every cookie value", () => {
    expect(brokenJwts("opaque-token", "admin")).toEqual([]);
    expect(tamperedCookie("sid=abc; theme=dark")).toBe("sid=abx; theme=darx");
  });
});

describe("reading a record back", () => {
  it("compares only what the body set, and sees a delete", () => {
    const before = { status: 200, json: { note: "a", updated: 1 } };
    expect(compareRecord(before, { status: 200, json: { note: "b", updated: 2 } }, { note: "b" })).toBe("changed");
    expect(compareRecord(before, { status: 200, json: { note: "a", updated: 2 } }, { note: "a" })).toBe("unchanged");
    expect(compareRecord(before, { status: 404, json: {} }, undefined)).toBe("gone");
    expect(compareRecord(undefined, { status: 200, json: {} }, undefined)).toBe("unknown");
  });
});

describe("the extra passes", () => {
  function config(url: string): string {
    return `version: 1
app:
  url: ${url}
  ready: /health
actions:
  extra:
    - GET /api/me
    - PATCH /api/me
    - GET /api/admin/stats
    - GET /api/search?q=x
    - GET /files/{name}
resources:
  bookings:
    create: POST /api/bookings
    body: { note: "{marker}" }
    update_body: { note: "{marker}" }
    routes:
      - GET /api/bookings/{id}
      - PUT /api/bookings/{id}/note
      - DELETE /api/bookings/{id}
auth:
  type: token
  login: POST /api/login
  body: { email: "{email}", password: "{password}" }
accounts:
  method: signup
  signup: POST /api/signup
  signup_body: { email: "{email}", password: "{password}" }
  signup_role: customer
  set_role: PATCH /api/admin/users/{user_id}
  set_role_body: { role: "{role}" }
  admin: { email: admin@demo.local, password: admin-pass }
roles: [customer, staff, admin]
can_access_others: [staff, admin]
reset: "true"
`;
  }

  let result: RunResult;
  async function run(): Promise<RunResult> {
    app = await startFakeBookings();
    const dir = tempDir({ "sentinly.yml": config(app.url) });
    return runMainPass(loadConfig("sentinly.yml", dir, {}), http, { confirm: { yes: true }, runId: "x1" });
  }
  const tries = (pass: string, pred: (t: RunResult["tries"][number]) => boolean = () => true) =>
    result.tries.filter((t) => (pass.endsWith(":") ? t.pass.startsWith(pass) : t.pass === pass) && pred(t));

  it("finds what each pass is for, on one run", async () => {
    result = await run();

    // Read-back: the note was saved even though the answer was 403.
    const note = tries("main", (t) => t.action === "PUT /api/bookings/{id}/note" && t.role === "customer" && t.target === "other")[0];
    expect(note).toMatchObject({ status: 403, readBack: "changed", result: "allowed" });
    // The owner's own edit changed the note and stays allowed.
    expect(tries("main", (t) => t.action === "PUT /api/bookings/{id}/note" && t.role === "customer" && t.target === "own")[0]).toMatchObject({
      status: 200,
      readBack: "changed",
      result: "allowed",
    });

    // A variant's own headers are kept with its request; the sign-in never is.
    const override = tries("variant:method_override")[0];
    expect(override?.request.headers).toEqual({ "X-HTTP-Method-Override": override?.action.split(" ")[0] });
    expect(tries("main").some((t) => t.request.headers !== undefined)).toBe(false);

    // Variants: other letter case gets past the admin check.
    const plain = tries("main", (t) => t.action === "GET /api/admin/stats" && t.role === "customer")[0];
    expect(plain?.result).toBe("denied");
    const cased = tries("variant:letter_case", (t) => t.action === "GET /api/admin/stats" && t.role === "customer")[0];
    expect(cased).toMatchObject({ result: "allowed", request: { path: "/API/ADMIN/STATS" } });

    // Parameter swap: searching for another account's marker brings its booking back.
    const search = tries("param_swap", (t) => t.action === "GET /api/search?q=x" && t.role === "customer" && !t.request.path.includes("page="))[0];
    expect(search?.request.path).toMatch(/^\/api\/search\?q=sn-mark-x1-customer-2$/);
    expect(search?.leaks).toEqual(["customer 2"]);

    // File links: a link from one account's booking opens for other accounts and signed out.
    const files = tries("file_link");
    expect(files.length).toBeGreaterThan(0);
    expect(files.every((t) => t.action === "GET /files/{name}")).toBe(true);
    expect(files.some((t) => t.role === "anonymous" && t.result === "allowed")).toBe(true);

    // Extra fields: the role sent to PATCH /api/me stuck.
    const extra = tries("extra_fields", (t) => t.action === "PATCH /api/me" && t.role === "customer")[0];
    expect(extra?.request.body).toMatchObject({ role: "admin", is_admin: true, verified: true });
    expect(extra?.stuck).toEqual(["role"]);
    // ...and was put back, so later tries start from the account as it was.
    expect(app.users.filter((u) => /^sentinly-customer-/.test(u.email)).map((u) => u.role)).toEqual(["customer", "customer"]);
    // Editing a booking with extra fields stuck nothing in this app.
    expect(tries("extra_fields", (t) => t.action === "PUT /api/bookings/{id}/note" && t.role === "customer")[0]?.stuck).toEqual([]);

    // No broken tokens here: the sign-in is an opaque token, not a JWT or a cookie.
    expect(tries("broken_token")).toEqual([]);

    // A record made by a pass other than the main one is noted the moment it's made.
    const ownerless = app!.bookings.filter((b) => b.user_id === 0);
    expect(tries("variant:letter_case", (t) => t.action === "POST /api/bookings" && t.status === 201).length).toBeGreaterThan(0);
    expect(ownerless.length).toBeGreaterThan(0);
    const noted = new Set(result.records.filter((r) => r.resource === "bookings").map((r) => String(r.id)));
    expect(ownerless.filter((b) => !noted.has(String(b.id)))).toEqual([]);
  });
});
