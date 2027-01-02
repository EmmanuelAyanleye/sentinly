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
  it("is worth a look beside something that changes by itself, and is done right after", async () => {
    // Jobs going down one by one, whoever looks. The last one is done the first time anybody looks after the POST.
    const jobs = `let [left, last] = [1e6, false]; app.get("/jobs", (req, res) => { if (left && !req.user) left = last ? 0 : left - 1; res.json(200, { left: "job " + left }); });`;
    const { entries } = await post("/ping", "last = true", jobs);
    expect(entries.find((e) => e.action === "POST /ping")).toMatchObject({ colour: "yellow" });
  });
  it("only looks around for somebody signed out, since anybody signed in may send it", async () => {
    const { out } = await post("/ping", "");
    const notes = out.map!.result.tries.filter((t) => t.action === "POST /ping" && t.pass === "main").map((t) => [t.role, t.notes?.includes("nothing_seen") ?? false]);
    expect(notes).toEqual(expect.arrayContaining([["member", false], ["anonymous", true]]));
    expect(notes.filter(([role, noted]) => noted && role !== "anonymous")).toEqual([]);
  });
  it.each([
    ["takes the records, also when they were taken before", "tasks.length = 0", `app.delete("/all", (req, res) => { tasks.length = 0; res.json(200, {}); });`],
    ["changes one of them", "for (const t of tasks) if (t) t.title = 'x'", ""],
    ["changes what a page says", "mode = 'off'", `let mode = "on"; app.get("/mode", (req, res) => res.json(200, { mode }));`],
    ["adds to a list only somebody signed in sees", "log.push('x')", `const log = []; app.get("/log", (req, res) => (req.user ? res.json(200, { log }) : res.json(401, {})));`],
    ["changes a record only its owner can read", "const t = tasks.findLast((x) => x?.owner === 2); if (t) t.title = 'x'", ""],
    ["changes the account of somebody, which only they can read", "users[1].name = 'x'", `app.get("/me", (req, res) => (req.user ? res.json(200, { id: req.user.id, email: req.user.email, name: req.user.name }) : res.json(401, {})));`],
  ])("is a hole when a POST %s", async (_name, does, more) => {
    expect((await post("/ping", does, more)).entries.find((e) => e.action === "POST /ping")).toMatchObject({ colour: "red", why: "signed out can write" });
  });
  it("is a hole when a POST says it made something, or gives back what's somebody's", async () => {
    expect(await first(`app.post("/ping", (req, res) => res.json(201, {}));`)).toEqual(["POST /ping"]);
    const { entries } = await run(`app.post("/status", (req, res) => res.json(200, { last: tasks }));`);
    expect(entries.find((e) => e.action === "POST /status")).toMatchObject({ colour: "red", why: expect.stringContaining("signed out gets an account's data back") });
    // Giving that back is no less of a write for having changed nothing.
    expect(entries.find((e) => e.action === "POST /status")!.why).toContain("signed out can write");
    expect(await first(`app.post("/status", (req, res) => res.json(200, { up: true, owner: { password_hash: "x".repeat(40) } }));`)).toEqual(["POST /status"]);
  });
  const NEEDS = 'const { text } = req.body; if (typeof text !== "string" || !text) return res.json(400, { error: "text is needed" }); kept.push(text);';
  it.each([
    ["needs a field, and gives it back with a new id", "/api/status", `${NEEDS} res.json(200, { id: String(Math.random()), text });`],
    ["needs a field, and only says it's fine", "/status", `${NEEDS} res.json(200, { ok: true });`],
    ["needs a field, and falls over without it", "/status", "kept.push(req.body.text.trim()); res.json(200, { ok: true });"],
    ["gives back what it was sent, and needs nothing", "/ping", 'const { text = "" } = req.body; kept.push(text); res.json(200, { got: { text } });'],
    ["gives a new id, and takes nothing", "/health", "kept.push(1); res.json(200, { ping: { _id: kept.length + 500 } });"],
  ])("is a hole when a POST %s, also when what it keeps shows nowhere", async (_name, path, does) => {
    const { out, entries } = await run(`const kept = [];\napp.post("${path}", (req, res) => { ${does} });`);
    expect(entries.find((e) => e.action === `POST ${path}`)).toMatchObject({ result: "allowed", colour: "red", why: "signed out can write" });
    expect(formatAuto(out)).toContain(`signed out sent POST ${path}`);
  });
  it.each([
    ["an id of the app's that's always the same", "res.json(200, { ok: true, id: 'app-1' })"],
    ["an id of the request", "res.json(200, { ok: true, requestId: String(Math.random()) })"],
    ["a field it reads and does nothing with", "const { verbose } = req.body; res.json(200, verbose ? { ok: true, up: 1 } : { ok: true })"],
  ])("is worth a look when all there is to a POST is %s", async (_name, does) => {
    const { entries } = await run(`app.post("/status", (req, res) => { ${does}; });`);
    expect(entries.find((e) => e.action === "POST /status")).toMatchObject({ colour: "yellow", why: "signed out can send it, and it did nothing Sentinly could see" });
  });
  it("is a hole at once for a DELETE or a PATCH, and at any other address", async () => {
    for (const route of ["delete /health", "patch /status", "post /feed", "post /status/refresh", "post /jobs/status", "post /shop/ping"]) {
      const [method, path] = route.split(" ");
      expect(await first(`app.${method}("${path}", (req, res) => res.json(200, { ok: true }));`)).toEqual([`${method!.toUpperCase()} ${path}`]);
    }
  });
  it("and reading it isn't", async () => {
    expect(await first(`app.get("/ping", (req, res) => res.json(200, { ok: true }));`)).toEqual([]);
  });
});
