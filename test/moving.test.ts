// Records that change by themselves: a counter of how often they were looked at, or when that was. Reading one back
// after a refused write shows a change, and the write didn't make it.
import { describe, expect, it } from "vitest";
import { runAuto } from "../src/commands/auto.js";
import { compareRecord, differences, tookIt } from "../src/run/results.js";
import { smallApp, TASKS } from "./small-app.js";

const CHECKED = "t && t.id === Number(req.params.id) && t.owner === req.user.id);\n  if (at === -1)";
/** Nobody gets to anybody else's task, and every task has something in it that moves. */
const safe = (reads: string, extra = ""): string => {
  const main = TASKS(extra)
    .replace("t && t.id === Number(req.params.id));\n  if (at === -1)", CHECKED)
    .replace("return task && task.owner === req.user.id ? res.json(200, { task })", `if (task && task.owner === req.user.id) { ${reads} } return task && task.owner === req.user.id ? res.json(200, { task })`);
  expect(main).toContain(CHECKED);
  expect(main).toContain(reads);
  return main;
};
/** As the one command does it, or as contribute does, which looks at more. */
const entriesOf = async (main: string, keepAnswers = false) => (await runAuto({ cwd: smallApp(main), env: {}, yes: true, ...(keepAnswers ? { keepAnswers } : {}) })).map!.written.lock.entries;
const red = (all: Awaited<ReturnType<typeof entriesOf>>) => all.filter((e) => e.colour === "red").map((e) => `${e.action} as ${e.role} on ${e.target}: ${e.why}`);

describe("a record that changes by itself", () => {
  it.each<[string, string, string?]>([
    ["counts how often it's looked at", "task.views = (task.views ?? 0) + 1;"],
    ["says when that was, in seconds", "task.last_read = new Date().toISOString().slice(0, 19);"],
    ["says when it was first", "task.seen_at ??= Date.now();"],
    ["comes with a number of its own each time", "return res.json(200, { task, request: Math.random() });"],
    ["is worked on after it's made", "setTimeout(() => (task.state = 'ready'), 15);"],
  ])("and %s isn't changed by whoever was refused", async (_, reads, extra) => {
    for (const all of await Promise.all([entriesOf(safe(reads, extra)), entriesOf(safe(reads, extra), true)])) expect(red(all)).toEqual([]);
  }, 60_000);

  it("isn't changed by a refusal that takes long enough for its clock to move on", async () => {
    // Two reads in a row show the same time here, and one before and one after the refusal never do.
    const main = safe("task.tick = Math.floor(Date.now() / 400);").replace('app.delete("/tasks/:id", (req, res) => {', 'app.delete("/tasks/:id", async (req, res) => {\n  await new Promise((ok) => setTimeout(ok, 450));');
    expect(main).toContain("450");
    expect(red(await entriesOf(main))).toEqual([]);
  }, 60_000);

  it("isn't changed by a delete that got no answer and did nothing either", async () => {
    const main = safe("task.views = (task.views ?? 0) + 1;").replace("if (at === -1) return res.json(404, {});", "if (at === -1) return req.socket.destroy();");
    expect(main).toContain("req.socket.destroy()");
    const all = await entriesOf(main);
    expect(red(all)).toEqual([]);
    expect(all.find((e) => e.action === "DELETE /tasks/{id}" && e.target === "other" && e.pass === "main")).toMatchObject({ result: "error", readBack: "unchanged" });
  }, 60_000);

  it("isn't said to have been looked at in the fields that move, when an edit answered yes and did nothing", async () => {
    // Everybody gets a yes and nothing is saved. The hours are another number each time.
    const main = TASKS(`app.patch("/tasks/:id", (req, res) => { if (!req.user) return res.json(401, {}); const { title, hours } = req.body; if (!title || typeof hours !== "number") return res.json(400, { error: "title and hours are needed" }); res.json(200, { ok: true }); });`)
      .replace("res.json(200, { task })", "res.json(200, { task: { ...task, hours: Math.random() } })");
    expect(main).toContain("Math.random()");
    const edit = (await entriesOf(main)).find((e) => e.action === "PATCH /tasks/{id}" && e.target === "other" && e.pass === "main")!;
    expect(edit).toMatchObject({ result: "unclear", readBack: "unchanged", checked: { read: "GET /tasks/{id}" } });
    expect(edit.checked!.fields).toEqual(["title"]);
  }, 60_000);

  it("still is when a refused write really did something to it", async () => {
    const does = async (what: string) => {
      const main = TASKS()
        .replace("return task && task.owner === req.user.id ? res.json(200, { task })", "if (task) task.views = (task.views ?? 0) + 1; return task && task.owner === req.user.id ? res.json(200, { task })")
        .replace("tasks[at] = undefined;", `if (tasks[at].owner !== req.user.id) { ${what} return res.json(403, {}); } tasks[at] = undefined;`);
      expect(main).toContain(what);
      return red(await entriesOf(main));
    };
    const [state, gone] = await Promise.all([does("tasks[at].archived = true;"), does("tasks[at] = undefined;")]);
    expect(state.join("\n")).toContain("DELETE /tasks/{id} as member on other: allowed on another account's record; answered 403 but changed the record");
    expect(gone.join("\n")).toContain("DELETE /tasks/{id} as member on other: allowed on another account's record");
  }, 60_000);
});

describe("comparing two reads of a record", () => {
  const ok = (json: unknown) => ({ status: 200, json });
  it("names what's different, whichever item of a list it's in", () => {
    expect(differences({ a: 1, b: [{ n: 1 }, { n: 2 }], c: [] }, { a: 1, b: [{ n: 1 }, { n: 3 }], c: [4], d: null })).toEqual([
      { field: "b[].n", was: "2", is: "3" }, { field: "c", was: "[]" }, { field: "d", is: "null" }, { field: "c[]", is: "4" },
    ].sort((x, y) => ["b[].n", "c", "c[]", "d"].indexOf(x.field) - ["b[].n", "c", "c[]", "d"].indexOf(y.field)));
    // Written the same way both times, it's the record inside that counts.
    expect(differences({ note: { views: 1 } }, { note: { views: 2 } })).toEqual([{ field: "views", was: "1", is: "2" }]);
    expect(differences({ note: { views: 1 } }, { views: 1 })).toHaveLength(2);
  });

  it("leaves out what moves, and can't tell when only that was sent", () => {
    const moving = new Set(["views"]);
    expect(compareRecord(ok({ views: 1, done: false }), ok({ views: 2, done: false }), undefined)).toBe("changed");
    expect(compareRecord(ok({ views: 1, done: false }), ok({ views: 2, done: false }), undefined, moving)).toBe("unchanged");
    expect(compareRecord(ok({ views: 1, done: false }), ok({ views: 2, done: true }), undefined, moving)).toBe("changed");
    expect(compareRecord(ok({ views: 1, done: false }), ok({ views: 2, done: true }), { done: true }, moving)).toBe("changed");
    expect(compareRecord(ok({ views: 1, done: false }), ok({ views: 2, done: false }), { done: false }, moving)).toBe("unchanged");
    expect(compareRecord(ok({ views: 1, done: false }), ok({ views: 2, done: false }), { views: 9 }, moving)).toBe("unknown");
    expect(compareRecord(ok({ note: { title: "a", at: 1 } }), ok({ note: { title: "a", at: 2 } }), { title: "b" })).toBe("unchanged");
  });

  it("takes what was sent and is there now for the write's doing", () => {
    expect(tookIt({ title: "a" }, { title: "b" }, { title: "b" })).toBe(true);
    expect(tookIt({ note: { title: "a" } }, { note: { title: "b" } }, { title: "b" })).toBe(true);
    for (const [was, is, sent] of [[{ title: "b" }, { title: "b" }, { title: "b" }], [{ title: "a" }, { title: "c" }, { title: "b" }], [{ title: "a" }, { title: "b" }, undefined]]) expect(tookIt(was, is, sent)).toBe(false);
  });
});
