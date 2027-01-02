// What Sentinly says about an app it can't get going: the reason, not what surrounds it, and before
// anything runs when the code already shows it.
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canRun, formatAuto, runAuto } from "../src/commands/auto.js";
import { copyProject } from "../src/copy/copy.js";
import { findApi } from "../src/copy/project.js";
import { filterSettings, settingsFor } from "../src/copy/settings.js";
import { isDownload } from "../src/contribute/docker.js";
import { mayUse22 } from "../src/contribute/source.js";
import { whatFailed } from "../src/said.js";
import { tempDir } from "./helpers.js";
import { ROUTER, smallApp, TASKS } from "./small-app.js";

const project = (pkg: object, server = 'app.post("/login", x);\napp.post("/signup", x);\napp.get("/notes", x);\n') => tempDir({ "package.json": JSON.stringify({ scripts: { start: "node server.js" }, ...pkg }), "server.js": server });

describe("why it stopped", () => {
  it("is the line with the reason, without the stack and what npm says around it", () => {
    expect(whatFailed("npm warn old\nnpm error code E404\nnpm error 404 Not Found: thing\n    at Error (x.js:1)\nnpm error A complete log of this run is in: /x\nbye")).toBe("npm error code E404\nnpm error 404 Not Found: thing");
    expect(whatFailed("> node server.js\n/app/config.js:3\n  throw new Error('no key')\n        ^\n\nError: API_KEY is required\n    at Object.<anonymous> (/app/config.js:3:9)\n    at async load (node:x:1:2)\n\nNode.js v24.1.0")).toBe("  throw new Error('no key')\nError: API_KEY is required");
    expect(whatFailed("one\ntwo")).toBe("one\ntwo");
  });

  it("is what the app that started lacked, over a second go that didn't start", async () => {
    // It starts without settings, and with stand-in ones it doesn't. Its sign-up never works.
    const main = TASKS("if (process.env.MAILER) throw new Error('bad mailer');").replace('if (!email || !name || String(password).length < 8)', "if (true)");
    const dir = smallApp(main, { ".env.example": "MAILER=\n" });
    await expect(runAuto({ cwd: dir, env: {}, yes: true })).rejects.toThrow(/sign/i);
    await expect(runAuto({ cwd: dir, env: {}, yes: true })).rejects.not.toThrow(/bad mailer|If it starts another way/);
  }, 120_000);
});

describe("before anything runs", () => {
  it("says when there's no way to sign up or in", () => {
    expect(() => canRun(project({}, 'app.post("/login", x);\napp.get("/notes", x);\n'))).toThrow(/no sign-up route/);
    expect(() => canRun(project({}, 'app.get("/notes", requireUser, x);\n'))).toThrow(/no sign-in route/);
    expect(canRun(project({}))).toEqual({ folder: ".", firebase: false });
  });

  it("says when only Bun or Deno can run it, and not when Node.js can too", () => {
    expect(() => canRun(project({ scripts: { dev: "bun run src/index.ts" } }))).toThrow(/runs Bun/);
    expect(canRun(project({ scripts: { dev: "bun run src/index.ts", start: "node server.js" } }))).toMatchObject({ firebase: false });
    // A command whose package isn't installed yet isn't a reason.
    expect(canRun(project({ scripts: { dev: "tsx watch server.js" } }))).toMatchObject({ firebase: false });
  });
});

describe("an app that lets you choose its database", () => {
  it("is tried with the file when it has a client for one", () => {
    expect(findApi(project({ dependencies: { express: "5", pg: "8" } }))!.serverDatabase).toBe("Postgres");
    expect(findApi(project({ dependencies: { express: "5", pg: "8", mysql2: "3", "better-sqlite3": "12" } }))!.serverDatabase).toBeUndefined();
    const prisma = project({ dependencies: { express: "5", "better-sqlite3": "12" } });
    mkdirSync(join(prisma, "prisma"));
    writeFileSync(join(prisma, "prisma", "schema.prisma"), 'datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\n');
    expect(findApi(prisma)!.serverDatabase).toBe("Postgres");
  });
});

describe("Vite in the same project", () => {
  it("gets a folder of its own to build its settings in, not the real one", () => {
    const dir = tempDir({ "package.json": "{}", "server.js": ROUTER, "node_modules/.vite-temp/left.mjs": "1", "node_modules/thing/index.js": "1" });
    const to = join(tempDir(), "copy");
    copyProject(dir, to);
    expect(readdirSync(join(to, "node_modules"))).toEqual(["thing"]);
    expect(lstatSync(join(to, "node_modules")).isSymbolicLink()).toBe(false);
  });
});

describe("an example of the settings", () => {
  it("gets a random value for a secret left empty, which a real .env doesn't", () => {
    const text = "JWT_SECRET=\nMAIL_FROM=\nJWT_SECRET_ROUNDS=\nPORT=4000\n";
    const made = filterSettings(text, true);
    expect(made.values.JWT_SECRET).toMatch(/^[0-9a-f]{64}$/);
    expect(made.values).toMatchObject({ MAIL_FROM: "", JWT_SECRET_ROUNDS: "", PORT: "4000" });
    expect(filterSettings(text).values.JWT_SECRET).toBe("");
    // Not names that change how Node.js or a shell works, or that say nothing.
    expect(settingsFor([filterSettings("NODE_OPTIONS=true\nEMPTY=\nLOG=debug\n")])).toEqual({ LOG: "debug" });
  });

  it("reaches an app that reads the environment and never loads the file", async () => {
    const dir = smallApp(TASKS('if (!process.env.JWT_SECRET) throw new Error("JWT_SECRET is needed");'), { ".env.example": "JWT_SECRET=\n" });
    const o = await runAuto({ cwd: dir, env: {}, yes: true });
    expect(o.map!.written.lock.entries.length).toBeGreaterThan(5);
  }, 60_000);
});

describe("signing in with a username", () => {
  it("works when signing up takes an email as well", async () => {
    const main = TASKS()
      .replace("const { email, password, name } = req.body;", "const { username: email, email: mail, password, name } = req.body;\n  if (!mail) return res.json(400, { error: 'email is needed' });")
      .replace("const { email, password } = req.body;", "const { username: email, password } = req.body;");
    expect(main).toContain("username: email, email: mail");
    expect(main).toContain("username: email, password }");
    const o = await runAuto({ cwd: smallApp(main), env: {}, yes: true });
    expect(o.map!.written.lock.entries.some((e) => e.role === "user" || e.role === "member")).toBe(true);
  }, 60_000);

  it("works when only a short one will do", async () => {
    const main = TASKS()
      .replace("const { email, password, name } = req.body;", "const { username: email, password, name } = req.body;\n  if (!/^[a-z0-9]{2,24}$/.test(email)) return res.json(400, { error: 'username must be 2 to 24 letters' });")
      .replace("const { email, password } = req.body;", "const { username: email, password } = req.body;");
    const dir = smallApp(main);
    const o = await runAuto({ cwd: dir, env: {}, yes: true });
    expect(o.map!.written.lock.entries.some((e) => e.colour === "red" && e.action === "DELETE /tasks/{id}")).toBe(true);
    expect(readFileSync(join(dir, "sentinly.yml"), "utf8")).toContain('username: "{username}"');
  }, 60_000);
});

describe("which Node.js the packages are installed with", () => {
  it("can be 22 after 24 didn't work, unless the project says no", () => {
    expect(mayUse22(project({}), ".")).toBe(true);
    expect(mayUse22(project({ engines: { node: ">=18" } }), ".")).toBe(true);
    expect(mayUse22(project({ engines: { node: ">=24" } }), ".")).toBe(false);
    // Nor when it's the internet that didn't work out.
    expect(["It wasn't done after 20 minutes, so it was stopped.", "npm error code ETIMEDOUT"].every(isDownload)).toBe(true);
    expect(isDownload('error: #error "C++20 or later required."')).toBe(false);
  });
});

describe("an app that limits how often it can be asked", () => {
  it("has that said, with how many tries it cost", async () => {
    const limit = 'let asked = 0;\nserver.prependListener("request", (req, res) => { if (++asked > 60) { res.writeHead(429); res.end("slow down"); res.end = res.writeHead = () => res; } });';
    const o = await runAuto({ cwd: smallApp(TASKS(limit)), env: {}, yes: true });
    expect(formatAuto(o)).toMatch(/limits how often it can be asked. It answered \d+ of \d+ tries with "too many requests"/);
  }, 120_000);
});
