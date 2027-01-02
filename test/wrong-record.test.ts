// Whose record an id leads to. Getting that wrong calls an app that checks the owner a hole.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { runAuto } from "../src/commands/auto.js";
import { ROUTER_MAIN, smallApp } from "./small-app.js";

async function first(routes: string) {
  const dir = smallApp(ROUTER_MAIN(routes));
  const out = await runAuto({ cwd: dir, env: {}, yes: true });
  const config = parse(readFileSync(join(dir, "sentinly.yml"), "utf8")) as Record<string, any>;
  return { config, tries: out.map!.result.tries, red: [...new Set(out.map!.written.lock.entries.filter((e) => e.colour === "red").map((e) => `${e.role} ${e.action}`))].sort() };
}

describe("an answer that wraps the record with how it went", () => {
  // Record ids run ahead of account ids, so one taken for the other leads to somebody else's.
  const NOTES = (check: string) => `
let next = 0;
const notes = [];
const say = (res, status, data) => res.json(status, { success: status < 300, code: status, message: "done", data, timestamp: new Date().toISOString() });
app.post("/notes", (req, res) => {
  if (!req.user) return say(res, 401, null);
  const note = { id: ++next, user_id: req.user.id, text: String(req.body.text ?? "") };
  notes.push(note);
  say(res, 201, note);
});
app.get("/notes/:id", (req, res) => {
  if (!req.user) return say(res, 401, null);
  const note = notes.find((n) => n.id === Number(req.params.id));
  return note && (${check}) ? say(res, 200, note) : say(res, 404, null);
});
app.patch("/notes/:id", (req, res) => {
  if (!req.user) return say(res, 401, null);
  const note = notes.find((n) => n.id === Number(req.params.id));
  if (!note || !(${check})) return say(res, 404, null);
  note.text = String(req.body.text ?? note.text);
  say(res, 200, note);
});
`;
  it("is read, so an app that checks the owner is clean", async () => {
    const { config, red, tries } = await first(NOTES("note.user_id === req.user.id"));
    expect(Object.keys(config.resources)).toEqual(["notes"]);
    expect(red).toEqual([]);
    expect(tries.some((t) => t.action === "GET /notes/{id}" && t.target === "own" && t.result === "allowed")).toBe(true);
  });
  it("and one that doesn't isn't", async () => {
    expect((await first(NOTES("true"))).red).toEqual(["member GET /notes/{id}", "member PATCH /notes/{id}"]);
  });
});

describe("a record Sentinly can't tell the id of", () => {
  // Nothing says which id a report gets, so an account's own id is tried. Here that's the other one's report.
  const REPORTS = (check: string) => `
const reports = [];
app.post("/reports", (req, res) => {
  if (!req.user) return res.json(401, {});
  reports.push({ id: 3 - req.user.id, owner: req.user.id, text: String(req.body.text ?? "") });
  res.json(201, { saved: true });
});
app.get("/reports/:id", (req, res) => {
  if (!req.user) return res.json(401, {});
  const report = reports.find((r) => r.id === Number(req.params.id) && (${check}));
  return report ? res.json(200, report) : res.json(404, {});
});
`;
  it("isn't another account's when the one it was tried for finds nothing there", async () => {
    const { red, tries } = await first(REPORTS("r.owner === req.user.id"));
    expect(red).toEqual([]);
    expect(tries.filter((t) => t.action === "GET /reports/{id}" && t.role === "member" && t.target === "other" && t.pass === "main").map((t) => t.reason)).toEqual([expect.stringContaining("no value for {id} that's surely member 2's")]);
  });
  it("isn't another account's when the caller finds their own there", async () => {
    // It answers everybody with something, and with their own report when the id is the other one's.
    const { red, tries } = await first(REPORTS("r.owner === req.user.id").replace("report ? res.json(200, report) : res.json(404, {})", 'res.json(200, report ?? { empty: true })'));
    expect(red).toEqual([]);
    expect(tries.some((t) => t.action === "GET /reports/{id}" && t.target === "other" && t.result === "skipped" && t.reason?.includes("no value for {id} that's surely"))).toBe(true);
  });
  it("is another account's when all the caller has in common with it is what every account signed up with", async () => {
    const { red } = await first(REPORTS("true").replace("res.json(200, report)", 'res.json(200, { id: report.id, name: users[0].name, state: "open" })'));
    expect(red).toEqual(["member GET /reports/{id}"]);
  });
});

describe("an account's page at its own id", () => {
  // Every test account signs up with the same name, so an answer always has something the caller has too.
  const PROFILE = (route: string, answer: string, check = "true") => `
app.get("${route}", (req, res) => {
  if (!req.user) return res.json(401, {});
  const u = users.find((x) => x.id === Number(Object.values(req.params)[0]));
  return u && (${check}) ? res.json(200, ${answer}) : res.json(404, {});
});
`;
  const ROUTES: Array<[string, string]> = [
    ["/users/:user_id", '{ id: u.id, name: u.name, role: "member" }'],
    ["/users/:user_id/settings", '{ theme: "dark", digest: true, name: u.name }'],
    ["/users/:id", '{ name: u.name, role: "member" }'],
    ["/accounts/:id/settings", '{ theme: "dark", name: u.name }'],
    ["/settings/:userId", '{ theme: "dark", name: u.name }'],
  ];
  it.each(ROUTES)("is a hole when anybody signed in can read it: %s", async (route, answer) => {
    const { red } = await first(PROFILE(route, answer));
    expect(red).toEqual([`member GET ${route.replace(/:(\w+)/, "{$1}")}`]);
  });
  it.each(ROUTES)("and not when only they can: %s", async (route, answer) => {
    const { red, tries } = await first(PROFILE(route, answer, "u.id === req.user.id"));
    expect(red).toEqual([]);
    expect(tries.filter((t) => t.target === "other" && t.pass === "main").map((t) => t.result)).toContain("denied");
  });
});
