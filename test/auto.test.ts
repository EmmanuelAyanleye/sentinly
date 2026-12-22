// The one command, end to end on a small app with no config: `sentinly` and nothing else.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { AutoError, formatAuto, runAuto } from "../src/commands/auto.js";
import { ConfigError, loadConfig, parseConfig } from "../src/config/load.js";
import { fieldsFromHandler, handlersOf, typeInCode, valuesInCode } from "../src/copy/bodies.js";
import { recordTypes } from "../src/copy/explore.js";
import { findApi, rateLimitSettings } from "../src/copy/project.js";
import { markerField, valuesFor, workOut } from "../src/copy/values.js";
import { smallApp, TASKS } from "./small-app.js";
import { tempDir } from "./helpers.js";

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

  it("asks only what it can't know, and Enter is the careful answer", async () => {
    // Tasks anyone can read, signed in or not.
    const open = TASKS().replace('if (!req.user) return res.json(401, {});\n  return task && task.owner === req.user.id ?', "return task ?");
    const run = async (answer: string) => {
      const dir = smallApp(open);
      const asked: string[] = [];
      const o = await runAuto({ cwd: dir, env: {}, ask: async (q) => (asked.push(q), answer) });
      return { asked, red: new Set(o.map!.written.lock.entries.filter((e) => e.colour === "red").map((e) => e.action)) };
    };
    const [careful, meant] = await Promise.all([run(""), run("y")]);
    expect(careful.asked).toEqual(["  Anyone can see any task (GET /tasks/{id}). On purpose? (y/N) "]);
    expect(careful.red).toContain("GET /tasks/{id}");
    expect(meant.red).not.toContain("GET /tasks/{id}");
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
