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

  it("show a write that does something to their records of another kind, whatever the write is about", async () => {
    const badges = `const badges = [];
app.get("/badges", (req, res) => (req.user ? res.json(200, badges.filter((b) => b.owner === req.user.id)) : res.json(401, {})));
app.post("/badges", (req, res) => {
  if (!req.user) return res.json(401, {});
  const { label, points } = req.body;
  if (!label || typeof points !== "number") return res.json(400, { error: "label and points are needed" });
  badges.push({ id: badges.length + 1, label, points, seen: 0, owner: req.user.id });
  res.json(201, badges.at(-1));
});
app.get("/badges/:id", (req, res) => { const b = badges.find((x) => x.id === Number(req.params.id) && x.owner === req.user?.id); return b ? res.json(200, { ...b, seen: ++b.seen }) : res.json(404, {}); });
app.post("/ping", (req, res) => (req.user ? res.json(200, { ok: true }) : res.json(401, {})));
server.listen`;
    const main = TASKS().replace("server.listen", badges);
    const does = async (from: string, to: string) => {
      expect(main).toContain(from);
      const all = entriesOf(await runAuto({ cwd: smallApp(main.replace(from, to)), env: {}, yes: true, keepAnswers: true }));
      return Object.fromEntries(all.filter((e) => e.role === "member" && e.pass === "main" && e.beside).map((e) => [`${e.action} ${e.target}`, e.beside]));
    };
    const wipe = "for (let i = badges.length; i--; ) if (badges[i].owner === req.user.id) badges[i].owner = 0;";
    const lower = "for (const b of badges) if (b.owner === req.user.id) b.points = -1;";
    const [none, gone, changed, plain, made] = await Promise.all([
      // It counts how often it was looked at, and that's no change to what was saved.
      does("tasks[at] = undefined;", "tasks[at] = undefined;"),
      does("tasks[at] = undefined;", `tasks[at] = undefined; ${wipe}`),
      does("tasks[at] = undefined;", `tasks[at] = undefined; ${lower}`),
      does('app.post("/ping", (req, res) => (req.user ? res.json(200, { ok: true })', `app.post("/ping", (req, res) => (req.user ? ((() => { ${wipe} })(), res.json(200, { ok: true }))`),
      does("tasks.push(task);", `tasks.push(task); if (/^sn-mark-(?!explore)/.test(title) && !/-w\\d+$/.test(title)) { ${wipe} }`),
    ]);
    expect(none).toEqual({});
    expect(gone).toEqual({ "DELETE /tasks/{id} own": [{ kind: "badges", did: "gone" }] });
    expect(changed).toEqual({ "DELETE /tasks/{id} own": [{ kind: "badges", did: "changed" }] });
    expect(plain).toEqual({ "POST /ping none": [{ kind: "badges", did: "gone" }] });
    expect(made["POST /tasks none"]).toEqual([{ kind: "badges", did: "gone" }]);
  }, 90_000);

  it("show a write to one of them that does something to another", async () => {
    const all = TASKS().replace("tasks[at] = undefined;", "tasks.forEach((t, i) => t && t.owner === tasks[at]?.owner && t.id !== tasks[at].id && (tasks[i] = undefined)); tasks[at] = undefined;");
    const deletes = async (main: string) => entriesOf(await runAuto({ cwd: smallApp(main), env: {}, yes: true, keepAnswers: true })).find((e) => e.action === "DELETE /tasks/{id}" && e.target === "own" && e.role === "member" && e.pass === "main")!;
    expect((await deletes(all)).beside).toEqual([{ kind: "tasks", did: "gone" }]);
    expect((await deletes(TASKS())).beside).toBeUndefined();
  }, 60_000);
});
