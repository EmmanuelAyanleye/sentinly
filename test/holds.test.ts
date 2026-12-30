// From an answer to what's kept of it, on a real run: whose things were in each read, and which thing each
// field came from. Only contribute keeps that, for telling later whether a fix still gives people theirs.
import { beforeAll, describe, expect, it } from "vitest";
import { runAuto, type AutoOutcome } from "../src/commands/auto.js";
import { formatLock } from "../src/lock/file.js";
import { varied } from "../src/run/main-pass.js";
import { ACCOUNT, IT } from "../src/run/things.js";
import { smallApp, TASKS } from "./small-app.js";

const EXTRA = `
app.get("/me", (req, res) => (req.user ? res.json(200, { id: req.user.id, email: req.user.email, name: req.user.name }) : res.json(401, {})));
app.get("/tasks/:id/empty", (req, res) => (req.user ? res.json(200, {}) : res.json(401, {})));
`;
const app = () => smallApp(TASKS().replace("server.listen", `${EXTRA}server.listen`));
const run = (keepAnswers: boolean) => runAuto({ cwd: app(), env: {}, yes: true, ...(keepAnswers ? { keepAnswers } : {}) });
const entriesOf = (o: AutoOutcome) => o.map!.written.lock.entries;

describe("what a run keeps of an answer", () => {
  let kept: AutoOutcome;
  beforeAll(async () => void (kept = await run(true)), 60_000);
  const main = (action: string, target: string) => entriesOf(kept).find((e) => e.action === action && e.target === target && e.role === "member" && e.pass === "main")!;

  it("is whose things each read had in it, and which thing", () => {
    expect(main("GET /tasks/{id}", "own")).toMatchObject({ result: "allowed", holds: "own", got: { "task.id": { id: true }, "task.title": { of: IT, sent: true } } });
    expect(main("GET /me", "none")).toMatchObject({ holds: "own", got: { email: { of: ACCOUNT } } });
    expect(main("GET /tasks", "none")).toMatchObject({ holds: "own", got: { "[].title": { of: "tasks" } } });
    expect(main("GET /tasks/{id}/empty", "own")).toMatchObject({ holds: "nothing", got: {} });
  });

  it("isn't said of what's refused, of somebody signed out, or of a write", () => {
    const tries = kept.map!.result.tries;
    expect(tries.filter((t) => t.action === "POST /tasks" && t.result === "allowed").length).toBeGreaterThan(0);
    for (const t of tries.filter((x) => x.request.method !== "GET" || ["denied", "rejected"].includes(x.result) || x.role === "anonymous")) expect([t.holds, t.got], `${t.request.method} ${t.request.path} as ${t.caller}`).toEqual([undefined, undefined]);
  });

  it("goes in the lock that contribute saves", () => {
    const saved = JSON.parse(formatLock(kept.map!.written.lock)) as { entries: ReturnType<typeof entriesOf> };
    expect(saved.entries.find((e) => e.id === main("GET /tasks/{id}", "own").id)).toMatchObject({ holds: "own", got: { "task.title": { of: IT } } });
  });

  it("isn't kept by an ordinary run", async () => {
    const o = await run(false);
    expect(o.map!.result.tries.length).toBeGreaterThan(0);
    expect([...o.map!.result.tries, ...entriesOf(o)].filter((t) => t.holds || t.got)).toEqual([]);
  }, 60_000);
});

describe("three of everybody's own records", () => {
  it("are each read before anything else is tried, and aren't all alike", async () => {
    const task = entriesOf(await run(true)).find((e) => e.action === "GET /tasks/{id}" && e.target === "own" && e.role === "member" && e.pass === "main")!;
    expect(task.fresh).toHaveLength(3);
    for (const one of task.fresh!) expect(one).toMatchObject({ "task.id": { id: true, asked: true }, "task.title": { of: IT, tells: true }, "task.hours": { kept: true } });
    expect(new Set(task.fresh!.map((one) => one!["task.hours"]!.print)).size).toBe(3);
  }, 60_000);

  it("have other numbers and the other yes or no, and the same ids", () => {
    const body = { title: "a", hours: 2, price: 1.5, done: true, project_id: 7, parentId: 8, tags: [1] };
    expect(varied(body, 1)).toEqual({ ...body, hours: 3, done: false });
    expect(varied(body, 2)).toEqual({ ...body, hours: 4 });
    expect(varied("text", 1)).toBe("text");
  });

  it("show a write to one of them that does something to another", async () => {
    const all = TASKS().replace("tasks[at] = undefined;", "tasks.forEach((t, i) => t && t.owner === tasks[at]?.owner && t.id !== tasks[at].id && (tasks[i] = undefined)); tasks[at] = undefined;");
    const deletes = async (main: string) => entriesOf(await runAuto({ cwd: smallApp(main), env: {}, yes: true, keepAnswers: true })).find((e) => e.action === "DELETE /tasks/{id}" && e.target === "own" && e.role === "member" && e.pass === "main")!;
    expect((await deletes(all)).beside).toBe("gone");
    expect((await deletes(TASKS())).beside).toBeUndefined();
  }, 60_000);
});
