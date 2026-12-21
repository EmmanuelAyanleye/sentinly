// What mapping a real app taught: repeats get new {unique} values, a page that greets
// guests is still private when signed in, and actions that close the account run last.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/load.js";
import { HttpClient } from "../src/http.js";
import { runMainPass, type RunResult } from "../src/run/engine.js";
import { sendJson, startServer, tempDir } from "./helpers.js";

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

/** Signup and login, plus the three kinds of action the real app showed. */
async function startApp(inviteEmail?: string) {
  const users: Array<{ id: number; email: string; password: string }> = [{ id: 1, email: "admin@demo.local", password: "admin-pass" }];
  const tokens = new Map<string, number>();
  const invited = new Set<string>();
  const sent: string[] = [];
  const server = await startServer((req, res, raw) => {
    const url = req.url ?? "/";
    sent.push(`${req.method} ${url} ${req.headers.authorization ? "signed in" : "signed out"}`);
    const body = raw ? (JSON.parse(raw) as Record<string, string>) : {};
    const me = users.find((u) => u.id === tokens.get(req.headers.authorization?.replace(/^Bearer /, "") ?? ""));
    if (url === "/health") return sendJson(res, 200, { ok: true });
    if (url === "/openapi.json") {
      return sendJson(res, 200, {
        openapi: "3.1.0",
        paths: {
          "/health": { get: {} },
          "/api/greet": { get: {} },
          "/api/me": { delete: {} },
          "/api/invite": { post: { requestBody: { content: { "application/json": { schema: { type: "object", properties: { email: { type: "string", ...(inviteEmail ? { example: inviteEmail } : {}) } }, required: ["email"] } } } } } },
        },
      });
    }
    if (url === "/api/signup" && req.method === "POST") {
      const user = { id: users.length + 1, email: body.email!, password: body.password! };
      users.push(user);
      return sendJson(res, 201, { id: user.id });
    }
    if (url === "/api/login" && req.method === "POST") {
      const user = users.find((u) => u.email === body.email && u.password === body.password);
      if (!user) return sendJson(res, 401, {});
      const token = `${b64({ alg: "HS256" })}.${b64({ sub: user.id })}.${randomBytes(8).toString("base64url")}`;
      tokens.set(token, user.id);
      return sendJson(res, 200, { access_token: token });
    }
    // Open to anyone, like the template's development-only route, and a second invite of
    // the same email is refused.
    if (url === "/api/invite" && req.method === "POST") {
      if (invited.has(body.email!)) return sendJson(res, 409, { error: "duplicate" });
      invited.add(body.email!);
      return sendJson(res, 200, { invited: body.email });
    }
    // Greets guests, and shows a signed-in user their own details. No Cache-Control.
    if (url === "/api/greet") return sendJson(res, 200, me ? { id: me.id, phone: "+44 20 7946 0000" } : { guest: true });
    // Answers 200 to anyone, and deletes the caller's account when signed in.
    if (url === "/api/me" && req.method === "DELETE") {
      if (me) users.splice(users.indexOf(me), 1);
      return sendJson(res, 200, { deleted: true });
    }
    return sendJson(res, 404, {});
  });
  return { ...server, sent, invited };
}

const config = (url: string) => `version: 1
app:
  url: ${url}
  ready: /health
actions:
  openapi: /openapi.json
auth:
  type: token
  login: POST /api/login
  body: { email: "{email}", password: "{password}" }
accounts:
  method: signup
  signup: POST /api/signup
  signup_body: { email: "{email}", password: "{password}" }
  signup_role: customer
  set_role: PATCH /api/users/{user_id}
  set_role_body: { role: "{role}" }
  admin: { email: admin@demo.local, password: admin-pass }
roles: [customer]
can_access_others: []
reset: "true"
`;

let app: Awaited<ReturnType<typeof startApp>> | undefined;
afterEach(async () => app?.close());

async function map(inviteEmail?: string): Promise<RunResult> {
  app = await startApp(inviteEmail);
  const dir = tempDir({ "sentinly.yml": config(app.url) });
  return runMainPass(loadConfig("sentinly.yml", dir, {}), new HttpClient(), { confirm: { yes: true }, runId: "c1" });
}

const main = (r: RunResult, action: string, role: string) => r.tries.find((t) => t.pass === "main" && t.action === action && t.role === role);

describe("a real app's lessons", () => {
  it("repeats a signed-out write with a new {unique} value, so a duplicate check doesn't hide it", async () => {
    const r = await map();
    const invite = main(r, "POST /api/invite", "anonymous");
    expect(invite).toMatchObject({ status: 200, result: "allowed" });
    expect(invite!.notes ?? []).not.toContain("not_repeated");
    expect(invite!.flaky).toBeFalsy();
    // Sent twice: once in the main pass, once to repeat it.
    expect(app!.sent.filter((s) => s === "POST /api/invite signed out")).toHaveLength(2);
  });

  it("repeats it with a new value even when {unique} comes right after a digit or a-f", async () => {
    for (const email of ["test1{unique}@x.io", "abc{unique}@x.io"]) {
      const r = await map(email);
      const invite = main(r, "POST /api/invite", "anonymous");
      expect(invite).toMatchObject({ status: 200, result: "allowed" });
      expect(invite!.flaky).toBeFalsy();
      expect(invite!.notes ?? []).not.toContain("not_repeated");
      const prefix = email.split("{unique}")[0]!;
      expect([...app!.invited].filter((e) => e.startsWith(prefix)).length).toBeGreaterThanOrEqual(2);
      await app!.close();
      app = undefined;
    }
  });

  it("still calls a page cacheable when it greets guests but is personal when signed in", async () => {
    const r = await map();
    expect(main(r, "GET /api/greet", "customer")!.notes).toContain("cacheable");
    // The same answer for everyone, like a health check, isn't.
    expect(main(r, "GET /health", "customer")?.notes ?? []).not.toContain("cacheable");
  });

  it("tries an account-closing action last, repeats signed out's red at once, and says what it skipped", async () => {
    const r = await map();
    const signedOut = main(r, "DELETE /api/me", "anonymous");
    expect(signedOut).toMatchObject({ status: 200, result: "allowed" });
    expect(signedOut!.notes ?? []).not.toContain("not_repeated");
    expect(app!.sent.filter((s) => s === "DELETE /api/me signed out")).toHaveLength(2);
    // Everything else ran while the account still existed.
    const lastGreet = app!.sent.map((s, i) => (s.startsWith("GET /api/greet signed in") ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    expect(app!.sent.indexOf("DELETE /api/me signed in")).toBeGreaterThan(lastGreet);
    // No broken token or extra field is sent to it: either could close the account early.
    expect(r.tries.filter((t) => t.action === "DELETE /api/me" && t.pass !== "main")).toEqual([]);
    expect(r.partly).toEqual([{ action: "DELETE /api/me", reason: expect.stringContaining("no variants, broken tokens or extra fields") }]);
  });
});
