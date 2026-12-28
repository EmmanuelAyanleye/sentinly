// What Sentinly says about an app it can't get going: the reason, not what surrounds it, and before
// anything runs when the code already shows it.
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canRun, runAuto } from "../src/commands/auto.js";
import { copyProject } from "../src/copy/copy.js";
import { findApi } from "../src/copy/project.js";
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
    expect(() => canRun(project({}, 'app.get("/notes", x);\n'))).toThrow(/no sign-in route/);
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
