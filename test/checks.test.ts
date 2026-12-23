import { afterEach, describe, expect, it } from "vitest";
import type { FoundAction } from "../src/actions/collect.js";
import { loadConfig, parseConfig } from "../src/config/load.js";
import { HttpClient, type HttpResponse } from "../src/http.js";
import {
  classifyAnswer,
  headersText,
  isCacheable,
  isChatty,
  isLoginAnswer,
  retryAfterMs,
} from "../src/run/answers.js";
import { runMainPass } from "../src/run/engine.js";
import { secretsIn } from "../src/run/owned.js";
import type { Try } from "../src/run/results.js";
import { looksLikeHole } from "../src/run/suspect.js";
import { startFakeBookings, type FakeBookings } from "./fake-bookings.js";
import { minimalConfig, tempDir } from "./helpers.js";

let app: FakeBookings;
afterEach(async () => app?.close());

const answer = (status: number, text = "", headers: Record<string, string> = {}): HttpResponse => {
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status, text, json, headers: new Headers(headers) };
};

describe("reading answers", () => {
  it("searches header values, decoded too", () => {
    expect(headersText(new Headers({ "X-Note": "sn-mark%2Dx" }))).toContain("sn-mark-x");
  });

  it("finds private-looking fields at any depth", () => {
    const fields = (json: unknown) => secretsIn(json).map((s) => `${s.field} ${s.kind}`).sort();
    expect(fields({ id: 1, password_hash: "x", owner: { api_key: "k-12345678", name: "n" } })).toEqual(["api_key owner", "password_hash nobody"]);
    expect(fields([{ token: "t-12345678" }])).toEqual(["token owner"]);
    expect(fields({ tokens: ["t-12345678"], pin: { value: "$2b$10$abcdefgh" } })).toEqual(["tokens owner", "value nobody"]);
    // About a key, not one.
    expect(fields({ token_type: "bearer-token", tokens_used: 12345678, has_password: true, token: null, token_expires_at: "2026-12-22T00:00:00Z", secret: "no" })).toEqual([]);
  });

  it("spots stack traces, SQL and file paths in errors only", () => {
    expect(isChatty(500, 'Traceback (most recent call last):\n  File "/app/main.py", line 3')).toBe(true);
    expect(isChatty(500, "    at handler (/srv/app/routes.js:12:7)")).toBe(true);
    expect(isChatty(400, "SELECT * FROM users WHERE id = 1")).toBe(true);
    expect(isChatty(500, '{"error":"Server error"}')).toBe(false);
    expect(isChatty(200, 'Traceback (most recent call last):')).toBe(false);
  });

  it("calls a private answer cacheable unless it says no-store or private", () => {
    expect(isCacheable(answer(200, "{}", { "Cache-Control": "public, max-age=300" }))).toBe(true);
    expect(isCacheable(answer(200, "{}"))).toBe(true);
    expect(isCacheable(answer(200, "{}", { "Cache-Control": "no-store" }))).toBe(false);
    expect(isCacheable(answer(200, "{}", { "Cache-Control": "private, max-age=60" }))).toBe(false);
  });

  it("counts a redirect to a login page, a login page, and denied_when matches as refusals", () => {
    expect(isLoginAnswer(answer(302, "", { Location: "/login?next=/admin" }))).toBe(true);
    expect(isLoginAnswer(answer(302, "", { Location: "/dashboard" }))).toBe(false);
    expect(isLoginAnswer(answer(200, '<form><input type="password" name="pw"></form>', { "Content-Type": "text/html" }))).toBe(true);
    const rules = parseConfig(minimalConfig("http://localhost:1", "denied_when:\n  - status: 200\n    body_contains: '\"success\":false'")).denied_when;
    expect(classifyAnswer(answer(200, '{"success":false}'), rules)).toBe("denied");
    expect(classifyAnswer(answer(200, '{"success":true}'), rules)).toBe("allowed");
    expect(classifyAnswer(answer(302, "", { Location: "/sign-in" }), [])).toBe("denied");
  });

  it("reads Retry-After in seconds or as a date", () => {
    expect(retryAfterMs(new Headers({ "Retry-After": "2" }))).toBe(2000);
    expect(retryAfterMs(new Headers({ "Retry-After": new Date(Date.now() + 3000).toUTCString() }))).toBeGreaterThan(1000);
    expect(retryAfterMs(new Headers())).toBeUndefined();
  });
});

describe("what looks like a hole", () => {
  const config = { ...parseConfig(minimalConfig("http://localhost:1")), can_access_others: ["staff"] };
  const t = (over: Partial<Try>): Try => ({
    action: "GET /api/x/{id}",
    pass: "main",
    role: "customer",
    caller: "customer 1",
    target: "other",
    request: { method: "GET", path: "/api/x/1" },
    result: "allowed",
    fields: [],
    leaks: [],
    ...over,
  });
  it("flags crossing into others' records by roles not allowed to, and every variant or broken token that got through", () => {
    expect(looksLikeHole(t({}), config, undefined)).toBe(true);
    expect(looksLikeHole(t({ role: "staff" }), config, undefined)).toBe(false);
    expect(looksLikeHole(t({ target: "own" }), config, undefined)).toBe(false);
    expect(looksLikeHole(t({ target: "own", pass: "variant:letter_case" }), config, undefined)).toBe(true);
    expect(looksLikeHole(t({ result: "denied" }), config, undefined)).toBe(false);
    expect(looksLikeHole(t({}), config, { public: true } as FoundAction)).toBe(false);
    expect(looksLikeHole(t({ target: "none", role: "customer" }), config, { onlyRoles: ["admin"] } as FoundAction)).toBe(true);
  });
});

describe("answer checks and repeats on a run", () => {
  it("waits out a 429, reads a 200 refusal and a header leak, and marks a flaky hole", async () => {
    app = await startFakeBookings();
    const config = `version: 1
app:
  url: ${app.url}
  ready: /health
actions:
  extra:
    - GET /api/bookings/{id}/history
    - GET /api/bookings/{id}/audit
    - GET /api/bookings/{id}/secret
    - GET /api/bookings/{id}/peek
    - GET /login
    - POST /api/bookings/{id}/remind
    - POST /api/bookings/{id}/refund
resources:
  bookings:
    create: POST /api/bookings
    body: { note: "{marker}" }
    routes: ["GET /api/bookings/{id}"]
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
roles: [customer, staff]
can_access_others: [staff]
denied_when:
  - status: 200
    body_contains: '"success":false'
reset: "true"
`;
    const dir = tempDir({ "sentinly.yml": config });
    const result = await runMainPass(loadConfig("sentinly.yml", dir, {}), new HttpClient(), { confirm: { yes: true }, runId: "c1" });
    const main = (action: string, role: string, target: string) =>
      result.tries.find((t) => t.pass === "main" && t.action === action && t.role === role && t.target === target);

    // 429: waited and retried, so the owner's reminder went through. Never counted as a refusal.
    expect(main("POST /api/bookings/{id}/remind", "customer", "own")).toMatchObject({ status: 200, result: "unclear" });
    expect(result.tries.some((t) => t.status === 429 && t.result === "denied")).toBe(false);

    // A 200 with {"success": false} is a refusal, through denied_when.
    expect(main("POST /api/bookings/{id}/refund", "customer", "other")).toMatchObject({ status: 200, result: "denied" });

    // A refused peek that carries the note in a header: a leak.
    expect(main("GET /api/bookings/{id}/peek", "customer", "other")).toMatchObject({ status: 404, result: "denied", leaks: ["customer 2"] });

    // The stranger's first look at history got through, the repeat didn't: flaky.
    expect(main("GET /api/bookings/{id}/history", "customer", "other")).toMatchObject({ status: 200, result: "allowed", flaky: true });
    // A repeat that got no real answer (still 429) doesn't make a hole flaky: it stays, with a note.
    const audit = main("GET /api/bookings/{id}/audit", "customer", "other");
    expect(audit).toMatchObject({ status: 200, result: "allowed" });
    expect(audit?.flaky).toBeUndefined();
    expect(audit?.notes).toContain("not_repeated");

    // A login page is a 2xx refusal: its HEAD has no body to judge, so it isn't tried, and no other variant gets past it.
    expect(main("GET /login", "customer", "none")).toMatchObject({ status: 200, result: "denied" });
    const login = result.tries.filter((t) => t.action === "GET /login" && t.pass.startsWith("variant:"));
    expect(login.length).toBeGreaterThan(0);
    expect(login.filter((t) => t.pass === "variant:head")).toEqual([]);
    expect(login.filter((t) => t.result === "allowed")).toEqual([]);

    // A denied_when refusal still gets its variants: the trailing slash skips the check and leaks.
    expect(main("GET /api/bookings/{id}/secret", "customer", "other")).toMatchObject({ status: 200, result: "denied" });
    const slash = result.tries.find((t) => t.pass === "variant:trailing_slash" && t.action === "GET /api/bookings/{id}/secret" && t.role === "customer" && t.target === "other");
    expect(slash).toMatchObject({ status: 200, result: "allowed", leaks: ["customer 2"] });

    // The owner's look is the same both times, so it isn't repeated or flaky.
    expect(main("GET /api/bookings/{id}/history", "customer", "own")?.flaky).toBeUndefined();

    // Records made one after another got ids that count up.
    expect(main("POST /api/bookings", "customer", "none")?.notes).toContain("guessable_ids");
  });
});
