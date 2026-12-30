// A create that got no answer, or a server error, and was saved all the same. The record turns up later in
// its owner's list, and it isn't another account's then.
import { describe, expect, it } from "vitest";
import { runAuto } from "../src/commands/auto.js";
import { smallApp, TASKS } from "./small-app.js";

const LOSE = { "no answer": "req.socket.destroy()", "a 500": 'res.json(500, { error: "x" })' };
const LIST = 'tasks.filter((t) => t.owner === req.user.id)';
/** What the list says of each task. Without its title or its owner, nothing in it says whose it is. */
const SHOWS: Record<string, string> = { "all of it": "", "its owner": ".map((t) => ({ id: t.id, owner_id: t.owner }))", "its id and priority": ".map((t) => ({ id: t.id, priority: t.priority }))" };
const app = (lose: string, shows: string, hole = false) => {
  // The first one Sentinly makes for the run itself, once it knows what the app expects.
  let main = TASKS("let lost = false;").replace("tasks.push(task);", `tasks.push(task);\n  if (!lost && /^sn-mark-(?!explore)/.test(title)) { lost = true; return ${lose}; }`).replace(LIST, `tasks.filter((t) => t && t.owner === req.user.id)${shows}`);
  if (hole) main = main.replace("task && task.owner === req.user.id ?", "task ?");
  return smallApp(main);
};
const reads = async (dir: string) =>
  (await runAuto({ cwd: dir, env: {}, yes: true })).map!.written.lock.entries.filter((e) => e.action === "GET /tasks/{id}" && e.pass === "main" && e.role === "member");

describe("a record from a create that got no yes", () => {
  it.each(Object.entries(LOSE).flatMap(([what, lose]) => Object.entries(SHOWS).map(([says, shows]) => [what, says, lose, shows] as const)))("after %s, in a list that shows %s, is its owner's", async (_w, _s, lose, shows) => {
    const entries = await reads(app(lose, shows));
    expect(entries.find((e) => e.target === "own")).toMatchObject({ result: "allowed" });
    expect(entries.filter((e) => e.colour === "red")).toEqual([]);
  }, 60_000);

  it("doesn't hide a hole in the same route", async () => {
    const entries = await reads(app(LOSE["no answer"], "", true));
    expect(entries.find((e) => e.target === "other")).toMatchObject({ result: "allowed", colour: "red" });
  }, 60_000);
});
