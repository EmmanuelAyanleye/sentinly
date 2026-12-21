// What the first outside test (an Express app behind a double-submit CSRF guard) showed:
// Sentinly has to fetch a token for every caller, signed out included, or the guard's
// refusals hide real holes.
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { fetchCsrf, mergeCookies } from "../src/auth/csrf.js";
import { readId } from "../src/auth/template.js";
import { runDoctor } from "../src/commands/doctor.js";
import { ConfigError, loadConfig, parseConfig } from "../src/config/load.js";
import { HttpClient } from "../src/http.js";
import { runMainPass, type RunResult } from "../src/run/engine.js";
import { sendJson, startServer, tempDir } from "./helpers.js";

const cookieOf = (header: string | undefined, name: string) => new Map((header ?? "").split(";").map((p) => p.trim().split("=") as [string, string])).get(name);

/**
 * Every write, login and signup included, must echo the ab_csrf cookie in X-CSRF-Token.
 * Only employers have accounts. POST /api/notes is open to anyone: the hole.
 */
async function startApp(tokenIn: "json" | "cookie" = "json") {
  const users: Array<{ id: string; email: string; password: string }> = [];
  const sessions = new Map<string, string>();
  const notes = new Map<string, { id: string; owner?: string; text: string }>();
  let refusedForToken = 0;
  const server = await startServer((req, res, raw) => {
    const url = req.url ?? "/";
    const body = raw ? (JSON.parse(raw) as Record<string, string>) : {};
    const cookie = req.headers.cookie;
    const me = users.find((u) => u.id === sessions.get(cookieOf(cookie, "sid") ?? ""));
    if (url === "/api/health") return sendJson(res, 200, { ok: true });
    if (url === "/api/auth/csrf") {
      const current = cookieOf(cookie, "ab_csrf");
      const token = current ?? randomBytes(16).toString("hex");
      const set: Record<string, string> = current ? {} : { "Set-Cookie": `ab_csrf=${token}; Path=/; HttpOnly` };
      return sendJson(res, 200, tokenIn === "json" ? { csrfToken: token } : { ok: true }, set);
    }
    if (req.method !== "GET" && (!cookieOf(cookie, "ab_csrf") || req.headers["x-csrf-token"] !== cookieOf(cookie, "ab_csrf"))) {
      refusedForToken++;
      return sendJson(res, 403, { error: "csrf_invalid" });
    }
    // A new token at sign-in, as many apps do.
    const fresh = () => `ab_csrf=${randomBytes(16).toString("hex")}; Path=/; HttpOnly`;
    if (url === "/api/auth/signup" && req.method === "POST") {
      if (!body.name) return sendJson(res, 400, { error: "name" });
      const user = { id: `u_${users.length + 1}`, email: body.email!, password: body.password! };
      users.push(user);
      return sendJson(res, 201, { user: { id: user.id, email: user.email } });
    }
    if (url === "/api/auth/login" && req.method === "POST") {
      const user = users.find((u) => u.email === body.email && u.password === body.password);
      if (!user) return sendJson(res, 401, {});
      const sid = randomBytes(8).toString("hex");
      sessions.set(sid, user.id);
      res.writeHead(200, { "Content-Type": "application/json", "Set-Cookie": [`sid=${sid}; Path=/; HttpOnly`, fresh()] });
      return res.end(JSON.stringify({ user: { id: user.id } }));
    }
    if (url === "/api/notes" && req.method === "POST") {
      // The hole: no sign-in needed.
      const note = { id: `n_${notes.size + 1}`, ...(me ? { owner: me.id } : {}), text: body.text ?? "" };
      notes.set(note.id, note);
      return sendJson(res, 201, { note });
    }
    const one = /^\/api\/notes\/([^/]+)$/.exec(url);
    if (one) {
      const note = notes.get(one[1]!);
      if (!me) return sendJson(res, 401, {});
      if (!note || note.owner !== me.id) return sendJson(res, 404, {});
      if (req.method === "DELETE") notes.delete(note.id);
      return sendJson(res, 200, { note });
    }
    return sendJson(res, 404, {});
  });
  return { ...server, users, notes, refused: () => refusedForToken };
}

const config = (url: string, csrf = "    field: csrfToken") => `version: 1
app:
  url: ${url}/api
  ready: /health
actions:
  extra:
    - GET /auth/csrf
    - POST /notes
resources:
  notes:
    create: POST /notes
    body: { text: "{marker}" }
    routes:
      - GET /notes/{id}
      - DELETE /notes/{id}
auth:
  type: cookie
  login: POST /auth/login
  body: { email: "{email}", password: "{password}" }
  csrf:
    from: GET /auth/csrf
${csrf}
accounts:
  method: signup
  signup: POST /auth/signup
  signup_body: { name: sentinly, email: "{email}", password: "{password}" }
roles: [employer]
can_access_others: []
reset: "true"
`;

let app: Awaited<ReturnType<typeof startApp>> | undefined;
afterEach(async () => app?.close());

async function map(tokenIn: "json" | "cookie" = "json"): Promise<RunResult> {
  app = await startApp(tokenIn);
  const dir = tempDir({ "sentinly.yml": config(app.url, tokenIn === "json" ? "    field: csrfToken" : "    cookie: ab_csrf") });
  return runMainPass(loadConfig("sentinly.yml", dir, {}), new HttpClient(), { confirm: { yes: true }, runId: "x1" });
}

const main = (r: RunResult, action: string, role: string, target: string) => r.tries.find((t) => t.pass === "main" && t.action === action && t.role === role && t.target === target);

describe("an app behind a CSRF guard", () => {
  for (const tokenIn of ["json", "cookie"] as const) {
    it(`signs up, signs in and writes with a token from ${tokenIn === "json" ? "a JSON field" : "a cookie"}, and the guard never refuses a request`, async () => {
      const r = await map(tokenIn);
      expect(app!.users).toHaveLength(2);
      expect(app!.refused()).toBe(0);
      // Records are made, though their ids come wrapped: { note: { id } }.
      expect(main(r, "GET /notes/{id}", "employer", "own")).toMatchObject({ status: 200, result: "allowed" });
      expect(main(r, "GET /notes/{id}", "employer", "other")).toMatchObject({ status: 404, result: "denied" });
    });
  }

  it("finds a write signed out shouldn't make, which the guard would hide without a token of its own", async () => {
    const r = await map();
    expect(main(r, "POST /notes", "anonymous", "none")).toMatchObject({ status: 201, result: "allowed" });
  });

  it("never tries the token route itself", async () => {
    const r = await map();
    expect(r.skipped).toContainEqual({ action: "GET /auth/csrf", reason: "Sentinly's own CSRF token action" });
  });

  it("doctor fetches a token, and says which route and header", async () => {
    app = await startApp();
    const dir = tempDir({ "sentinly.yml": config(app.url) });
    const report = await runDoctor({ cwd: dir, env: {}, confirm: { yes: true } });
    expect(report.checks.find((c) => c.name === "CSRF token can be fetched")).toMatchObject({ ok: true, detail: "GET /auth/csrf, sent back in X-CSRF-Token" });
    expect(report.checks.find((c) => c.name === "Every account can sign in")?.ok).toBe(true);
  });

  it("says plainly when the token route doesn't give one", async () => {
    app = await startApp();
    await expect(fetchCsrf(new HttpClient(), `${app.url}/api`, { from: "GET /auth/csrf", field: "token", header: "X-CSRF-Token" })).rejects.toThrow('GET /auth/csrf answered without a "token" field for the CSRF token');
  });
});

describe("CSRF and signup config", () => {
  const base = (accounts: string, extra = "") => `version: 1
app: { url: http://localhost:3000 }
auth:
  type: cookie
  login: POST /login
  body: { email: "{email}", password: "{password}" }
${extra}accounts:
${accounts}`;
  const signup = "  method: signup\n  signup: POST /signup\n  signup_body: { email: \"{email}\", password: \"{password}\" }\n";

  it("needs a field or a cookie for the token", () => {
    const text = base(signup, "  csrf: { from: GET /csrf }\n") + "roles: [user]\n";
    let problems: string[] = [];
    try {
      parseConfig(text, {});
    } catch (err) {
      problems = (err as ConfigError).problems;
    }
    expect(problems.join("; ")).toMatch(/set field .* or cookie/);
  });

  it("lets one role sign up with no set_role or admin, and asks for them with a second role", () => {
    expect(() => parseConfig(`${base(signup)}roles: [user]\n`, {})).not.toThrow();
    let problems: string[] = [];
    try {
      parseConfig(`${base(signup)}roles: [user, admin]\n`, {});
    } catch (err) {
      problems = (err as ConfigError).problems;
    }
    expect(problems.join("; ")).toMatch(/accounts\.set_role.*needed to give user, admin their role; or set signup_role/);
    expect(problems.join("; ")).toMatch(/accounts\.admin.*needed to give roles/);
  });

  it("reads an id one level down when the answer wraps it", () => {
    expect(readId({ job: { id: "j_1" } }, "id")).toBe("j_1");
    expect(readId({ id: 7, job: { id: "j_1" } }, "id")).toBe(7);
    expect(readId({ data: { uuid: "x" } }, "data.uuid")).toBe("x");
    expect(readId({ job: { id: "j_1" } }, "uuid")).toBeUndefined();
  });

  it("merges cookies, the later one winning", () => {
    expect(mergeCookies("a=1; ab_csrf=old", "ab_csrf=new; sid=2")).toBe("a=1; ab_csrf=new; sid=2");
  });
});

describe("loading a config that isn't ready", () => {
  it("names every blank left, before anything else", () => {
    const dir = tempDir({ "sentinly.yml": 'version: 1\napp: { url: "<FILL IN: the address>" }\naccounts:\n  password: "${NOT_SET}"\n' });
    let err: ConfigError | undefined;
    try {
      loadConfig("sentinly.yml", dir, {});
    } catch (e) {
      err = e as ConfigError;
    }
    expect(err?.message).toBe("1 blank is left in sentinly.yml. Fill it in, then run sentinly doctor:");
    expect(err?.problems).toEqual(['line 2: app: { url: "<FILL IN: the address>" }']);
  });

  it("names the environment variables that aren't set", () => {
    expect(() => parseConfig('version: 1\napp: { url: "${APP_URL}" }\npassword: "${PW_B}${PW_A}"\n', {})).toThrow("The config uses environment variables that aren't set: APP_URL, PW_A, PW_B");
  });
});
