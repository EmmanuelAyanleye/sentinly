// Apps Sentinly can't test, and the reason it gives: from the code alone, before anything runs.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AutoError, canRun, CantStartError, runAuto } from "../src/commands/auto.js";
import { tempDir } from "./helpers.js";

const PACKAGE = JSON.stringify({ name: "app", dependencies: { express: "^5.0.0" }, scripts: { start: "node server.js" } });
const H = "(req, res) => res.json({})";
const APP = `const express = require("express");\nconst app = express();\n`;
const NOTES = `app.get("/notes", ${H});\napp.post("/notes", ${H});\napp.delete("/notes/:id", ${H});\n`;
const app = (code: string, more: Record<string, string> = {}) => tempDir({ "package.json": PACKAGE, "server.js": `${APP}${code}app.listen(3000);\n`, ...more });

/** What's said about it. The one command says the same as contribute, and starts nothing. */
async function why(dir: string): Promise<string> {
  let said = "";
  try {
    canRun(dir);
  } catch (err) {
    expect(err).toBeInstanceOf(AutoError);
    said = (err as Error).message;
  }
  if (said) {
    const log: string[] = [];
    await expect(runAuto({ cwd: dir, env: {}, log: (l) => log.push(l) })).rejects.toThrow(said);
    expect(log.join("\n")).not.toContain("Starting");
    expect(existsSync(join(dir, "sentinly.yml"))).toBe(false);
  }
  return said;
}

describe("an app with no accounts", () => {
  it("is said to have none", async () => {
    expect(await why(app(NOTES))).toContain("This app has no accounts");
    // Another service's words, and what's only in a comment, aren't accounts.
    expect(await why(app(`${NOTES}// TODO: add a login with sessions\nmail.run("LIST", { user_id: "me" });\n`))).toContain("This app has no accounts");
  });
  it.each([
    ["a token is read", 'app.use((req, res, next) => { req.who = find(req.headers["authorization"]); next(); });\n'],
    ["records have an owner", "const mine = (rows, me) => rows.filter((r) => r.user_id === me);\n"],
    ["a password is hashed", 'const { hash } = require("bcrypt");\n'],
  ])("isn't said when %s", async (_name, code) => {
    const said = canSay(app(code + NOTES));
    expect(said).not.toContain("has no accounts");
    expect(said).toContain("no sign-in route was found");
  });
});
const canSay = (dir: string) => {
  try {
    canRun(dir);
    return "";
  } catch (err) {
    return (err as Error).message;
  }
};

describe("one password for everybody", () => {
  it("is said, from the handler or the schema it names", async () => {
    const shared = /one password that everybody shares: POST \/login asks for a password and not for who it is/;
    expect(await why(app(`${NOTES}app.post("/login", (req, res) => { const { password } = req.body; if (password !== process.env.APP_PASS) return res.sendStatus(401); res.json({}); });\n`))).toMatch(shared);
    expect(await why(app(`${NOTES}const loginBody = z.object({ password: z.string().min(1) });\napp.post("/login", (request, response) => { const body = loginBody.parse(request.body); response.json(check(body.password)); });\n`))).toMatch(shared);
  });
  it("isn't said when it asks who it is too, or may", () => {
    for (const fields of ["email, password", "username, password", "phone, password", "account, password"]) {
      expect(canSay(app(`${NOTES}app.post("/login", (req, res) => { const { ${fields} } = req.body; res.json({}); });\n`))).toContain("no sign-up route was found");
    }
    expect(canSay(app(`${NOTES}app.post("/login", auth.login);\n`))).toContain("no sign-up route was found");
  });
});

describe("accounts that are somewhere else", () => {
  const ROUTES = `${NOTES}app.get("/auth/google", ${H});\napp.get("/auth/google/callback", ${H});\n`;
  it.each([
    ["Google", ROUTES],
    ["GitHub", `const { Strategy } = require("passport-github2");\n${NOTES}`],
    ["Clerk", `const { requireAuth } = require("@clerk/express");\n${NOTES}`],
    ["Auth0", `const { auth } = require("express-oauth2-jwt-bearer");\n${NOTES}`],
    ["Firebase", `app.use(async (req, res, next) => { req.user = await admin.auth().verifyIdToken(req.headers.authorization); next(); });\n${NOTES}`],
  ])("are never made or used: %s", async (who, code) => {
    const said = await why(app(code));
    expect(said).toMatch(new RegExp(`only signs people in through ${who} \\(server\\.js line \\d+\\)`));
    expect(said).toContain("never makes or uses real accounts or keys");
  });
  it("don't matter when there's a password too", () => {
    const own = `app.post("/signup", (req, res) => { const { email, password } = req.body; res.json({}); });\napp.post("/login", (req, res) => { const { email, password } = req.body; res.json({}); });\n`;
    expect(canRun(app(ROUTES + own))).toEqual({ folder: ".", firebase: false });
    expect(canRun(app(`const { requireAuth } = require("@clerk/express");\n${NOTES}${own}`))).toEqual({ folder: ".", firebase: false });
  });
  it("aren't taken from a route that's only called that", () => {
    expect(canSay(app(`${NOTES}app.get("/integrations/google", ${H});\napp.get("/apple", ${H});\nconst s = session();\n`))).toContain("no sign-in route was found");
  });
  it("say which library answers sign-in, when it's one", async () => {
    expect(await why(app(`${NOTES}const { betterAuth } = require("better-auth");\n`))).toMatch(/leaves signing in to better-auth \(server\.js line \d+\)/);
  });
});

describe("other kinds of app", () => {
  const events = (n: number) => `const io = new (require("socket.io").Server)();\nio.on("connection", (socket) => {\n${Array.from({ length: n }, (_, i) => `  socket.on("thing${i}", () => {});`).join("\n")}\n  socket.on("disconnect", () => {});\n});\n`;
  it("says when most of it is on WebSockets", async () => {
    expect(await why(app(`app.get("/up", ${H});\n${events(12)}`))).toContain("listens to 12 kinds of messages, and has 1 HTTP route, none of which signs anybody in");
    expect(canSay(app(`app.get("/up", ${H});\nconst s = session();\n${events(12).replace("socket.io", "chat-bot")}`))).toContain("no sign-in route was found");
    // A few messages beside an API with accounts of its own say nothing.
    expect(canSay(app(`${NOTES}const s = session();\n${events(3)}`))).toContain("no sign-in route was found");
  });

  it("says when it only starts as a desktop app, and how to go on", async () => {
    const own = `app.post("/signup", (req, res) => { const { email, password } = req.body; res.json({}); });\napp.post("/login", (req, res) => { const { email, password } = req.body; res.json({}); });\n`;
    const pkg = (scripts: Record<string, string>) => ({ "package.json": JSON.stringify({ name: "app", dependencies: { express: "^5.0.0" }, scripts }) });
    const desktop = app(own, pkg({ start: "electron .", dev: 'concurrently "vite" "npm run window"', window: "electron ." }));
    expect(await why(desktop)).toMatch(/This is a desktop app.*in Electron.*--start "node server\.js"/);
    expect(() => canRun(desktop)).toThrow(CantStartError);
    expect(canRun(desktop, { start: "node server.js" })).toEqual({ folder: ".", firebase: false });
    // One way that's a plain server is enough.
    expect(canRun(app(own, pkg({ start: "node server.js", dev: "electron ." })))).toEqual({ folder: ".", firebase: false });
    expect(canRun(app(own, pkg({ start: "node electron-sync.js" })))).toEqual({ folder: ".", firebase: false });
  });

  it("says when the project is in another language, and only an example of it is Node.js", async () => {
    const example = { "examples/web/package.json": PACKAGE, "examples/web/server.js": `${APP}${NOTES}app.listen(3000);\n` };
    const said = await why(tempDir({ "go.mod": "module example.com/thing", "main.go": "package main", ...example }));
    expect(said).toMatch(/written in Go,.*only Node\.js server in it is an example, in examples\/web.*--folder examples\/web/);
    expect(await why(tempDir({ "Cargo.toml": "[package]", "src/main.rs": "fn main() {}" }))).toMatch(/written in Rust/);
    // A package.json at the top makes it a JavaScript project, whatever else is there.
    const mixed = await why(tempDir({ "package.json": PACKAGE, "server.js": "start();", "requirements.txt": "mkdocs", "go.mod": "module x" }));
    expect(mixed).toMatch(/couldn't find an API here/);
    expect(mixed).not.toMatch(/written in/);
    // With --folder, that example is what's asked for.
    expect(() => canRun(tempDir({ "go.mod": "module x", ...example }), { folder: "examples/web" })).toThrow("This app has no accounts");
  });

  it("looks at the project's own server before its examples", () => {
    const login = `app.post("/signup", (req, res) => { const { email, password } = req.body; res.json({}); });\napp.post("/login", (req, res) => { const { email, password } = req.body; res.json({}); });\n`;
    const dir = tempDir({ "package.json": "{}", "api/package.json": PACKAGE, "api/server.js": `${APP}${login}app.listen(3000);\n`, "examples/big/package.json": PACKAGE, "examples/big/server.js": `${APP}${login}${NOTES}app.listen(3000);\n` });
    expect(canRun(dir)).toEqual({ folder: "api", firebase: false });
  });
});
