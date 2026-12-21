import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runDoctor } from "../src/commands/doctor.js";
import { BLANK, detect, detectFramework, findBlanks, guessResources, InitError, readRoles, readRoutes, runInit } from "../src/commands/init.js";
import { parseConfig } from "../src/config/load.js";
import { tempDir } from "./helpers.js";

const EXPRESS = join(import.meta.dirname, "..", "demos", "express");

/** A copy of the Express demo's source, as a developer's project would have it. */
function expressProject(): string {
  const dir = tempDir();
  cpSync(join(EXPRESS, "src"), join(dir, "src"), { recursive: true });
  cpSync(join(EXPRESS, "package.json"), join(dir, "package.json"));
  return dir;
}

/** What a developer would type into each blank for the Express demo. */
function fillExpressBlanks(text: string, extra: { har: string; reset: string }): string {
  const value = (line: string, v: string) => line.replace(/: ".*"$/, `: ${v}`);
  const fill = (line: string): string => {
    if (!line.includes(BLANK)) return line;
    if (/^\s+body: .*one booking/.test(line)) return value(line, '{ date: "2027-01-10", seats: 2, note: "{marker}" }');
    if (/^\s+body: .*one comment/.test(line)) return value(line, '{ text: "{marker}" }');
    if (/^\s+update_body:/.test(line)) return value(line, "{ seats: 3 }");
    if (/^\s+har:/.test(line)) return value(line, JSON.stringify(extra.har));
    if (/^\s+pro_customer:/.test(line)) return value(line, "{ role: customer, plan: pro }");
    if (/^\s+create: .*makes a key/.test(line)) return value(line, "POST /api/keys");
    if (/^\s+body: .*key with this role/.test(line)) return value(line, "{ scope: read }");
    return line;
  };
  return text.split("\n").map(fill).join("\n").replace(/^# reset: .*$/m, `reset: ${extra.reset}`);
}

describe("reading the project", () => {
  it("spots the framework from the project's own files", () => {
    expect(detectFramework(tempDir({ "package.json": '{"dependencies":{"express":"5.0.0"}}' }))).toBe("express");
    expect(detectFramework(tempDir({ "requirements.txt": "fastapi==0.1\nuvicorn" }))).toBe("fastapi");
    expect(detectFramework(tempDir({ "requirements.txt": "Django>=5" }))).toBe("django");
    expect(detectFramework(tempDir({ "composer.json": '{"require":{"laravel/framework":"^11"}}' }))).toBe("laravel");
    expect(detectFramework(tempDir({ "package.json": '{"dependencies":{"@nestjs/core":"10"}}' }))).toBe("nestjs");
    expect(detectFramework(tempDir())).toBe("unknown");
  });

  it("reads Express-style routes and lists of role names", () => {
    const code = `app.get("/api/bookings/:id", h); router.post('/api/bookings/:bookingId/comments', h); app.delete(\`/api/x\`, h);
      const ROLES = ["customer", "staff", "admin"];`;
    expect(readRoutes(code)).toEqual([
      { method: "GET", path: "/api/bookings/{id}" },
      { method: "POST", path: "/api/bookings/{bookingId}/comments" },
      { method: "DELETE", path: "/api/x" },
    ]);
    expect(readRoles(code)).toEqual(["customer", "staff", "admin"]);
    expect(readRoles("role TEXT CHECK (role IN ('viewer', 'editor'))")).toEqual(["viewer", "editor"]);
  });

  it("guesses record types from a create route next to routes on one record, children under parents", () => {
    const routes = readRoutes(
      `app.post("/api/bookings"); app.get("/api/bookings/:id"); app.post("/api/bookings/:id/cancel");
       app.post("/api/bookings/:bookingId/comments"); app.get("/api/bookings/:bookingId/comments/:id"); app.post("/api/keys");`,
    );
    const guessed = guessResources(routes).map((r) => ({ name: r.name, parent: r.parent, routes: r.routes.map((x) => `${x.method} ${x.path}`) }));
    expect(guessed).toEqual([
      { name: "bookings", parent: undefined, routes: ["GET /api/bookings/{id}", "POST /api/bookings/{id}/cancel"] },
      { name: "comments", parent: "bookings", routes: ["GET /api/bookings/{bookingId}/comments/{id}"] },
    ]);
  });

  it("reads the Express demo: cookie sign-in, signup, set role, health, roles", () => {
    const d = detect(expressProject());
    expect(d).toMatchObject({
      framework: "express",
      url: "http://localhost:3000",
      ready: "/health",
      auth: "cookie",
      roles: ["customer", "staff", "admin"],
      login: { method: "POST", path: "/api/login" },
      signup: { method: "POST", path: "/api/signup" },
      setRole: { method: "PATCH", path: "/api/admin/users/{id}" },
    });
    expect(d.routes.length).toBe(29);
  });
});

describe("sentinly init", () => {
  it("writes sentinly.yml with guesses and clear blanks, and the sentinly/ folder", () => {
    const dir = expressProject();
    const outcome = runInit(dir, { roles: ["customer", "staff", "admin"], canAccessOthers: ["staff", "admin"], plans: ["pro_customer"], keys: ["readonly_key"] });
    const text = readFileSync(join(dir, "sentinly.yml"), "utf8");
    expect(existsSync(join(dir, "sentinly", ".gitignore"))).toBe(true);
    expect(text).toContain("type: cookie");
    expect(text).toContain('set_role: "PATCH /api/admin/users/{user_id}"');
    expect(text).toContain("roles: [customer, staff, admin, pro_customer, readonly_key]");
    expect(text).toContain("can_access_others: [staff, admin]");
    expect(text).toMatch(/comments:\n {4}parent: bookings/);
    // Blanks: the two create bodies, the edit body, the recording, the plan's body, and the key's action and body.
    expect(outcome.blanks).toHaveLength(7);
    expect(outcome.blanks.every((b) => b.includes(BLANK))).toBe(true);
    // The reset line is a hint in a comment, not a required blank.
    expect(outcome.blanks.some((b) => b.includes("reset"))).toBe(false);
  });

  it("parses once the blanks are filled", () => {
    const dir = expressProject();
    runInit(dir, { roles: ["customer", "staff", "admin"], canAccessOthers: ["staff", "admin"], plans: ["pro_customer"], keys: ["readonly_key"] });
    const filled = fillExpressBlanks(readFileSync(join(dir, "sentinly.yml"), "utf8"), { har: "./rec.har", reset: "npm run reset" });
    expect(findBlanks(filled)).toEqual([]);
    const cfg = parseConfig(filled, { SENTINLY_ADMIN_EMAIL: "a@t", SENTINLY_ADMIN_PASSWORD: "p" });
    expect(cfg.resources.bookings?.update_body).toEqual({ seats: 3 });
    expect(cfg.resources.comments?.parent).toBe("bookings");
    expect(cfg.accounts.method === "signup" && cfg.accounts.role_bodies.pro_customer).toEqual({ role: "customer", plan: "pro" });
    expect(cfg.api_keys.readonly_key).toMatchObject({ of: "customer", create: "POST /api/keys" });
  });

  it("leaves can_access_others out when it wasn't answered, so cross-record tries need review", () => {
    const dir = expressProject();
    runInit(dir, { roles: ["customer", "staff", "admin"], plans: ["pro_customer"], keys: ["readonly_key"] });
    const text = readFileSync(join(dir, "sentinly.yml"), "utf8");
    expect(text).not.toMatch(/^can_access_others:/m);
    expect(text).toContain("# can_access_others: [staff, admin]");
    const filled = fillExpressBlanks(text, { har: "./rec.har", reset: "npm run reset" });
    expect(parseConfig(filled, { SENTINLY_ADMIN_EMAIL: "a@t", SENTINLY_ADMIN_PASSWORD: "p" }).can_access_others).toBeUndefined();
    // Answered with nothing, it's written as none.
    runInit(dir, { roles: ["customer", "admin"], canAccessOthers: [] }, { force: true });
    expect(readFileSync(join(dir, "sentinly.yml"), "utf8")).toMatch(/^can_access_others: \[\]/m);
  });

  it("refuses typed values that would change the YAML, and quotes the rest", () => {
    const dir = expressProject();
    for (const url of ["http://localhost:3000\nreset: rm -rf /tmp/zz", "http://localhost:3000/a: b", "localhost:3000"]) {
      expect(() => runInit(dir, { url })).toThrow(InitError);
    }
    for (const roles of [["a: b", "c"], ['"q"', "admin"], ["ok", "x\ny"]]) {
      expect(() => runInit(dir, { roles })).toThrow(InitError);
    }
    expect(() => runInit(dir, { roles: ["customer", "admin"], canAccessOthers: ["admin #x"] })).toThrow(InitError);
    expect(existsSync(join(dir, "sentinly.yml"))).toBe(false);
    runInit(dir, { url: "http://localhost:3000/#app" });
    expect(readFileSync(join(dir, "sentinly.yml"), "utf8")).toContain('url: "http://localhost:3000/#app"');
  });

  it("leaves out routes whose path is built at run time, listing them in a comment", () => {
    const dir = tempDir({ "package.json": '{"dependencies":{"express":"4"}}', "app.js": "app.get(`/api/${HOME}/x/:id`, h); app.get('/api/ok/:id', h);" });
    runInit(dir, {});
    const text = readFileSync(join(dir, "sentinly.yml"), "utf8");
    expect(text).toContain("#   GET /api/${HOME}/x/:id");
    expect(text).toContain("GET /api/ok/{id}");
    const values = text.split("\n").filter((l) => !l.trimStart().startsWith("#"));
    expect(values.join("\n")).not.toContain("${HOME}");
  });

  it("writes an OpenAPI source for FastAPI instead of routes", () => {
    const dir = tempDir({ "requirements.txt": "fastapi\n", "main.py": 'ROLES = ["customer", "admin"]' });
    runInit(dir, {});
    const text = readFileSync(join(dir, "sentinly.yml"), "utf8");
    expect(text).toContain("openapi: /openapi.json");
    expect(text).toContain('url: "http://localhost:8000"');
    expect(text).toContain("type: token");
  });

  it("never writes over an existing sentinly.yml without --force", () => {
    const dir = tempDir({ "sentinly.yml": "version: 1\n" });
    expect(() => runInit(dir, {})).toThrow(InitError);
    expect(readFileSync(join(dir, "sentinly.yml"), "utf8")).toBe("version: 1\n");
    runInit(dir, {}, { force: true });
    expect(readFileSync(join(dir, "sentinly.yml"), "utf8")).toContain("Written by sentinly init");
  });

  it("makes doctor list every blank left, by line", async () => {
    const dir = expressProject();
    runInit(dir, { roles: ["customer", "admin"] });
    const result = await runDoctor({ cwd: dir, env: {} });
    expect(result.ok).toBe(false);
    expect(result.checks[0]).toMatchObject({ name: "Every blank is filled in", ok: false });
    expect(result.checks[0]!.fix).toMatch(/^line \d+: /);
    writeFileSync(join(dir, "sentinly.yml"), "version: 1\n");
    expect((await runDoctor({ cwd: dir, env: {} })).checks[0]?.name).toBe("Config is valid");
  });
});

describe("init on an Express app like the first outside tester's", () => {
  /** A server/ folder with routers mounted under /api, a CSRF route, and one kind of account. */
  const project = () =>
    tempDir({
      "server/package.json": JSON.stringify({ dependencies: { express: "^5.0.0" } }),
      "server/src/config.ts": "export const config = z.object({ PORT: z.coerce.number().int().min(1).max(65_535).default(4000) })\n",
      "server/src/app.ts": "const api = express.Router()\napp.use('/api', api)\napp.use(securityHeaders, unknownRoute)\n",
      "server/src/csrf.ts": "export const route = (req, res) => res.json({ csrfToken: token })\nconst header = req.get('X-CSRF-Token')\n",
      "server/src/routes/auth.ts": [
        "const signupBody = z.object({ name: text('name', 80), company: text('company name', 80), email, password: newPassword })",
        "router.get('/auth/csrf', csrfRoute(config))",
        "router.post('/auth/signup', signupLimit, async (req, res) => {})",
        "router.post('/auth/login', async (req, res) => {})",
        "router.post('/auth/logout', (req, res) => {})",
        "router.get('/health', (req, res) => {})",
      ].join("\n"),
      "server/src/routes/jobs.ts": "router.post('/jobs', h)\nrouter.get('/jobs/:jobId', h)\nrouter.delete('/jobs/:jobId', h)\n",
    });

  it("reads the port, the /api mount, the CSRF guard and the signup fields from the code", async () => {
    const { readPort, readMountPrefix, readSignupFields, readCsrf } = await import("../src/commands/init.js");
    const d = detect(project());
    expect(d.url).toBe("http://localhost:4000/api");
    expect(d.csrf).toEqual({ from: "GET /auth/csrf", field: "csrfToken", header: "X-CSRF-Token" });
    expect(d.signupFields).toEqual(["name", "company", "email", "password"]);
    expect(readPort("server.listen(8080, () => {})")).toBe(8080);
    expect(readPort("const port = process.env.PORT ?? 5001")).toBe(5001);
    expect(readPort("no port here, only 2026")).toBeUndefined();
    expect(readMountPrefix("app.use('/api', api)\napp.use('/static', express.static('x'))")).toBeUndefined();
    expect(readMountPrefix("app.use('/api', (req, res, next) => next())")).toBeUndefined();
    expect(readMountPrefix("app.use('/api', api)", [{ method: "GET", path: "/api/jobs" }])).toBeUndefined();
    expect(readMountPrefix("app.use('/api', api)", [{ method: "GET", path: "/jobs" }])).toBe("/api");
    expect(readSignupFields("const registerSchema = z.object({ email: z.string().email(), password: z.string().min(8) })")).toEqual(["email", "password"]);
    expect(readCsrf("nothing", [{ method: "GET", path: "/csrf-token" }])).toEqual({ from: "GET /csrf-token", header: "X-CSRF-Token" });
  });

  it("writes one role that signs up, with the CSRF guard, and leaves no blank for either", () => {
    const dir = project();
    const outcome = runInit(dir, { roles: ["employer"], canAccessOthers: [] });
    const text = readFileSync(join(dir, "sentinly.yml"), "utf8");
    expect(text).toContain('url: "http://localhost:4000/api"');
    expect(text).toContain("  csrf:");
    expect(text).toContain("    from: GET /auth/csrf\n    field: csrfToken\n    header: X-CSRF-Token");
    expect(text).toContain("  method: signup                    # every test account signs up as employer");
    expect(text).toContain('  signup_body: { name: "sentinly", company: "sentinly", email: "{email}", password: "{password}" }');
    expect(text).not.toContain("set_role");
    expect(outcome.blanks.join(" ")).not.toMatch(/account|login|csrf/i);
  });

  it("says how to write over a config that's there, and wants lowercase role names", async () => {
    const { alreadyThere, checkAnswers } = await import("../src/commands/init.js");
    const { roleNameOf, STAFF_LIKE } = await import("../src/commands/init-cli.js");
    const dir = project();
    runInit(dir, { roles: ["employer"] });
    expect(() => runInit(dir, { roles: ["employer"] })).toThrow(alreadyThere("sentinly.yml"));
    expect(alreadyThere("sentinly.yml")).toContain("sentinly init --force");
    expect(["Employer", " Pro Customer ", "read.only"].map(roleNameOf)).toEqual(["employer", "pro_customer", "read_only"]);
    expect(() => checkAnswers({ roles: ["Employer"] })).toThrow(/lowercase/);
    expect(["employer", "applicant", "staff", "admin", "superuser"].filter((r) => STAFF_LIKE.test(r))).toEqual(["staff", "admin", "superuser"]);
  });
});
