// The one command, end to end on a small app with no config: `sentinly` and nothing else.
import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { SAMPLE_DAYS } from "../src/actions/sample-date.js";
import type { Schema } from "../src/actions/types.js";
import { runApprove } from "../src/commands/approve.js";
import { AutoError, formatAuto, runAuto } from "../src/commands/auto.js";
import { STAFF_LIKE } from "../src/commands/init.js";
import { ConfigError, loadConfig, parseConfig } from "../src/config/load.js";
import { fieldsFromHandler, handlersOf, typeInCode, valuesInCode } from "../src/copy/bodies.js";
import { recordTypes } from "../src/copy/explore.js";
import { findApi, rateLimitSettings } from "../src/copy/project.js";
import { markerField, valuesFor, workOut } from "../src/copy/values.js";
import { HttpClient } from "../src/http.js";
import { runMainPass } from "../src/run/engine.js";
import { smallApp, TASKS } from "./small-app.js";
import { startServer, tempDir } from "./helpers.js";

/** Every file outside sentinly/, with its size and time, to show nothing changed. */
const fingerprint = (dir: string, at = ""): string[] =>
  readdirSync(join(dir, at), { withFileTypes: true }).flatMap((e) => {
    const path = join(at, e.name);
    if (at === "" && (e.name === "sentinly" || e.name === "sentinly.yml")) return [];
    if (e.isDirectory()) return fingerprint(dir, path);
    const st = statSync(join(dir, path));
    return [`${path} ${st.size} ${st.mtimeMs}`];
  });

describe("sentinly, with nothing set up", () => {
  it("works the app out, finds its hole, touches nothing, and shows changes the next time", async () => {
    const dir = smallApp(TASKS());
    const before = fingerprint(dir);
    const said: string[] = [];
    const first = await runAuto({ cwd: dir, env: {}, log: (l) => said.push(l) });
    const config = parse(readFileSync(join(dir, "sentinly.yml"), "utf8")) as Record<string, any>;
    expect(config.roles).toEqual(["member"]);
    expect(config.start).toEqual({ command: "npm run dev", folder: "." });
    // Worked out by trying: priority is one of two words, hours a number.
    expect(config.resources.tasks.body).toMatchObject({ title: "{marker}", hours: 1 });
    expect(["low", "high"]).toContain(config.resources.tasks.body.priority);
    expect(config.accounts.signup_body).toEqual({ email: "{email}", password: "{password}", name: expect.any(String) });

    const red = first.map!.written.lock.entries.filter((e) => e.colour === "red");
    expect(new Set(red.map((e) => e.action))).toEqual(new Set(["DELETE /tasks/{id}"]));
    expect(first.map!.written.lock.app).toBe("http://localhost:3000");
    expect(formatAuto(first)).toContain("1 action looks risky");
    expect(first.map!.result.leftovers).toEqual([]);
    expect(fingerprint(dir)).toEqual(before);
    expect(existsSync(join(dir, "sentinly", "report.html"))).toBe(true);

    // The same command again: nothing changed, then a fix shows up as a change.
    const again = await runAuto({ cwd: dir, env: {} });
    expect(again).toMatchObject({ kind: "check", exit: 0 });
    const main = join(dir, "src/main.js");
    writeFileSync(main, readFileSync(main, "utf8").replace("if (at === -1)", "if (at === -1 || tasks[at].owner !== req.user.id)"));
    const fixed = await runAuto({ cwd: dir, env: {} });
    expect(fixed.exit).toBe(1);
    expect(fixed.check!.changes.map((c) => [c.entry.action, c.before?.colour, c.entry.colour])).toContainEqual(["DELETE /tasks/{id}", "red", "green"]);
  }, 30_000);

  it("keeps a sentinly.yml somebody started and never finished", async () => {
    const dir = smallApp(TASKS(), { "sentinly.yml": 'version: 1\napp: { url: "<FILL IN: x>" }\n' });
    await runAuto({ cwd: dir, env: {} });
    expect(readFileSync(join(dir, "sentinly/unfinished-sentinly.yml"), "utf8")).toContain("<FILL IN: x>");
  }, 30_000);

  it("uses stand-in settings when the app can't start without its .env, and remembers that", async () => {
    const dir = smallApp(
      TASKS('import { existsSync, readFileSync } from "node:fs"; if (!existsSync(".env")) { console.error("no .env"); process.exit(1); } if (readFileSync(".env", "utf8").includes("real-secret")) process.exit(1);'),
      { ".env": "JWT_SECRET=real-secret-value\n" },
    );
    await runAuto({ cwd: dir, env: {} });
    expect(loadConfig("sentinly.yml", dir, {}).config.start?.settings).toBe("stand-in");
    expect(readFileSync(join(dir, "sentinly.yml"), "utf8")).not.toContain("real-secret");
  }, 30_000);
});

describe("when it can't do it by itself", () => {
  const said = (files: Record<string, string>) => runAuto({ cwd: tempDir(files), env: {} }).then(() => "", (e: unknown) => (e instanceof AutoError ? e.message : `not an AutoError: ${String(e)}`));

  it("stops before starting anything when the database can't be thrown away", async () => {
    const message = await said({ "package.json": JSON.stringify({ dependencies: { express: "5", pg: "8" }, scripts: { dev: "node a.js" } }), "a.js": 'app.get("/x", h)' });
    expect(message).toContain("Your app keeps its data in Postgres");
    expect(message).toContain("Nothing was started or changed");
  });

  it("says so for a project it doesn't know, and points at the helper for one that has it", async () => {
    expect(await said({ "readme.md": "hi" })).toContain("couldn't find an API here");
    expect(await said({ "requirements.txt": "fastapi\n", "main.py": "app = FastAPI()" })).toContain("Sentinly has a FastAPI helper");
  });

  it("doesn't send a project without a server of its own to sentinly init", async () => {
    const page = { "index.html": "<h1>Hi</h1>" };
    for (const [files, about] of [
      [{ ...page, "firebase.json": '{ "database": { "rules": "database.rules.json" } }' }, "without Firestore rules in it"],
      // A script to build the site with isn't a server.
      [{ ...page, "firebase.json": '{ "storage": {} }', "scripts/build.py": "print(1)" }, "without Firestore rules in it"],
      [{ ...page, "firebase.json": '{ "functions": { "source": "functions" } }', "functions/package.json": '{"dependencies":{"firebase-functions":"6"}}' }, "Cloud Functions"],
      [page, "web pages without a server"],
      [{ ...page, "firebase.json": '{ "hosting": { "public": "." } }' }, "web pages without a server"],
      [{ ...page, "package.json": '{"dependencies":{"react":"19"},"devDependencies":{"vite":"7"}}', "src/main.jsx": "fetch('/api')" }, "web pages without a server"],
    ] as Array<[Record<string, string>, string]>) {
      const message = await said(files);
      expect(message).toContain(about);
      expect(message).not.toContain("sentinly init");
    }
    // Any sign of a server, and init may well help.
    for (const files of [
      { "readme.md": "hi" }, { ...page, "firebase.json": '{ "storage": {} }', "api/main.go": "package main" }, { ...page, "index.php": "<?php" },
      { ...page, "package.json": '{"dependencies":{"@hapi/hapi":"21"}}' }, { ...page, "server/package.json": '{"dependencies":{"express":"5"}}' },
      { ...page, "server.js": "http.createServer(answer).listen(3000)" }, { ...page, "firebase.json": '{ "storage": {} }', "package.json": '{"dependencies":{"next":"16"}}' },
      // SvelteKit's starter, and many Nuxt apps, list the framework under devDependencies.
      { "package.json": '{"devDependencies":{"@sveltejs/kit":"^2.0.0","vite":"7"}}', "src/app.html": "<div>%sveltekit.body%</div>", "src/routes/api/+server.ts": "export const GET = () => new Response('hi');" },
      { ...page, "package.json": '{"devDependencies":{"nuxt":"^4.0.0"}}', "server/api/hello.ts": "export default defineEventHandler(() => 'hi');" },
    ] as Array<Record<string, string>>) expect([files, await said(files)]).toEqual([files, expect.stringContaining("couldn't find an API here")]);
    expect(await said({ ...page, "go.mod": "module x" })).toMatch(/written in Go.*sentinly init/);
  });

  it("passes on what the app said, in words, when it won't start", async () => {
    const dir = smallApp(`${TASKS("", "")}\nconsole.error("PAYMENT_KEY is missing"); process.exit(1);`);
    const err = (await runAuto({ cwd: dir, env: {} }).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("PAYMENT_KEY is missing");
    expect(err.message).toContain("Nothing of yours was changed");
    expect(existsSync(join(dir, "sentinly.yml"))).toBe(false);
  }, 30_000);
});

describe("reading what a route expects", () => {
  it("finds the fields a handler takes, itself or through a function, and the values it compares them with", () => {
    const code = `
function check(input, opts) { if (typeof input.date !== "string") throw 1; return input.seats; }
app.post("/a", (req, res) => { const { text, rating = 1 } = req.body ?? {}; res.json(req.body.mood); });
app.post("/b/:id", (req, res) => { check(req.body, {}); if (!["read", "write"].includes(scope)) return; });
`;
    const h = handlersOf(new Map([["x.js", code]]));
    expect([...h.keys()]).toEqual(["POST /a", "POST /b/{id}"]);
    expect(fieldsFromHandler(h.get("POST /a")!, code).sort()).toEqual(["mood", "rating", "text"]);
    expect(fieldsFromHandler(h.get("POST /b/{id}")!, code).sort()).toEqual(["date", "seats"]);
    expect(valuesInCode("scope", h.get("POST /b/{id}")!, code)).toEqual(["read", "write"]);
    expect(valuesInCode("hours", 'if (typeof body.hours !== "number") throw 1', "")).toEqual([]);
    expect(typeInCode("hours", 'if (typeof body.hours !== "number") throw 1', "")).toBe("number");
    expect(typeInCode("seats", "!Number.isInteger(body.seats)", "")).toBe("integer");
    expect(valuesInCode("role", "", "role TEXT CHECK (role IN ('a', 'b'))")).toEqual(["a", "b"]);
  });

  it("changes the field a refusal names, and stops when the answer isn't about the body", async () => {
    const schema = { type: "object", properties: { size: {}, note: {}, when: {} }, required: ["size", "note", "when"] };
    let sent = 0;
    const got = await workOut(schema, { note: "{marker}" }, true, async (b) => {
      sent++;
      if (typeof b.size !== "number") return { status: 422, text: "size must be a number", json: undefined };
      return "when" in b ? { status: 400, text: '{"field":"when"}', json: undefined } : { status: 201, text: "", json: { id: 1 } };
    });
    expect(got).toMatchObject({ ok: true, body: { size: 1, note: "{marker}" } });
    expect(sent).toBeLessThan(6);
    let refused = 0;
    // "14 days ahead" names no field, and is about the one with a day in it.
    const days: string[] = [];
    const trip = { type: "object", properties: { title: { type: "string" }, place: { type: "string" }, seats: { type: "integer" }, starts: { type: "string", format: "date" } }, required: ["title", "place", "seats", "starts"] } as const;
    const took = await workOut(trip as unknown as Schema, {}, false, async (b) => {
      days.push(JSON.stringify(b));
      return b.starts === SAMPLE_DAYS[1] ? { status: 201, text: "", json: {} } : { status: 400, text: "Trips open 14 days ahead", json: undefined };
    });
    expect(took.ok).toBe(true);
    // Nothing but the day was changed on the way.
    expect(days.map((d) => ({ ...JSON.parse(d), starts: "" }))).toEqual(days.map(() => ({ ...took.body, starts: "" })));
    expect(await workOut(schema, {}, true, async () => (refused++, { status: 403, text: "no", json: undefined }))).toMatchObject({ ok: false, status: 403 });
    expect(refused).toBe(1);
  });

  it("fits values to a schema, and keeps the marker out of fields that aren't free text", () => {
    expect(valuesFor("amount", { type: "string", pattern: "^\\d+(\\.\\d{1,8})?$" } as never, false)[0]).toBe("1");
    expect(valuesFor("x", { anyOf: [{ type: "null" }, { const: 24 }] }, false)).toEqual([24]);
    expect(markerField({ properties: { email: { type: "string" }, field: { enum: ["a"] }, code: { type: "string", maxLength: 10 }, title: { type: "string" } } }, false)).toBe("title");
  });

  it("knows records made under another but read on their own", () => {
    const r = (method: string, path: string) => ({ method, path });
    const types = recordTypes([r("POST", "/jobs"), r("GET", "/jobs/{id}"), r("POST", "/jobs/{id}/applications"), r("GET", "/jobs/{id}/applications"), r("GET", "/applications/{appId}"), r("POST", "/applications/{appId}/decision")]);
    expect(types.map((t) => [t.name, t.parent, t.routes.map((x) => `${x.method} ${x.path}`)])).toEqual([
      ["jobs", undefined, ["GET /jobs/{id}", "GET /jobs/{id}/applications"]],
      ["applications", "jobs", ["GET /applications/{appId}", "POST /applications/{appId}/decision"]],
    ]);
  });

  it("finds the API's folder, how it starts and its rate limits", () => {
    const dir = tempDir({
      "web/package.json": JSON.stringify({ scripts: { dev: "vite" }, dependencies: { react: "19" } }),
      "server/package.json": JSON.stringify({ scripts: { start: "node dist/index.js", dev: "node src/index.ts", "db:migrate": "node m.js" }, dependencies: { express: "5" } }),
      "server/src/index.ts": 'router.get("/a", h);\nconst c = { WRITE_LIMIT_PER_MINUTE: 30, RATE_LIMIT_WINDOW_MS: 1, CV_LIMIT_MB: 5 };',
      "server/src/a.test.ts": 'app.get("/only-in-a-test", h)',
    });
    expect(findApi(dir)).toMatchObject({ folder: "server", commands: ["npm run dev", "npm run start"], prepare: "npm run db:migrate", limits: { WRITE_LIMIT_PER_MINUTE: "1000000" }, detected: { routes: [{ method: "GET", path: "/a" }] } });
    expect(rateLimitSettings("CV_LIMIT_MB RATE_LIMIT_WINDOW_MS")).toEqual([]);
  });
});

describe("config for a throwaway copy", () => {
  const text = (extra: string) => `version: 1\napp: { url: http://localhost:3000 }\n${extra}auth: { type: cookie, login: POST /login, body: {} }\naccounts: { method: signup, signup: POST /signup, signup_body: { email: "{email}" }, role_column: users.role }\nroles: [customer, admin]\n`;
  it("sets roles straight in a database only when it's Sentinly's own", () => {
    expect(() => parseConfig(text("start: { command: npm run dev }\n"), {})).not.toThrow();
    const err = (() => {
      try {
        return parseConfig(text(""), {}) as never;
      } catch (e) {
        return e as ConfigError;
      }
    })();
    expect(err.problems.join()).toContain("only works with start");
    const dir = tempDir({ "sentinly.yml": text("start: { command: npm run dev }\n") });
    expect(() => loadConfig("sentinly.yml", dir, { SENTINLY_URL: "http://localhost:4000" })).toThrow(/--url can't be used with accounts.role_column/);
  });
});

/** The same app, whose code names two kinds of user. A role is given at signup, or not at all. */
const WITH_ROLES = (roles: string[], atSignup = true) =>
  TASKS(`const ROLES = ${JSON.stringify(roles)};`)
    .replace("const { email, password, name } = req.body;", `const { email, password, name${atSignup ? ", role" : ""} } = req.body;`)
    .replace("if (!email ||", atSignup ? `if (![${roles.map((r) => JSON.stringify(r)).join(", ")}].includes(role)) return res.json(400, { error: "role must be ${roles.join(" or ")}" });\n  if (!email ||` : "if (!email ||")
    .replace("email, password, name };", `email, password, name, role: ${atSignup ? "role" : JSON.stringify(roles[0])} };`);

describe("what a run says about itself", () => {
  it("runs the copy, not the developer's folder, when --folder is a full path", async () => {
    const dir = smallApp(TASKS('import { writeFileSync } from "node:fs"; writeFileSync("store.json", "[]");'), { "store.json": '["precious"]' });
    await runAuto({ cwd: dir, env: {}, folder: dir });
    expect(readFileSync(join(dir, "store.json"), "utf8")).toBe('["precious"]');
    expect(loadConfig("sentinly.yml", dir, {}).config.start?.folder).toBe(".");
  }, 30_000);

  it("refuses a folder outside the project, as an option and in sentinly.yml", async () => {
    const dir = smallApp(TASKS());
    const other = smallApp(TASKS());
    await expect(runAuto({ cwd: dir, env: {}, folder: other })).rejects.toThrow("outside this project");
    await expect(runAuto({ cwd: dir, env: {}, folder: "nowhere" })).rejects.toThrow("no folder nowhere");
    expect(existsSync(join(dir, "sentinly.yml"))).toBe(false);
    await runAuto({ cwd: dir, env: {} });
    const file = join(dir, "sentinly.yml");
    const text = readFileSync(file, "utf8");
    writeFileSync(file, text.replace("folder: .", `folder: ${JSON.stringify(other)}`));
    expect(() => loadConfig("sentinly.yml", dir, {})).toThrow(ConfigError);
    writeFileSync(file, text.replace("folder: .", `folder: ${JSON.stringify(dir)}`));
    expect(loadConfig("sentinly.yml", dir, {}).config.start?.folder).toBe(".");
  }, 30_000);

  it("never says the app wasn't touched when it ran against the developer's own", async () => {
    const dir = smallApp(TASKS());
    await runAuto({ cwd: dir, env: {} });
    const port = await new Promise<number>((ok) => {
      const s = createServer().listen(0, "127.0.0.1", () => {
        const at = (s.address() as { port: number }).port;
        s.close(() => ok(at));
      });
    });
    const theirs = spawn(process.execPath, ["src/main.js"], { cwd: dir, env: { ...process.env, PORT: String(port) }, stdio: "ignore" });
    try {
      for (let i = 0; i < 100 && !(await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 50));
      const file = join(dir, "sentinly.yml");
      const { start: _start, ...config } = parse(readFileSync(file, "utf8")) as Record<string, any>;
      writeFileSync(file, stringify({ ...config, app: { ...config.app, url: `http://127.0.0.1:${port}` } }));
      rmSync(join(dir, "sentinly", "sentinly.lock"));

      // --json alone isn't a yes to "is this a test database?".
      await expect(runAuto({ cwd: dir, env: {} })).rejects.toThrow("--yes");
      const said: string[] = [];
      const first = await runAuto({ cwd: dir, env: {}, yes: true, log: (l) => said.push(l) });
      expect(first).toMatchObject({ kind: "map", copy: false });
      expect(said.join("\n")).toContain(`your own app, running at http://127.0.0.1:${port}`);
      const text = formatAuto(first);
      expect(text).toContain(`This ran against your own app at http://127.0.0.1:${port}, not a copy`);
      expect(text).toContain("Couldn't clean up: 2 test accounts");
      expect(text).not.toMatch(/weren't touched|copy is deleted/);
      const again = formatAuto(await runAuto({ cwd: dir, env: {}, yes: true }));
      expect(again).toContain("This ran against your own app");
      expect(again).toContain("Couldn't clean up: 2 test accounts");
    } finally {
      theirs.kill();
    }
  }, 60_000);
});

describe("what a run says it couldn't do", () => {
  it("is softer about what was touched when the app ran something Sentinly can't watch", async () => {
    const plain = formatAuto(await runAuto({ cwd: smallApp(TASKS()), env: {} }));
    expect(plain).toContain("your app and data weren't touched");
    const text = formatAuto(await runAuto({ cwd: smallApp(TASKS('import { spawnSync } from "node:child_process"; spawnSync("hostname");')), env: {} }));
    expect(text).toContain("Your app also ran hostname");
    expect(text).toContain("nothing Sentinly could watch touched your app and data");
    expect(text).not.toContain("weren't touched");
  }, 60_000);

  it("lists a write it couldn't work out, says why, and doesn't try it", async () => {
    const dir = smallApp(TASKS('app.post("/import", (req, res) => { const { rows } = req.body; res.json(422, { error: "that is not an import" }); });\napp.patch("/teams/:id", (req, res) => res.json(200, {}));'));
    const first = await runAuto({ cwd: dir, env: {} });
    const both = ["PATCH /teams/{id}", "POST /import"];
    const config = parse(readFileSync(join(dir, "sentinly.yml"), "utf8")) as Record<string, any>;
    expect([...config.actions.unsure].sort()).toEqual(both);
    const skipped = first.map!.result.skipped.filter((s) => both.includes(s.action));
    expect(skipped.map((s) => s.reason)).toEqual(Array(2).fill(expect.stringContaining("couldn't work out what it expects")));
    expect(first.map!.written.lock.entries.filter((e) => both.includes(e.action))).toEqual([]);
    // They're in the file, so the next run doesn't take them for new ones.
    expect((await runAuto({ cwd: dir, env: {} })).check!.untried).toEqual([]);
  }, 60_000);

  it("says in plain words that the tables are missing", async () => {
    const dir = smallApp(TASKS().replace("const user = { id: users.length + 1", 'return res.json(500, { error: "The table `main.User` does not exist in the current database." });\n  const user = { id: users.length + 1'));
    const err = (await runAuto({ cwd: dir, env: {} }).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(AutoError);
    expect(err.message).toContain("your app's database has no tables in the copy");
    expect(err.message).toContain("db:migrate");
    expect(err.message).not.toContain("main.User");
  }, 60_000);

  it("never runs a config with start against whatever answers at its address", async () => {
    const dir = smallApp(TASKS());
    await runAuto({ cwd: dir, env: {} });
    let asked = 0;
    const theirs = await startServer((_req, res) => {
      asked++;
      res.end("{}");
    });
    const loaded = loadConfig("sentinly.yml", dir, {});
    loaded.config.app.url = theirs.url;
    await expect(runMainPass(loaded, new HttpClient(), { confirm: { yes: true } })).rejects.toThrow("the copy isn't running");
    await theirs.close();
    expect(asked).toBe(0);
  }, 60_000);
});

describe("which kinds of user", () => {
  it("doesn't guess that an owner may see other owners' things, and says who was allowed", async () => {
    // HOLE: any owner can read another owner's task.
    const dir = smallApp(WITH_ROLES(["owner", "sitter"]).replace("task && task.owner === req.user.id", 'task && (task.owner === req.user.id || req.user.role === "owner")'));
    const o = await runAuto({ cwd: dir, env: {}, yes: true });
    expect(o.map!.written.lock.entries.filter((e) => e.colour === "red" && e.action === "GET /tasks/{id}").map((e) => e.role)).toContain("owner");
    expect(o.assumptions.map((a) => [a.about, a.decided, a.confidence])).toEqual([["owner", false, "low"], ["sitter", false, "high"]]);
    expect(formatAuto(o)).toContain("Sentinly made 2 guesses about who's staff. 1 is unsure.");
    expect(formatAuto(o)).not.toContain("Nothing looks risky");
  }, 60_000);

  it("guesses clear staff words only", () => {
    const all = ["admin", "super_admin", "superadmin", "administrator", "staff", "support", "moderator", "superuser", "owner", "agent", "employee", "manager", "operator", "team_admin", "org-admin", "nonstaff", "supporter", "customer"];
    expect(all.filter((r) => STAFF_LIKE.test(r))).toEqual(["admin", "super_admin", "superadmin", "administrator", "staff", "support", "moderator", "superuser"]);
  });

  it("names the ones it couldn't make a user of, every time", async () => {
    const dir = smallApp(WITH_ROLES(["customer", "admin"], false));
    const first = await runAuto({ cwd: dir, env: {} });
    expect(loadConfig("sentinly.yml", dir, {}).config.roles_not_tried).toEqual(["admin"].concat(first.map!.result.roles.includes("customer") ? [] : ["customer"]).sort((a, b) => ["customer", "admin"].indexOf(a) - ["customer", "admin"].indexOf(b)));
    expect(formatAuto(first)).toMatch(/Nothing was tried as .*admin/);
    expect(readFileSync(join(dir, "sentinly/report.html"), "utf8")).toContain("Everything as <code>admin</code>");
    expect(formatAuto(await runAuto({ cwd: dir, env: {} }))).toMatch(/Nothing was tried as .*admin/);
  }, 60_000);
});

describe("routes added since the first run", () => {
  const add = (dir: string, route: string) => {
    const main = join(dir, "src/main.js");
    writeFileSync(main, readFileSync(main, "utf8").replace("app.get(\"/health\"", `${route}\napp.get("/health"`));
  };

  it("tries a new one, and it's a change", async () => {
    const dir = smallApp(TASKS());
    await runAuto({ cwd: dir, env: {} });
    add(dir, 'app.get("/admin/users", (req, res) => res.json(200, users));');
    const again = await runAuto({ cwd: dir, env: {} });
    expect(again.exit).toBe(1);
    expect(again.check!.changes.map((c) => `${c.kind} ${c.entry.action}`)).toContain("added GET /admin/users");
    expect(again.check!.changes.find((c) => c.entry.action === "GET /admin/users" && c.entry.colour === "red")).toBeDefined();
    expect(formatAuto(again)).not.toContain("No changes");
    // Approved: from then on it's like any other.
    runApprove({ cwd: dir, all: true, ids: [] });
    expect(formatAuto(await runAuto({ cwd: dir, env: {} }))).toContain("No changes");
  }, 60_000);

  it("names one it can't try, instead of saying nothing changed, until it's in sentinly.yml", async () => {
    const dir = smallApp(TASKS());
    await runAuto({ cwd: dir, env: {} });
    add(dir, 'app.post("/invites", (req, res) => { const { code } = req.body; res.json(201, { code }); });\napp.get("/teams/:id", (req, res) => res.json(200, {}));\nconst late = ["x"].join(""); app.get(`/${late}/late`, (req, res) => res.json(200, {}));');
    const again = await runAuto({ cwd: dir, env: {} });
    expect(again).toMatchObject({ exit: 1 });
    expect(again.check!.changes).toEqual([]);
    expect(again.check!.untried.map((u) => u.action).sort()).toEqual(['GET /${late}/late', "GET /teams/{id}", "POST /invites"].sort());
    const text = formatAuto(again);
    expect(text).toContain("3 new routes in your code couldn't be tried");
    expect(text).not.toContain("No changes");
    const file = join(dir, "sentinly.yml");
    const config = parse(readFileSync(file, "utf8")) as Record<string, any>;
    config.actions.ignore = [...(config.actions.ignore ?? []), "GET /teams/{id}", "GET /{x}/late"];
    config.actions.bodies = { ...config.actions.bodies, "POST /invites": { code: "a" } };
    writeFileSync(file, stringify(config));
    const settled = await runAuto({ cwd: dir, env: {} });
    expect(settled.check!.untried).toEqual([]);
    expect(settled.check!.changes.map((c) => c.entry.action)).toContain("POST /invites");
  }, 60_000);
});
