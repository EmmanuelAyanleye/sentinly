// A read that says yes to somebody else isn't a hole when there's nothing in it: what counts is
// whether a record that doesn't exist gets the very same answer.
import { describe, expect, it } from "vitest";
import { formatAuto, runAuto } from "../src/commands/auto.js";
import { madeUpId } from "../src/run/checks.js";
import { smallApp, TASKS } from "./small-app.js";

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
