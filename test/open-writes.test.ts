// What somebody signed out can send to an address whose name only says the app is up.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatAuto, runAuto } from "../src/commands/auto.js";
import { TASKS, smallApp } from "./small-app.js";

async function run(route: string) {
  const dir = smallApp(TASKS("", `${route}\nserver.listen(process.env.PORT ?? 3000)`));
  const out = await runAuto({ cwd: dir, env: {}, yes: true });
  return { dir, out, entries: out.map!.written.lock.entries.filter((e) => e.role === "anonymous") };
}
const first = async (route: string) => (await run(route)).entries.filter((e) => e.colour === "red").map((e) => e.action);

describe("a write to /health or /ping by somebody signed out", () => {
  it.each(["delete /health", "post /health", "patch /ping", "post /api/ping"])("is a hole: %s", async (route) => {
    const [method, path] = route.split(" ");
    expect(await first(`app.${method}("${path}", (req, res) => { tasks.length = 0; res.json(200, { ok: true }); });`)).toEqual([`${method!.toUpperCase()} ${path}`]);
  });
  /** What the same app sees of a POST there that says { ok: true }. */
  const post = (path: string, does: string, more = "") => run(`${more}\napp.post("${path}", (req, res) => { ${does}; res.json(200, { ok: true }); });`);
  it.each([
    ["nothing at all", "/health", "", ""],
    ["nothing, beside a clock, a counter and a list of times", "/api/ping", "", `let n = 0; app.get("/stats", (req, res) => res.json(200, { up: process.uptime(), asked: ++n, now: new Date().toISOString(), seen: [Date.now()] }));`],
    ["nothing, after everything was deleted", "/status", "", `app.delete("/all", (req, res) => { tasks.length = 0; res.json(200, {}); });`],
  ])("is worth a look, and never hidden, when a POST does %s", async (_name, path, does, more) => {
    const { dir, out, entries } = await post(path, does, more);
    const e = entries.find((x) => x.action === `POST ${path}`)!;
    expect(e).toMatchObject({ result: "allowed", colour: "yellow", why: "signed out can send it, and it did nothing Sentinly could see" });
    expect(out.map!.written.lock.entries.filter((x) => x.action === e.action && x.colour === "red")).toEqual([]);
    expect(formatAuto(out)).toMatch(/\d+ things? worth a look, in the report\./);
    expect(readFileSync(join(dir, "sentinly", "report.html"), "utf8")).toContain("it did nothing Sentinly could see");
  });
  it.each([
    ["takes the records, also when they were taken before", "tasks.length = 0", `app.delete("/all", (req, res) => { tasks.length = 0; res.json(200, {}); });`],
    ["changes one of them", "for (const t of tasks) if (t) t.title = 'x'", ""],
    ["changes what a page says", "mode = 'off'", `let mode = "on"; app.get("/mode", (req, res) => res.json(200, { mode }));`],
    ["adds to a list only somebody signed in sees", "log.push('x')", `const log = []; app.get("/log", (req, res) => (req.user ? res.json(200, { log }) : res.json(401, {})));`],
  ])("is a hole when a POST %s", async (_name, does, more) => {
    expect((await post("/ping", does, more)).entries.find((e) => e.action === "POST /ping")).toMatchObject({ colour: "red", why: "signed out can write" });
  });
  it("is a hole when a POST says it made something, or gives back what's somebody's", async () => {
    expect(await first(`app.post("/ping", (req, res) => res.json(201, {}));`)).toEqual(["POST /ping"]);
    const { entries } = await run(`app.post("/status", (req, res) => res.json(200, { last: tasks }));`);
    expect(entries.find((e) => e.action === "POST /status")).toMatchObject({ colour: "red", why: expect.stringContaining("signed out gets an account's data back") });
  });
  it("is a hole at once for a DELETE or a PATCH, and at any other address", async () => {
    for (const route of ["delete /health", "patch /status", "post /feed", "post /status/refresh"]) {
      const [method, path] = route.split(" ");
      expect(await first(`app.${method}("${path}", (req, res) => res.json(200, { ok: true }));`)).toEqual([`${method!.toUpperCase()} ${path}`]);
    }
  });
  it("and reading it isn't", async () => {
    expect(await first(`app.get("/ping", (req, res) => res.json(200, { ok: true }));`)).toEqual([]);
  });
});
