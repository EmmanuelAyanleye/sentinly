// From an answer to what's kept of it, on a real run: whose things were in each read, and which thing each
// field came from. Only contribute keeps that, for telling later whether a fix still gives people theirs.
import { beforeAll, describe, expect, it } from "vitest";
import { runAuto, type AutoOutcome } from "../src/commands/auto.js";
import { formatLock } from "../src/lock/file.js";
import { varied } from "../src/run/main-pass.js";
import { ACCOUNT, IT, movedToNow } from "../src/run/things.js";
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
    expect(changed).toEqual({ "DELETE /tasks/{id} own": [{ kind: "badges", did: "changed", fields: ["points"] }] });
    expect(plain).toEqual({ "POST /ping none": [{ kind: "badges", did: "gone" }] });
    expect(made["POST /tasks none"]).toEqual([{ kind: "badges", did: "gone" }]);
  }, 90_000);

  it("show a write to one of them that does something to another", async () => {
    const all = TASKS().replace("tasks[at] = undefined;", "tasks.forEach((t, i) => t && t.owner === tasks[at]?.owner && t.id !== tasks[at].id && (tasks[i] = undefined)); tasks[at] = undefined;");
    const deletes = async (main: string) => entriesOf(await runAuto({ cwd: smallApp(main), env: {}, yes: true, keepAnswers: true })).find((e) => e.action === "DELETE /tasks/{id}" && e.target === "own" && e.role === "member" && e.pass === "main")!;
    expect((await deletes(all)).beside).toEqual([{ kind: "tasks", did: "gone" }]);
    expect((await deletes(TASKS())).beside).toBeUndefined();
  }, 60_000);

  /** What deleting one of their own tasks does to anything else, when it does this too. */
  const besides = async (what: string) => {
    // Bills have fields the app fills in itself. Everybody can see their own account, and what's in there of theirs is counted.
    const more = `const bills = [];
app.get("/me", (req, res) => (req.user ? res.json(200, { user: { id: req.user.id, email: req.user.email, name: req.user.name, role: req.user.role ?? "member", tasks: tasks.filter((t) => t?.owner === req.user.id).length } }) : res.json(401, {})));
app.get("/bills", (req, res) => (req.user ? res.json(200, bills.filter((b) => b.owner === req.user.id)) : res.json(401, {})));
app.post("/bills", (req, res) => {
  if (!req.user) return res.json(401, {});
  const { label, points } = req.body;
  if (!label || typeof points !== "number") return res.json(400, { error: "label and points are needed" });
  bills.push({ id: bills.length + 1, label, points, paid: 0, state: "open", due: "2020-01-01", touched_at: "2020-01-01T00:00:00Z", looks: 0, owner: req.user.id });
  res.json(201, bills.at(-1));
});
app.get("/bills/:id", (req, res) => { const b = bills.find((x) => x.id === Number(req.params.id) && x.owner === req.user?.id); return b ? res.json(200, { ...b, looks: ++b.looks }) : res.json(404, {}); });
server.listen`;
    const main = TASKS().replace("server.listen", more);
    return entriesOf(await runAuto({ cwd: smallApp(main.replace("tasks[at] = undefined;", `const me = req.user.id; ${what} tasks[at] = undefined;`)), env: {}, yes: true, keepAnswers: true })).find((e) => e.action === "DELETE /tasks/{id}" && e.target === "own" && e.role === "member" && e.pass === "main")!.beside;
  };

  it("show a change to a field that Sentinly never sent, and not one of the clock or of a counter", async () => {
    const mine = async (what: string) => (await besides(`bills.forEach((b) => b.owner === me && (${what}));`))?.filter((b) => b.kind === "bills");
    expect(await Promise.all([mine("b.paid = 1"), mine("b.due = '2021-06-01'"), mine("b.touched_at = new Date().toISOString()")])).toEqual([[{ kind: "bills", did: "changed", fields: ["paid"] }], [{ kind: "bills", did: "changed", fields: ["due"] }], []]);
  }, 90_000);

  it("show a write that does something to somebody else, or to anybody's account", async () => {
    const always = { kind: ACCOUNT, did: "changed", fields: ["tasks"] };
    const all = await Promise.all([
      besides(""),
      besides("tasks.forEach((t, i) => t && t.owner !== me && (tasks[i] = undefined));"),
      besides("bills.forEach((b) => b.owner !== me && (b.owner = 0));"),
      besides("req.user.role = 'admin';"),
      besides("users.forEach((u) => u.id !== me && (u.name = 'Somebody Else'));"),
    ]);
    expect(all).toEqual([
      // How many tasks they have, which goes with the task.
      [always],
      [always, { kind: "tasks", did: "gone", other: true }, { ...always, other: true }],
      [always, { kind: "bills", did: "gone", other: true }],
      [{ ...always, fields: ["role", "tasks"] }],
      [always, { kind: ACCOUNT, did: "changed", other: true, fields: ["name"] }],
    ]);
  }, 90_000);
});

describe("a look after a write that's answered 429", () => {
  it("says nothing about what the write did, and isn't taken for a record that's gone", async () => {
    // Asked again three times, and it's 429 each time.
    const badges = `const badges = [];
app.post("/badges", (req, res) => {
  if (!req.user) return res.json(401, {});
  const { label } = req.body;
  if (!label) return res.json(400, { error: "label is needed" });
  badges.push({ id: badges.length + 1, label, owner: req.user.id });
  res.json(201, badges.at(-1));
});
app.get("/badges/:id", (req, res) => {
  if (limited > 0) { limited--; res.setHeader("Retry-After", "0"); return res.json(ANSWER, {}); }
  const b = badges.find((x) => x.id === Number(req.params.id) && x.owner === req.user?.id);
  return b ? res.json(200, b) : res.json(404, {});
});
server.listen`;
    const beside = async (answer: number, times: number) => {
      const main = TASKS("let limited = 0;").replace("server.listen", badges.replace("ANSWER", String(answer))).replace("tasks[at] = undefined;", `tasks[at] = undefined; limited = ${times};`);
      expect(main).toContain(`limited = ${times};`);
      const all = entriesOf(await runAuto({ cwd: smallApp(main), env: {}, yes: true, keepAnswers: true }));
      return all.find((e) => e.action === "DELETE /tasks/{id}" && e.target === "own" && e.role === "member" && e.pass === "main")!;
    };
    const [busy, gone] = await Promise.all([beside(429, 4), beside(404, 1)]);
    expect(busy).toMatchObject({ result: "allowed", status: 200 });
    expect(busy.beside).toBeUndefined();
    // The same look, answered with something that does say it's gone.
    expect(gone.beside).toEqual([{ kind: "badges", did: "gone" }]);
  }, 60_000);
});

describe("records made to see what moves by itself", () => {
  it("don't look like the ones that were there: their numbers still tell those apart", async () => {
    // Nothing but a number in it, and it's tried after the tasks. How many tasks there are changes with a delete, so everything is looked at.
    const marks = `const marks = [];
app.get("/me", (req, res) => (req.user ? res.json(200, { id: req.user.id, email: req.user.email, tasks: tasks.filter((t) => t?.owner === req.user.id).length }) : res.json(401, {})));
app.post("/zmarks", (req, res) => {
  if (!req.user) return res.json(401, {});
  const { level } = req.body;
  if (typeof level !== "number") return res.json(400, { error: "level must be a number" });
  marks.push({ id: marks.length + 1000, level, owner: req.user.id });
  res.json(201, marks.at(-1));
});
app.get("/zmarks/:id", (req, res) => { const m = marks.find((x) => x.id === Number(req.params.id) && x.owner === req.user?.id); return m ? res.json(200, m) : res.json(404, {}); });
server.listen`;
    const o = await runAuto({ cwd: smallApp(TASKS().replace("server.listen", marks)), env: {}, yes: true, keepAnswers: true });
    const read = entriesOf(o).find((e) => e.action === "GET /zmarks/{id}" && e.target === "own" && e.role === "member" && e.pass === "main")!;
    expect(o.map!.result.records.filter((r) => r.resource === "zmarks" && r.owner === "member 1").length).toBeGreaterThan(3);
    expect(read.got!.level).toMatchObject({ kept: true, tells: true });
  }, 60_000);
});

describe("a time that moved", () => {
  const moved = (field: string, was: unknown, is: unknown) => movedToNow(field, JSON.stringify(was), JSON.stringify(is));
  const now = () => new Date().toISOString();
  it("to about now is the clock's doing, and any other time isn't", () => {
    for (const [field, was, is] of [["updated_at", "2020-01-01T00:00:00Z", now()], ["items[].last_read", "2020-01-01 10:00:00", now().slice(0, 19).replace("T", " ")], ["seen", 1_600_000_000, Math.floor(Date.now() / 1000)], ["seen", 1_600_000_000_000, Date.now()], ["age", "2 minutes ago", "just now"]] as const) expect(moved(field, was, is), field).toBe(true);
    for (const [field, was, is] of [["due_date", "2026-01-01", "2020-01-01"], ["paid_at", null, now()], ["title", "a", "b"], ["days", 3, 4], ["on", false, true]] as const) expect(moved(field, was, is), field).toBe(false);
    expect(movedToNow("seen_at", undefined, JSON.stringify(now()))).toBe(false);
  });
});
