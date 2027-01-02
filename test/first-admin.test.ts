// Apps nobody can sign up to by themselves: the first account is the admin, who makes the others.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { usernameOf } from "../src/auth/test-email.js";
import { formatContribute, runContribute } from "../src/commands/contribute.js";
import { canRun, formatAuto, runAuto } from "../src/commands/auto.js";
import { ConfigError, loadConfig, parseConfig } from "../src/config/load.js";
import { canReadDatabases } from "../src/copy/database.js";
import { builtInPasswords, firstSettings, peopleOf } from "../src/copy/people.js";
import { findApi } from "../src/copy/project.js";
import { redact } from "../src/secrets.js";
import { untriedIn } from "../src/contribute/unsure.js";
import { clone } from "./clone.js";
import { tempDir } from "./helpers.js";
import { smallApp } from "./small-app.js";

const START = `
import { app, server, signIn } from "./router.js";
const users = [], notes = [];
const add = (who, role) => { const u = { id: users.length + 1, ...who, role }; users.push(u); return u; };
const shown = (u) => ({ id: u.id, username: u.username, role: u.role });
const taken = (name) => users.some((u) => u.username === name);
const staff = (req, res) => (req.user ? req.user.role === "admin" || (res.json(403, { error: "Admins only" }), false) : (res.json(401, { error: "Sign in first" }), false));
app.get("/health", (req, res) => res.json(200, { ok: true }));
`;
const LOGIN = `
app.post("/auth/login", (req, res) => {
  const { username, password } = req.body;
  const user = users.find((u) => u.username === username && u.password === password);
  if (!user) return res.json(401, { error: "Wrong username or password" });
  signIn(res, user);
  res.json(200, { user: shown(user) });
});
`;
const SETUP = `
app.post("/auth/setup", (req, res) => {
  if (users.length) return res.json(403, { error: "Already set up" });
  const { username, password } = req.body;
  if (!username || String(password).length < 8) return res.json(400, { error: "username and a longer password are needed" });
  res.json(201, { user: shown(add({ username, password }, "admin")) });
});
`;
const PEOPLE = (check = "if (!staff(req, res)) return;", path = "/people") => `
app.post("${path}", (req, res) => {
  ${check}
  const { username, password, role } = req.body;
  if (!username || !password || !role) return res.json(400, { error: "username, password and role are needed" });
  if (!["admin", "reader"].includes(role)) return res.json(400, { error: "role is admin or reader" });
  if (taken(username)) return res.json(409, { error: "taken" });
  res.json(201, shown(add({ username, password }, role)));
});
`;
/** HOLE, when it isn't safe: anyone signed in can read anyone's note. */
const NOTES = (safe = false) => `
app.get("/notes", (req, res) => (req.user ? res.json(200, notes.filter((n) => n.owner === req.user.id)) : res.json(401, {})));
app.post("/notes", (req, res) => {
  if (!req.user) return res.json(401, {});
  const note = { id: notes.length + 1, title: String(req.body.title ?? ""), owner: req.user.id };
  notes.push(note);
  res.json(201, note);
});
app.get("/notes/:id", (req, res) => {
  const note = notes.find((n) => n.id === Number(req.params.id));
  if (!req.user) return res.json(401, {});
  return note && (${safe ? "note.owner === req.user.id" : "true"} || req.user.role === "admin") ? res.json(200, note) : res.json(404, {});
});
`;
const END = "server.listen(process.env.PORT ?? 3000);\n";

const files = (dir: string, at = ""): string[] => readdirSync(join(dir, at)).flatMap((n) => (n === "node_modules" ? [] : statSync(join(dir, at, n)).isDirectory() ? files(dir, join(at, n)) : [join(at, n)]));
async function first(main: string, more: Record<string, string> = {}) {
  const dir = smallApp(main, more);
  const said: string[] = [];
  const out = await runAuto({ cwd: dir, env: {}, yes: true, log: (l) => said.push(l), detail: (l) => said.push(l) });
  const config = parse(readFileSync(join(dir, "sentinly.yml"), "utf8")) as Record<string, any>;
  const red = [...new Set(out.map!.written.lock.entries.filter((e) => e.colour === "red").map((e) => `${e.role} ${e.action}`))].sort();
  return { dir, out, config, red, said };
}

describe("an app whose first account is the admin", () => {
  it("is set up, its admin makes two of each kind, and the hole is found", async () => {
    const { dir, config, red, out, said } = await first(START + SETUP + LOGIN + PEOPLE() + NOTES() + END);
    expect(config.accounts.signup).toBe("POST /people");
    expect(config.accounts.first_admin).toEqual({ create: "POST /auth/setup", body: { username: expect.stringMatching(/^\{/), password: "{password}" } });
    expect(config.accounts.signup_body.role).toBe("{role}");
    expect(config.roles.sort()).toEqual(["admin", "reader"]);
    expect(config.can_access_others).toEqual(["admin"]);
    expect(red).toEqual(["reader GET /notes/{id}"]);
    expect(said.join("\n")).toMatch(/Made the first account, an admin, which made a test user with POST \/people/);

    // The same again, and nothing of the admin's is kept anywhere.
    const again = await runAuto({ cwd: dir, env: {} });
    expect(again).toMatchObject({ kind: "check", exit: 0 });
    const kept = files(dir).filter((f) => f.startsWith("sentinly")).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
    expect(kept).not.toMatch(/Sn-[\w-]{18}/);
    expect(formatAuto(out)).not.toMatch(/Sn-[\w-]{18}/);
  });

  it("finds nothing when it's safe, and says who else may make accounts when it isn't only the admin", async () => {
    const safe = await first(START + SETUP + LOGIN + PEOPLE() + NOTES(true) + END);
    expect(safe.red).toEqual([]);
    const open = await first(START + SETUP + LOGIN + PEOPLE('if (!req.user) return res.json(401, { error: "Sign in first" });') + NOTES(true) + END);
    const entries = open.out.map!.written.lock.entries.filter((e) => e.action === "POST /people" && e.pass === "main");
    expect(entries.find((e) => e.role === "reader")?.result).toBe("allowed");
    expect(entries.find((e) => e.role === "anonymous")?.result).toBe("denied");
    expect(safe.out.map!.written.lock.entries.find((e) => e.action === "POST /people" && e.pass === "main" && e.role === "reader")?.result).toBe("denied");
  });

  it("works with a sign-up that only takes the first one", async () => {
    const register = `
app.post("/auth/register", (req, res) => {
  if (users.length && req.user?.role !== "admin") return res.json(403, { error: "Admin only" });
  const { username, password, role } = req.body;
  if (!username || !password) return res.json(400, { error: "username and password are needed" });
  res.json(201, { user: shown(add({ username, password }, users.length && role !== "admin" ? "user" : "admin")) });
});
`;
    const { config, red } = await first(START + register + LOGIN + NOTES() + END);
    expect(config.accounts.signup).toBe("POST /auth/register");
    expect(config.accounts.first_admin.create).toBe("POST /auth/register");
    expect(red).toEqual(["user GET /notes/{id}"]);
  });

  it("works with one the app makes from its settings, and only then gives it some", async () => {
    const seed = `
if (!process.env.FIRST_ADMIN_USERNAME || String(process.env.FIRST_ADMIN_PASSWORD).length < 12) throw new Error("Set FIRST_ADMIN_USERNAME and FIRST_ADMIN_PASSWORD");
add({ username: process.env.FIRST_ADMIN_USERNAME, password: process.env.FIRST_ADMIN_PASSWORD }, "admin");
`;
    const { config, red, dir } = await first(START + seed + LOGIN + PEOPLE() + NOTES() + END);
    expect(config.accounts.first_admin).toEqual({ settings: { FIRST_ADMIN_USERNAME: "{username}", FIRST_ADMIN_PASSWORD: "{password}" } });
    expect(red).toEqual(["reader GET /notes/{id}"]);
    expect(readFileSync(join(dir, "sentinly.yml"), "utf8")).not.toMatch(/Sn-|Sentinly-[0-9a-f]{16}/);

    // A sign-up that's closed unless it's turned on: it's tried as the app is first.
    const closed = `app.post("/auth/register", (req, res) => { const { username, password } = req.body; if (!username || !password) return res.json(400, {}); res.json(403, { error: "Registration is off" }); });\n`;
    const optional = `if (process.env.ADMIN_USERNAME) add({ username: process.env.ADMIN_USERNAME, password: process.env.ADMIN_PASSWORD }, "admin");\n`;
    const two = await first(START + optional + closed + LOGIN + PEOPLE() + NOTES() + END);
    expect(two.config.accounts.first_admin).toEqual({ settings: { ADMIN_USERNAME: "{username}", ADMIN_PASSWORD: "{password}" } });
    expect(two.said.filter((l) => /^Trying: /.test(l))).toEqual(["Trying: npm run dev", "Trying: npm run dev, with a made-up first admin in ADMIN_USERNAME and ADMIN_PASSWORD"]);
    expect(two.red).toEqual(["reader GET /notes/{id}"]);
  });

  it.skipIf(!canReadDatabases())("works with one the app comes with, and the word admin is still said", async () => {
    const seed = `
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
const hashPassword = (p) => createHash("sha256").update(p).digest("hex");
const db = new DatabaseSync("app.db");
db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, password TEXT, role TEXT)");
db.prepare("INSERT INTO users (username, password, role) VALUES ('boss', ?, 'admin')").run(hashPassword("admin"));
add({ username: "boss", password: "admin" }, "admin");
`;
    const { config, red, out } = await first(START + seed + LOGIN + PEOPLE() + NOTES() + END);
    expect(config.accounts.first_admin).toEqual({ built_in: { name: "boss", password: "admin" } });
    expect(red).toEqual(["reader GET /notes/{id}"]);
    expect(out.map!.result.accounts.map((a) => a.label)).toContain("admin 1");
    expect(redact("signed in as admin")).toBe("signed in as admin");
  });

  it("isn't needed when anybody can make an account with POST /users", async () => {
    const users = `app.post("/users", (req, res) => { const { username, password } = req.body; if (!username || !password) return res.json(400, { error: "username and password are needed" }); res.json(201, shown(add({ username, password }, "user"))); });\n`;
    const { config, red } = await first(START + users + LOGIN + NOTES() + END);
    expect(config.accounts.signup).toBe("POST /users");
    expect(config.accounts).not.toHaveProperty("first_admin");
    expect(red).toEqual(["user GET /notes/{id}"]);
  });

  it("knows the fields by other names, and never makes everybody an admin by a flag", async () => {
    const team = `
app.post("/rede/pessoas", (req, res) => {
  if (!staff(req, res)) return;
  const { nome, usuario, senha, is_admin } = req.body;
  if (!nome || !usuario || !senha) return res.json(400, { error: "Informe nome, usuario e senha" });
  const u = add({ username: usuario, password: senha }, is_admin ? "admin" : "membro");
  res.json(200, { ok: true, pessoa: { id: u.id, usuario: u.username } });
});
`;
    const { config, red } = await first(START + SETUP + LOGIN + team + NOTES() + END);
    expect(config.accounts.signup).toBe("POST /rede/pessoas");
    expect(config.accounts.signup_body).toMatchObject({ senha: "{password}" });
    expect(config.accounts.signup_body.is_admin ?? false).toBe(false);
    expect(config.accounts.user_id_field).toBe("pessoa.id");
    expect(config.roles_not_tried).toContain("admin");
    expect(red).toHaveLength(1);
  });

  it("uses the token when what the cookie does is guarded another way, and the cookie otherwise", async () => {
    const login = (token: string) => `
app.post("/auth/login", (req, res) => {
  const user = users.find((u) => u.username === req.body.username && u.password === req.body.password);
  if (!user) return res.json(401, { error: "Wrong username or password" });
  signIn(res, user);
  res.json(200, { user: shown(user), token: ${token} });
});
`;
    // A cookie's writes need a token from inside the session, which nothing hands out.
    const guard = `
const bearer = (req) => users.find((u) => "token-for-somebody-" + u.id === String(req.headers.authorization ?? "").replace("Bearer ", ""));
const guarded = (req, res) => (bearer(req) ? ((req.user = bearer(req)), true) : !req.user || req.headers["x-csrf-token"] === "only-the-page-knows" || (res.json(403, { error: "Invalid CSRF token" }), false));
`;
    const notes = NOTES().replaceAll("(req, res) => {\n", "(req, res) => {\n  if (!guarded(req, res)) return;\n").replace("(req, res) => (req.user", "(req, res) => ((req.user ??= bearer(req))");
    const people = PEOPLE("if (!guarded(req, res) || !staff(req, res)) return;");
    const token = await first(START + guard + SETUP + login('"token-for-somebody-" + user.id') + people + notes + END);
    expect(token.config.auth).toMatchObject({ type: "token", token_field: "token" });
    expect(token.red).toContain("reader GET /notes/{id}");
    // The token opens nothing here, so the cookie is what counts.
    const cookie = await first(START + SETUP + login('"a-long-token-nobody-reads"') + PEOPLE() + NOTES() + 'const header = "x-csrf-token";\n' + END);
    expect(cookie.config.auth.type).toBe("cookie");
  });

  it("says what stopped it when the first account can't make any", async () => {
    const dir = smallApp(START + SETUP + LOGIN + PEOPLE('return res.json(403, { error: "Use the desktop app" });') + NOTES() + END);
    await expect(runAuto({ cwd: dir, env: {} })).rejects.toThrow(/making an account as the first admin with POST \/people answered 403 .*Use the desktop app/);
    expect(existsSync(join(dir, "sentinly.yml"))).toBe(false);
  });
});

describe("what the code says about the first account", () => {
  const read = (code: string) => {
    const p = findApi(smallApp(START + LOGIN + code + END))!;
    const all = peopleOf(p);
    return { setup: all.setup.map((r) => r.path), add: all.add.map((r) => r.path) };
  };
  it("tells a setup from other things that take a password", () => {
    const takes = (path: string, fields: string) => `app.post("${path}", (req, res) => { const { ${fields} } = req.body; res.json(200, {}); });\n`;
    expect(read(takes("/setup", "username, password") + takes("/2fa/setup", "username, password") + takes("/setup-database", "host, password") + takes("/reset-password", "email, password") + takes("/smtp/test", "username, password"))).toEqual({ setup: ["/setup"], add: [] });
    expect(read(takes("/initialize", "email, password") + takes("/admin/users", "email, password, role"))).toEqual({ setup: ["/initialize"], add: ["/admin/users"] });
    // One shared password is nobody's account.
    expect(read(takes("/setup", "password"))).toEqual({ setup: [], add: [] });
  });
  it("reads the settings and the built-in passwords", () => {
    expect(firstSettings("env.INITIAL_ADMIN_EMAIL env.INITIAL_ADMIN_PASSWORD")?.values).toEqual({ INITIAL_ADMIN_EMAIL: "{email}", INITIAL_ADMIN_PASSWORD: "{password}" });
    expect(firstSettings("env.SMTP_USER env.SMTP_PASSWORD env.ADMIN_PASSWORD env.DB_ROOT_PASSWORD")).toBeUndefined();
    expect(builtInPasswords('bcrypt.hashSync("admin", 10); createHash("sha256"); hash("argon2id"); bcrypt.hash(password, 10)')).toEqual(["admin"]);
  });
  it("is enough to know before anything runs", () => {
    expect(canRun(smallApp(START + SETUP + LOGIN + PEOPLE() + END))).toMatchObject({ firebase: false });
    expect(() => canRun(smallApp(START + LOGIN + NOTES() + END))).toThrow(/no sign-up route .* nor one where an admin makes accounts/);
  });
});

describe("accounts.first_admin", () => {
  const yml = (more: string, start = "start: { command: npm start }\n") => `version: 1\napp: { url: http://localhost:3000 }\n${start}auth: { type: cookie, login: POST /login, body: { username: "{username}", password: "{password}" } }\nroles: [user]\naccounts:\n  method: signup\n  signup: POST /users\n  signup_body: { username: "{username}", password: "{password}" }\n  first_admin: ${more}\n`;
  it("needs a copy, and exactly one way", () => {
    expect(parseConfig(yml("{ create: POST /setup, body: {} }"), {}).accounts).toMatchObject({ first_admin: { create: "POST /setup" } });
    const problems = (text: string) => {
      try {
        parseConfig(text, {});
        return "";
      } catch (err) {
        return (err as ConfigError).problems.join("\n");
      }
    };
    expect(problems(yml("{ create: POST /setup }", ""))).toMatch(/only works with start/);
    expect(problems(yml("{}"))).toMatch(/one of create, settings or built_in/);
    expect(problems(yml("{ create: POST /setup, settings: { ADMIN_PASSWORD: x } }"))).toMatch(/one of create, settings or built_in/);
  });
  it("is never used on an app that's already running", () => {
    const dir = smallApp("");
    writeFileSync(join(dir, "sentinly.yml"), yml("{ create: POST /setup }"));
    expect(() => loadConfig("sentinly.yml", dir, { SENTINLY_URL: "http://localhost:4000" })).toThrow(/first_admin/);
  });
  it("a name that isn't an address is a username already", () => {
    expect(usernameOf("admin")).toBe("admin");
    expect(usernameOf("a@example.com")).toMatch(/^sn[0-9a-f]{10}$/);
  });
});

describe("what made the first account, in somebody else's project", () => {
  const REGISTER = `
app.post("/auth/register", (req, res) => {
  if (users.length && req.user?.role !== "admin") return res.json(403, { error: "Admin only" });
  const { username, password, role } = req.body;
  if (!username || !password) return res.json(400, { error: "username and password are needed" });
  res.json(201, { user: shown(add({ username, password }, users.length && role !== "admin" ? "user" : "admin")) });
});
`;
  /** Anybody can sign up, and there's a page for the owner that was never used. */
  const JOIN = `app.post("/auth/signup", (req, res) => { const { username, password } = req.body; if (!username || !password) return res.json(400, {}); if (taken(username)) return res.json(409, {}); res.json(201, { user: shown(add({ username, password }, "reader")) }); });\n`;
  const contribute = async (main: string) => runContribute({ cwd: clone(smallApp(main)), home: tempDir(), withoutDocker: true, yes: true });
  it.each([
    ["a setup page", SETUP + LOGIN + PEOPLE()],
    ["a setup page that answers 409 once it's done", SETUP.replace("res.json(403", "res.json(409") + LOGIN + PEOPLE()],
    ["the first sign-up", REGISTER + LOGIN],
    ["a setup page nobody needed", SETUP + LOGIN + JOIN],
  ])("isn't something to be unsure about when it refuses everybody after that: %s", async (_name, routes) => {
    const o = await contribute(START + routes + NOTES(true) + END);
    expect(o.untried).toEqual([]);
    expect(formatContribute(o)).toContain("No holes found");
  }, 120_000);

  it("is, when it isn't clear that's why, and when it's another one that refuses everybody", () => {
    const t = (over: object) => ({ action: "POST /auth/setup", role: "reader", target: "none", pass: "main", status: 403, result: "denied", ...over });
    const both = (over: object = {}) => [t(over), t({ role: "anonymous", ...over })];
    const untried = (first: Parameters<typeof untriedIn>[1], tries: object[]) => untriedIn({ skipped: [], tries } as unknown as Parameters<typeof untriedIn>[0], first).map((u) => u.action);
    const [made, page] = [{ made: "POST /auth/setup", pages: [] }, { pages: ["POST /setup"] }];
    expect(untried(made, both())).toEqual([]);
    expect(untried(page, both())).toEqual([]);
    expect(untried(undefined, both())).toEqual(["POST /auth/setup"]);
    // What it was sent may have been wrong.
    expect(untried(page, both({ status: 400, result: "rejected" }))).toHaveLength(1);
    // And signed out it was never asked, or it broke.
    expect(untried(made, [t({})])).toHaveLength(1);
    expect(untried(made, [t({}), t({ role: "anonymous", status: 500, result: "error" })])).toHaveLength(1);
    expect(untried(made, both({ action: "POST /people" }))).toEqual(["POST /people"]);
  });
});
