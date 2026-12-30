// A read that says yes to somebody else isn't a hole when there's nothing in it: what counts is
// whether a record that doesn't exist gets the very same answer.
import { describe, expect, it } from "vitest";
import { formatAuto, runAuto } from "../src/commands/auto.js";
import { madeUpId } from "../src/run/checks.js";
import { ROUTER, smallApp, TASKS } from "./small-app.js";

const EXTRA = `
const mine = (req) => tasks.find((t) => t && t.id === Number(req.params.id) && t.owner === req.user.id);
app.get("/tasks/:id/history", (req, res) => (req.user ? res.json(200, { task: req.params.id, versions: [] }) : res.json(401, {})));
app.get("/tasks/:id/summary", (req, res) => (req.user ? res.json(200, mine(req) ? { hours: mine(req).hours } : { hours: null }) : res.json(401, {})));
app.get("/tasks/:id/hours", (req, res) => {
  const task = tasks.find((t) => t && t.id === Number(req.params.id));
  return req.user ? res.json(200, { hours: task ? task.hours : null }) : res.json(401, {});
});
`;

describe("an answer with nothing in it", () => {
  it("is no hole, is said when even the owner gets it, and doesn't hide a real one beside it", async () => {
    const dir = smallApp(TASKS('server.prependListener("request", (req, res) => res.setHeader("Cache-Control", "no-store"));').replace("server.listen", `${EXTRA}server.listen`));
    const o = await runAuto({ cwd: dir, env: {}, yes: true });
    const about = (action: string) => o.map!.written.lock.entries.filter((e) => e.action === action && e.pass === "main" && e.target === "other").map((e) => [e.colour, e.result, e.why]);
    // Empty for its owner as well, so there was nothing to see.
    expect(about("GET /tasks/{id}/history")).toEqual([["grey", "unclear", "nothing in it to see yet"]]);
    // Its owner gets the hours. Anyone else gets what a made-up id gets.
    expect(about("GET /tasks/{id}/summary")).toEqual([["green", "denied", "refused"]]);
    expect(o.map!.result.tries.find((t) => t.action === "GET /tasks/{id}/summary" && t.target === "other")!.reason).toBe("the same answer as for an id that doesn't exist");
    // Answers with somebody else's hours, though nothing in it says whose they are.
    expect(about("GET /tasks/{id}/hours").map(([colour]) => colour)).toEqual(["red"]);
    expect(formatAuto(o)).toMatch(/GET \/tasks\/\{id\}\/history had nothing in it on a new record/);
  }, 60_000);

  it("is compared with an id of the same kind", () => {
    expect(madeUpId(12)).toBe("999999999");
    expect(madeUpId("9c694eaf-b47e-4956-ab1a-8580b744974e")).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(madeUpId("65f0c1a2b3d4e5f601234567")).toMatch(/^[0-9a-f]{24}$/);
    expect(madeUpId("V1StGXR8_Z5jdHi6B-myT")).toMatch(/^[A-Z]\d[A-Z][a-z][A-Z]{3}\d_[A-Z]\d[a-z]{2}[A-Z][a-z]\d[A-Z]-[a-z]{2}[A-Z]$/);
  });
});

describe("an app that sends its page for any address it doesn't know", () => {
  it("isn't taken for one that let somebody in", async () => {
    const page = `res.writeHead(200, { "Content-Type": "text/html" }); res.end("<!doctype html><script nonce=\\"" + Math.random() + "\\"></script><div id=root></div>");`;
    const dir = smallApp(TASKS(), { "src/router.js": ROUTER.replace('res.json(404, { error: "no such route" });', page) });
    const o = await runAuto({ cwd: dir, env: {}, yes: true });
    const { entries } = o.map!.written.lock;
    expect(entries.filter((e) => e.pass.startsWith("variant:") && e.colour === "red").map((e) => `${e.action} ${e.pass}`)).toEqual([]);
    // The one real hole in this app is still found.
    expect(entries.filter((e) => e.colour === "red" && e.pass === "main").map((e) => e.action)).toContain("DELETE /tasks/{id}");
  }, 60_000);
});

/** Alerts nobody can read back, so the answer is all there is to go by. HOLE: a delete takes any id. */
const ALERTS = (answer: string, needsUser: boolean) => `
const alerts = new Map();
const html = (res, text) => { res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); res.end(text); };
app.post("/alerts", (req, res) => {
  if (${needsUser} && !req.user) return res.json(401, {});
  if (!req.body.word) return res.json(400, { error: "word is needed" });
  const id = alerts.size + 1;
  alerts.set(id, req.body.word);
  res.json(201, { id, word: req.body.word });
});
app.delete("/alerts/:id", (req, res) => {
  if (${needsUser} && !req.user) return res.json(401, {});
  alerts.delete(Number(req.params.id));
  html(res, ${JSON.stringify(answer)});
});
`;

describe("a delete that answers every id with the same few words", () => {
  it.each([
    ["in plain words", "Deleted", true],
    ["as HTML", "<p>Alert deleted</p>", true],
    ["with nobody signed in", "Deleted", false],
  ])("is still a hole, %s", async (_, answer, needsUser) => {
    const o = await runAuto({ cwd: smallApp(TASKS().replace("server.listen", `${ALERTS(answer, needsUser)}server.listen`)), env: {}, yes: true });
    const tries = o.map!.written.lock.entries.filter((e) => e.action === "DELETE /alerts/{id}" && e.pass === "main" && e.target.startsWith("other"));
    expect(tries.find((e) => e.role !== "anonymous")).toMatchObject({ colour: "red", result: "allowed", status: 200 });
    expect(tries.find((e) => e.role === "anonymous")).toMatchObject(needsUser ? { colour: "green", result: "denied" } : { colour: "red", result: "allowed" });
  }, 60_000);
});

const NOTES = `
const notes = [];
const own = (req) => notes.filter((n) => n.owner === req.user.id);
const signedIn = (handler) => (req, res) => (req.user ? handler(req, res) : res.json(401, {}));
app.get("/notes", signedIn((req, res) => res.json(200, { notes: own(req) })));
app.post("/notes", signedIn((req, res) => {
  if (!req.body.text) return res.json(400, { error: "text is needed" });
  notes.push({ id: notes.length + 1, owner: req.user.id, text: req.body.text, archived: false, pinned: false });
  res.json(201, notes.at(-1));
}));
// Says it worked whoever asks, and only changes the caller's own.
app.post("/notes/:id/archive", signedIn((req, res) => { for (const n of own(req)) if (n.id === Number(req.params.id)) n.archived = true; res.json(200, { success: true }); }));
app.post("/notes/:id/pin", signedIn((req, res) => { for (const n of notes) if (n.id === Number(req.params.id)) n.pinned = true; res.json(200, { success: true }); }));
`;

describe("a change to a record the app only shows in a list", () => {
  it("counts when the list shows it, and not when the app only said it worked", async () => {
    const o = await runAuto({ cwd: smallApp(TASKS().replace("server.listen", `${NOTES}server.listen`)), env: {}, yes: true });
    const about = (action: string) => o.map!.written.lock.entries.find((e) => e.action === action && e.pass === "main" && e.target === "other");
    expect(about("POST /notes/{id}/pin")).toMatchObject({ colour: "red", result: "allowed" });
    expect(about("POST /notes/{id}/archive")).toMatchObject({ result: "unclear", checked: { read: "GET /notes" } });
    expect(about("POST /notes/{id}/archive")!.colour).not.toBe("red");
  }, 60_000);
});
