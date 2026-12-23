// Guesses from the first run to the corrected one: asked about, shown, fixed, saved and used again.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { formatAuto, runAuto, type AutoOutcome } from "../src/commands/auto.js";
import { FixError } from "../src/commands/fix.js";
import { assumptionId } from "../src/config/assumptions.js";
import { smallApp, TASKS } from "./small-app.js";

// Tasks anyone can read, signed in or not.
const OPEN = TASKS().replace('if (!req.user) return res.json(401, {});\n  return task && task.owner === req.user.id ?', "return task ?");
const READ = "GET /tasks/{id}";
const SAYS_PUBLIC = { "README.md": "| Route | Who |\n|---|---|\n| `GET /tasks/:id` | Anyone |\n" };
const DISAGREE = { ...SAYS_PUBLIC, "docs/API.md": "| Route | Auth |\n|---|---|\n| `GET /tasks/:id` | owner |\n" };
const run = (dir: string, more = {}) => runAuto({ cwd: dir, env: {}, yes: true, ...more });
const yml = (dir: string) => parse(readFileSync(join(dir, "sentinly.yml"), "utf8")) as Record<string, any>;
const page = (dir: string) => readFileSync(join(dir, "sentinly/report.html"), "utf8");
const the = (o: AutoOutcome, about = READ) => o.assumptions.find((a) => a.about === about)!;
const redActions = (o: AutoOutcome) => new Set((o.map?.written.lock.entries ?? o.check!.now).filter((e) => e.colour === "red").map((e) => e.action));

describe("Sentinly's guesses", () => {
  it("uses a sure one without asking, shows it, and takes a correction for good", async () => {
    const dir = smallApp(OPEN, SAYS_PUBLIC);
    const asked: string[] = [];
    const first = await run(dir, { yes: false, ask: async (q: string) => (asked.push(q), "") });
    expect(asked).toEqual([]);
    expect(redActions(first)).not.toContain(READ);
    // Not in the findings, so it has to be in the assumptions, with what's at stake.
    expect(the(first)).toMatchObject({ decided: true, confidence: "high", by: "guess" });
    expect(the(first).hides).toBeGreaterThan(0);
    const html = page(dir);
    expect(html.indexOf('id="assumptions"')).toBeGreaterThan(0);
    expect(html.indexOf('id="assumptions"')).toBeLessThan(html.indexOf('id="findings"'));
    expect(html).toContain(`data-id="${the(first).id}"`);
    expect(html).toContain("README.md says &quot;Anyone&quot;");
    expect(html).toContain("1 guess to check");
    expect(formatAuto(first)).toContain("Sentinly made 1 guess about what's public. Check them in the report.");
    expect(yml(dir)).toMatchObject({ public: [READ], assumptions: { public: { [READ]: { public: true, confidence: "high", by: "guess" } } } });

    // Somebody approved the map while it was still public.
    const lockFile = join(dir, "sentinly/sentinly.lock");
    const lock = JSON.parse(readFileSync(lockFile, "utf8")) as { entries: Array<Record<string, any>> };
    for (const e of lock.entries) Object.assign(e, { approved: true, verdict: "expected" });
    writeFileSync(lockFile, JSON.stringify(lock, null, 2));

    const fixed = await run(dir, { fix: [the(first).id] });
    expect(redActions(fixed)).toContain(READ);
    // As many as it said, and what was approved as public isn't approved as a hole.
    const red = fixed.check!.now.filter((e) => e.colour === "red").length - first.map!.written.lock.entries.filter((e) => e.colour === "red").length;
    expect(red).toBe(the(first).hides);
    const kept = (JSON.parse(readFileSync(lockFile, "utf8")) as typeof lock).entries;
    const now = kept.filter((e) => e.action === READ && e.colour === "red");
    expect(now.length).toBeGreaterThan(0);
    expect(now.every((e) => !e.approved && e.verdict === "unreviewed")).toBe(true);
    expect(kept.filter((e) => e.action === "GET /tasks").every((e) => e.approved)).toBe(true);
    expect(formatAuto(fixed)).toContain("read a member's task");
    expect(fixed.check!.changes).toEqual([]);
    expect(yml(dir).public).toBeUndefined();
    expect(yml(dir).assumptions.public[READ]).toMatchObject({ public: false, by: "you" });

    // The same command again doesn't undo it, and neither does a plain run. Nobody is asked.
    const twice = await run(dir, { fix: [the(first).id] });
    expect(twice.saved![0]).toContain("Already saved");
    const later = await run(dir, { yes: false, ask: async (q: string) => (asked.push(q), "y") });
    expect(asked).toEqual([]);
    expect(redActions(later)).toContain(READ);
    expect(the(later)).toMatchObject({ decided: false, by: "you" });
  }, 60_000);

  it("counts one it isn't sure about as not public when nobody can answer", async () => {
    const dir = smallApp(OPEN, DISAGREE);
    const o = await run(dir);
    expect(redActions(o)).toContain(READ);
    expect(the(o)).toMatchObject({ decided: false, confidence: "low", by: "guess" });
    expect(formatAuto(o)).toContain(`1 is unsure. Check them in the report.\n  ? ${READ} counts as not public. If it's meant to be: npx sentinly --fix ${the(o).id}`);
    expect(page(dir)).toContain('class="sure low">Unsure');
    // It is meant to be: the same command turns it off everywhere.
    const fixed = await run(dir, { fix: [the(o).id] });
    expect(redActions(fixed)).not.toContain(READ);
    expect(yml(dir).public).toEqual([READ]);
  }, 60_000);

  it("asks only about what it isn't sure of, saves the answer, and Enter leaves it unsure", async () => {
    const answered = async (answer: string) => {
      const dir = smallApp(OPEN, DISAGREE);
      const asked: string[] = [];
      const o = await run(dir, { yes: false, ask: async (q: string) => (asked.push(q), answer) });
      return { dir, asked, o };
    };
    const [enter, yes, no] = await Promise.all([answered(""), answered("y"), answered("n")]);
    expect(enter.asked).toEqual([`  Anyone can see any task (${READ}), without signing in. On purpose? (y/n) `]);
    expect(the(enter.o)).toMatchObject({ decided: false, confidence: "low", by: "guess" });
    expect(the(yes.o)).toMatchObject({ decided: true, by: "you" });
    expect(redActions(yes.o)).not.toContain(READ);
    expect(the(no.o)).toMatchObject({ decided: false, by: "you" });
    expect(redActions(no.o)).toContain(READ);
    expect(formatAuto(no.o)).not.toContain("Sentinly made");
  }, 60_000);

  it("changes nothing for an id it doesn't know, or one that's both right and wrong", async () => {
    const dir = smallApp(OPEN);
    await expect(run(dir, { fix: ["a0000000"] })).rejects.toThrow("hasn't mapped this app");
    const o = await run(dir);
    const before = [readFileSync(join(dir, "sentinly.yml"), "utf8"), readFileSync(join(dir, "sentinly/sentinly.lock"), "utf8")];
    const bad = await run(dir, { fix: [the(o).id, "a0000000"] }).catch((e: unknown) => e as Error);
    expect(bad).toBeInstanceOf(FixError);
    expect((bad as Error).message).toContain(`${the(o).id}  ${READ} is not public on purpose`);
    await expect(run(dir, { fix: [the(o).id], right: [the(o).id] })).rejects.toThrow("both right and wrong");
    // One id says it's public, the other that it isn't. Marking both wrong can't be meant.
    await expect(run(dir, { fix: [assumptionId(READ, true), assumptionId(READ, false)] })).rejects.toThrow(`two different things about ${READ}`);
    expect([readFileSync(join(dir, "sentinly.yml"), "utf8"), readFileSync(join(dir, "sentinly/sentinly.lock"), "utf8")]).toEqual(before);
  }, 60_000);

  it("--right settles a guess, and comments in sentinly.yml stay", async () => {
    const dir = smallApp(OPEN, SAYS_PUBLIC);
    const id = the(await run(dir)).id;
    writeFileSync(join(dir, "sentinly.yml"), `# mine\n${readFileSync(join(dir, "sentinly.yml"), "utf8")}`);
    const o = await run(dir, { right: [id] });
    expect(the(o)).toMatchObject({ decided: true, by: "you" });
    expect(formatAuto(o)).not.toContain("Sentinly made");
    expect(readFileSync(join(dir, "sentinly.yml"), "utf8")).toMatch(/^# mine\n/);
  }, 60_000);

  it("never makes something public by itself that opened up after the first run", async () => {
    const dir = smallApp(TASKS(), SAYS_PUBLIC);
    await run(dir);
    writeFileSync(join(dir, "src/main.js"), OPEN);
    const o = await run(dir);
    expect(o.exit).toBe(1);
    expect(redActions(o)).toContain(READ);
    expect(the(o)).toMatchObject({ decided: false, confidence: "low" });
    expect(yml(dir).public).toBeUndefined();
    // Shown, with an id that works.
    const fixed = await run(dir, { fix: [the(o).id] });
    expect(redActions(fixed)).not.toContain(READ);
  }, 60_000);

  // One hole, and one thing in the project that has a public word in it without meaning it.
  const HOLE = (comment = "", more = "") => TASKS().replace('app.post("/tasks"', `${comment}\napp.get("/all-tasks", (req, res) => res.json(200, tasks.filter(Boolean)));\n${more}\napp.post("/tasks"`).replace("if (at === -1)", "if (at === -1 || tasks[at].owner !== req.user.id)");
  it("never lets a word hide a hole", async () => {
    const table = (cell: string) => ({ "README.md": `| Route | Who |\n|---|---|\n| \`GET /all-tasks\` | ${cell} |\n` });
    const contact = 'app.get("/tasks/:id/contact", (req, res) => { const t = tasks.find((x) => x && x.id === Number(req.params.id)); return t ? res.json(200, { contact: t.title }) : res.json(404, {}); });';
    const cases: Array<[string, Record<string, string>, string?]> = [
      [HOLE("// staff only, not public"), {}], [HOLE("// no auth yet"), {}], [HOLE("// Admin: list everyone's tasks"), {}], [HOLE(), table("Anyone with an account")],
      [HOLE(), { "README.md": "Anyone can sign up, add a task and view their all tasks later.\n" }], [HOLE("", contact), {}, "GET /tasks/{id}/contact"],
      // Somebody else's comment, a "no" about something else, a "no" after "Public", a word that also names a list, and something else that anyone can do.
      [
        HOLE().replace("const users = [], tasks = [];", 'import { tasks } from "./store.js";\nimport * as titles from "./a-titles.js";\nimport * as everything from "./everything.js";\nconst users = [];').replace("(req, res) => res.json(200, tasks.filter(Boolean)));", 'everything.list);\napp.get("/titles", titles.list);'),
        {
          "src/store.js": "export const tasks = [];\n",
          "src/a-titles.js": 'import { tasks } from "./store.js";\n// Public: the titles\nexport const list = (req, res) => res.json(200, tasks.length);\n',
          "src/everything.js": 'import { tasks } from "./store.js";\nexport const list = (req, res) => res.json(200, tasks.filter(Boolean));\n',
        },
      ],
      [HOLE(), { "README.md": table("No")["README.md"].replace("Who", "Requires admin") }], [HOLE("// Public: no"), {}], [HOLE("// Public endpoint. Callers send a token."), {}],
      [HOLE().replace('"/all-tasks"', '"/feed"'), {}, "GET /feed"], [HOLE(), { "README.md": "`GET /all-tasks`: anyone can ask the front desk to run it.\n" }],
    ];
    // Three at a time: each one starts its own copy.
    for (let i = 0; i < cases.length; i += 3) {
      const some = cases.slice(i, i + 3);
      await Promise.all(some.map(async ([main, files, action = "GET /all-tasks"]) => {
        const o = await run(smallApp(main, files));
        expect([main, files, redActions(o).has(action)]).toEqual([main, files, true]);
        expect(formatAuto(o)).not.toContain("Nothing looks risky");
      }));
    }
  }, 120_000);

  it("doesn't call it clean when only a guess keeps it clean", async () => {
    const dir = smallApp(OPEN.replace("if (at === -1)", "if (at === -1 || tasks[at].owner !== req.user.id)"), SAYS_PUBLIC);
    const o = await run(dir);
    expect(redActions(o).size).toBe(0);
    expect(formatAuto(o)).toContain("Nothing looks risky, as long as Sentinly's guesses are right.");
    expect(page(dir)).toContain("Nothing looks risky, if Sentinly&#39;s guesses are right");
  }, 60_000);
});
