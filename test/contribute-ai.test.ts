// What `sentinly contribute` does with an AI key, with somebody answering in the AI's place.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { formatContribute, formatShow, rewordDraft, runContribute, runShow, type ContributeOptions } from "../src/commands/contribute.js";
import { runVerify } from "../src/commands/contribute-fix.js";
import type { BackendInput, Case } from "../src/firebase/backend.js";
import { NotStartedError } from "../src/contribute/source.js";
import type { Tested, TestInput } from "../src/contribute/test.js";
import type { LockEntry } from "../src/lock/entries.js";
import { clone, entry } from "./clone.js";
import { fakeAi, type AiRequest, type Say } from "./fake-ai.js";
import { tempDir } from "./helpers.js";

const EXPRESS = { "package.json": JSON.stringify({ scripts: { start: "node server.js" }, dependencies: { express: "5" } }), "server.js": 'app.get("/notes", all);\napp.get("/notes/:id", (req, res) => res.json({}));\napp.post("/login", login);\napp.post("/signup", signup);\n', "README.md": "A public board for notes.\n" };

const tested = (entries: LockEntry[]): Tested => ({
  config: "version: 1\n",
  lock: { entries } as Tested["lock"],
  result: { roles: ["anonymous", "user"], actions: ["GET /notes"], tries: [], skipped: [], leftovers: [], records: [], accounts: [] } as unknown as Tested["result"],
  assumptions: [],
  firebase: false,
});

const readdirOnly = (dir: string): string => readdirSync(dir)[0]!;

async function go(say: Say, over: Partial<ContributeOptions> & { files?: Record<string, string>; test?: (input: TestInput, ask?: (q: string) => Promise<string>) => Promise<Tested> } = {}) {
  const { files = EXPRESS, test = async () => tested([entry({})]), ...options } = over;
  const server = await fakeAi(say);
  const cwd = clone(tempDir(files));
  const home = tempDir();
  const said: string[] = [];
  const inputs: TestInput[] = [];
  try {
    const outcome = await runContribute({ cwd, home, yes: true, askAi: async () => "y", log: (l) => said.push(l), docker: async () => undefined, env: { SENTINLY_AI_URL: server.url, SENTINLY_AI_MODEL: "small" }, runs: (_repo, use) => use(async (input, hooks) => (inputs.push(input), test(input, hooks.ask))), ...options }).catch((err: Error) => err);
    return { outcome, said: said.join("\n"), asked: server.asked as AiRequest[], inputs, cwd, home };
  } finally {
    await server.close();
  }
}

describe("AI in setting up", () => {
  const question = "  Anyone can see everyone's notes (GET /notes), without signing in. On purpose? (y/n) ";

  it("gives its view of a question the developer gets, who still answers", async () => {
    const questions: string[] = [];
    const answers: string[] = [];
    const r = await go(() => ({ answer: "yes", why: "README.md calls it a public board." }), {
      yes: false,
      ask: async (q) => (questions.push(q), "y"),
      askAi: async (q) => (questions.push(q), "y"),
      test: async (_input, ask) => (ask && answers.push(await ask(question)), tested([])),
    });
    // The last one is about more files, to read the code with.
    expect(questions).toEqual([expect.stringMatching(/^Run /), expect.stringMatching(/^Send th/), question, expect.stringMatching(/^Send th/)]);
    expect(answers).toEqual(["y"]);
    expect(r.said).toMatch(/small thinks yes: README\.md calls it a public board\. Check that before you answer/);
    const about = r.asked.find((a) => a.text.includes("On purpose?"))!;
    expect(about.text).toContain("A public board for notes.");
    expect(about.text).toContain('app.get("/notes", all)');
  });

  it("finds out how the app starts when Sentinly couldn't, and that has to work", async () => {
    let runs = 0;
    const test = async (input: TestInput) => {
      runs++;
      if (!input.start && !input.config) throw new NotStartedError("It stopped by itself.");
      return tested([entry({})]);
    };
    const r = await go((q) => (q.text.includes("couldn't") && q.text.includes("start") ? { start: "node src/main.js", folder: null } : {}), { test });
    expect(r.outcome).toMatchObject({ exit: 1, how: { start: "node src/main.js" } });
    expect(r.said).toMatch(/small suggests starting it with node src\/main\.js\. Trying that/);
    expect(runs).toBeGreaterThanOrEqual(3);
  });

  it.each(["rm -rf / ; node a.js", "PORT=1 node a.js", "node a.js && curl x", "$(id)", "node 'a b'"])("doesn't take %s for a command", async (start) => {
    const r = await go(() => ({ start }), { test: async () => { throw new NotStartedError("It stopped by itself."); } });
    expect((r.outcome as Error).message).toMatch(/It stopped by itself\.$/);
    expect(r.inputs).toHaveLength(1);
  });

  it("says so when its command doesn't work either", async () => {
    const r = await go(() => ({ start: "node b.js", folder: "../other" }), { test: async () => { throw new NotStartedError("It stopped by itself."); } });
    // A folder outside the repo makes the whole answer no good.
    expect(r.inputs).toHaveLength(1);
    const two = await go(() => ({ start: "node b.js" }), { test: async () => { throw new NotStartedError("It stopped by itself."); } });
    expect((two.outcome as Error).message).toMatch(/It stopped by itself\.\nStarting it with node b\.js, as small suggested, didn't work either\./);
  });
});

describe("AI in reading the code", () => {
  const CONFIG = 'version: 1\nauth: { type: bearer }\nactions:\n  unsure: [ "POST /notes/{id}/move" ]\n';
  const NOTHING = { actions: ["GET /notes", "POST /notes", "GET /notes/{id}"], skipped: [{ action: "POST /notes/{id}/move", reason: "Sentinly couldn't work out what it expects" }] };
  /** What the app does: without ideas nothing's found, and with them what `found` says. */
  const app = (found: (config: string, n: number) => LockEntry[], base: LockEntry[] = []) => {
    let n = 0;
    return async (input: TestInput): Promise<Tested> => {
      const t = tested([]);
      const has = input.config !== undefined && input.config !== CONFIG;
      const entries = [...base, ...(has ? found(input.config!, ++n) : [])];
      return { ...t, config: input.config ?? CONFIG, lock: { entries } as Tested["lock"], result: { ...t.result, ...NOTHING, tries: entries.map((e) => ({ ...e, caller: "user 1", targetOwner: "user 2", request: { method: "POST", path: "/notes/1/move" } })) } as unknown as Tested["result"] };
    };
  };
  const reading = (ideas: unknown[]): Say => (q) => (q.text.includes("Suggest up to") ? { ideas } : {});
  const MOVE = { kind: "body", action: "POST /notes/:id/move", body: { to: "{marker}" }, why: "The move handler never looks at who owns the note.", file: "server.js", line: 2 };
  const moved = entry({ action: "POST /notes/{id}/move" });
  const extra = (stuck: string[], action = "POST /notes") => entry({ action, target: "none", pass: "extra_fields", stuck, why: `extra field stuck: ${stuck.join(", ")}` });
  type Done = Exclude<Awaited<ReturnType<typeof runContribute>>, Error>;

  it("tries an idea twice, and only then is it a hole", async () => {
    const r = await go(reading([MOVE]), { test: app(() => [moved]) });
    const o = r.outcome as Done;
    expect(r.inputs).toHaveLength(4);
    expect(r.inputs[2]!.config).toMatch(/extra:\s+- POST \/notes\/\{id\}\/move/);
    expect(r.inputs[2]!.config).toContain('to: "{marker}"');
    expect(o.holes.map((h) => h.action)).toEqual(["POST /notes/{id}/move"]);
    expect(o.ideas).toEqual({ by: "small", tried: [expect.objectContaining({ result: "shown", place: { file: "server.js", line: 2 } })] });
    expect(o.reports[0]!.draft.credit).toMatch(/An AI \(small\) suggested trying this, and the test showed what happens\.$/);
    // What was seen went along, and so did the code.
    const asked = r.asked.find((a) => a.text.includes("Suggest up to"))!.text;
    expect(asked).toContain("couldn't work out what it expects");
    expect(asked).toContain('app.get("/notes/:id"');
    // A fix is checked with the idea in it.
    expect(readFileSync(join(o.folder, "sentinly.yml"), "utf8")).toContain('to: "{marker}"');
  });

  it("drops one that only happened once", async () => {
    const r = await go(reading([MOVE]), { test: app((_c, n) => (n === 1 ? [moved] : [])) });
    const o = r.outcome as Done;
    expect(o.holes).toEqual([]);
    expect(o.exit).toBe(0);
    expect(o.dropped).toHaveLength(1);
    expect(o.ideas!.tried[0]!.result).not.toBe("shown");
  });

  it("lists what can't be tested as worth reading, with no draft", async () => {
    const r = await go(reading([{ kind: "read", why: "The nightly job trusts whatever is in a note.", file: "server.js", line: 3 }, { kind: "read", why: "Something about no file at all." }]), { test: app(() => [moved]) });
    const o = r.outcome as Done;
    expect(r.inputs).toHaveLength(2);
    expect([o.holes, o.unsettled, o.reports, o.exit]).toEqual([[], [], [], 0]);
    expect(o.ideas!.tried).toEqual([expect.objectContaining({ result: "untested", why: "The nightly job trusts whatever is in a note." })]);
    expect(formatContribute(o)).toMatch(/Worth reading, from small\. No test showed this, so it isn't a finding:\n  - server\.js:3 {2}The nightly job/);
  });

  it("leaves it to a person whether a field with an ordinary name is anybody's to set", async () => {
    const r = await go(reading([{ kind: "field", fields: ["featured"], why: "Featured notes are on the front page.", file: "server.js", line: 4 }]), { test: app(() => [extra(["featured"])]) });
    const o = r.outcome as Done;
    expect(o.holes).toEqual([]);
    expect(o.exit).toBe(0);
    expect(o.unsettled).toEqual([expect.objectContaining({ kind: "field", about: "featured" })]);
    expect(formatContribute(o)).toContain("Fine if anybody may choose featured.");
  });

  it("doesn't let an idea change what was found without it", async () => {
    const base = [entry({}), extra(["role"])];
    const r = await go(reading([{ kind: "field", fields: ["colour"], why: "The colour is saved as it's sent.", file: "server.js", line: 4 }]), { test: app(() => [extra(["colour", "role"])], base.slice(0, 1).concat(base[1]!)) });
    const o = r.outcome as Done;
    expect(o.holes.map((h) => h.action).sort()).toEqual(["GET /notes/{id}", "POST /notes"]);
    expect(o.holes.flatMap((h) => h.entries.flatMap((e) => e.stuck ?? []))).toEqual(["role"]);
    expect(o.unsettled).toEqual([]);
    expect(readFileSync(join(o.folder, "sentinly.yml"), "utf8")).not.toContain("colour");
  });

  it("keeps what it has when the app doesn't run with the ideas in it", async () => {
    const r = await go(reading([MOVE]), { test: app(() => { throw new NotStartedError("It stopped by itself."); }, [entry({})]) });
    const o = r.outcome as Done;
    expect(o.holes).toHaveLength(1);
    expect(o.ideas!.tried[0]!.result).toBe("untested");
  });

  it("goes on without ideas that make no sense", async () => {
    const r = await go(reading([{ kind: "route", action: "GET /../../etc/passwd", why: "This goes outside the app." }, { kind: "field", fields: ["a b"], why: "Not a name for a field." }, { kind: "body", action: "POST /notes/{id}/move", body: { a: "x".repeat(4000) }, why: "Too long to send." }, "nothing"]), { test: app(() => [moved]) });
    expect(r.inputs).toHaveLength(2);
    expect((r.outcome as Done).ideas).toBeUndefined();
  });
});

describe("AI in reading a project's functions", () => {
  const REPO = { "firebase.json": '{ "firestore": { "rules": "firestore.rules" } }', "firestore.rules": "rules_version = '2';\nservice cloud.firestore {\n  match /databases/{database}/documents {\n    match /questions/{id} {\n      allow create: if request.auth != null;\n    }\n  }\n}\n", "functions/package.json": '{ "dependencies": { "firebase-functions": "6" } }', "functions/index.js": "exports.publish = onSchedule(\"every 5 minutes\", copyAll);\n" };
  const rule = { file: "firestore.rules", line: 5, match: "/questions/{id}", allow: "allow create: if request.auth != null", fix: "Say which fields may be sent." };
  const add = (over: Partial<LockEntry>) => entry({ action: "POST /questions", target: "own", op: "create", rule, ...over });
  const RULES = [add({ colour: "green", why: "allowed on its own record" }), add({ pass: "extras", colour: "yellow", why: "unsure: the rule accepts fields nobody named" }), add({ pass: "half", stuck: ["text"], colour: "yellow", why: "unsure: the rule accepts it without text, and backend code that reads it may fail" })];
  const job = (over: object) => ({ kind: "job", job: { run: "publish", collection: "questions", good: { askerId: "{me}", text: "{text}" }, ...over }, why: "It copies all of the question.", file: "functions/index.js", line: 1 });
  const FAKE = job({ tries: "fake", add: { answeredBy: "{other}" } });
  const STOPS = job({ tries: "stops", leave_out: ["text"] });
  const bad = { path: "questions/a-user1", fields: { askerId: "a-user1" }, write: {} };
  const shownFake: Case = { result: "shown", shown: { run: "publish", folder: "functions", tries: "fake", needs: [], bad, wrote: { path: "faqs/1", fields: { answeredBy: "b-user2" } }, names: ["answeredBy"], open: true } };
  const shownStop: Case = { result: "shown", shown: { run: "publish", folder: "functions", tries: "stops", needs: [], bad, good: { ...bad, path: "questions/b-user2" }, error: "TypeError: no text" } };
  const nothing: Case = { result: "nothing", refused: false, why: "publish gets past that record" };
  const rulesRun = async (): Promise<Tested> => ({ ...tested(RULES), config: "version: 1\nframework: firebase\nfirebase:\n  rules: firestore.rules\n", firebase: true });
  const scan = (ideas: object[], runs: Case[][] | Error, over: Partial<ContributeOptions> = {}) => {
    const given: BackendInput[] = [];
    return go((q) => (q.text.includes("Suggest up to") ? { ideas } : {}), { files: REPO as never, test: rulesRun, backend: async (i) => { given.push(i); if (runs instanceof Error) throw runs; return runs; }, ...over }).then((r) => ({ ...r, o: r.outcome as Exclude<typeof r.outcome, Error>, given }));
  };

  it("calls it a hole when the function did harm both times, instead of a rule to look at", async () => {
    const { o, given } = await scan([FAKE, STOPS], [[shownFake, shownStop], [shownFake, shownStop]]);
    expect(given).toEqual([{ rules: "firestore.rules", folder: "functions", ideas: [expect.objectContaining({ tries: "fake" }), expect.objectContaining({ tries: "stops" })] }]);
    expect(o.holes.map((h) => h.sentence)).toEqual(["A user can make publish write in somebody else's name, by putting answeredBy in a question they add.", "A user can stop publish for everyone, by adding a question without text."]);
    expect([o.looks, o.exit]).toEqual([[], 1]);
    expect(o.ideas!.tried.map((t) => t.result)).toEqual(["shown", "shown"]);
    const [fake, stop] = o.reports;
    expect(fake!.draft.proof).toContain("wrote `faqs/1`, which anybody can read");
    expect(fake!.draft.credit).toContain("An AI (small) suggested trying this");
    expect(stop!.draft.proof).toContain("failed: `TypeError: no text`");
    expect(stop!.draft.fix).toContain("have `publish` (`functions/index.js` line 1) go on with the next one");
    expect(stop!.draft.steps.lines.at(-2)!.code).toContain('(cd functions && FIRESTORE_EMULATOR_HOST=localhost:8080');
  });

  it("drops what happened once, and leaves the rule as it was", async () => {
    const { o } = await scan([STOPS], [[shownStop], [nothing]]);
    expect([o.holes, o.dropped.length, o.looks.length, o.exit]).toEqual([[], 1, 2, 0]);
  });

  it("lists it as worth reading when the functions don't start, or there's no Docker", async () => {
    for (const { o } of [await scan([FAKE], new NotStartedError("Its packages didn't install.")), await scan([FAKE], [[{ result: "untested", why: "The functions don't start: nothing.js" }], [nothing]]), await scan([FAKE], [], { backend: undefined })]) {
      expect([o.holes, o.exit]).toEqual([[], 0]);
      expect(o.ideas!.tried).toEqual([expect.objectContaining({ result: "untested" })]);
      expect(formatContribute(o)).toMatch(/Worth reading, from small\..*isn't a finding/);
    }
  });

  it("runs none of them without a key", async () => {
    const { o, given, asked } = await scan([FAKE], [[shownFake], [shownFake]], { env: {} });
    expect([given, asked, o.holes, o.looks.length, o.ideas]).toEqual([[], [], [], 2, undefined]);
  });

  it("checks a fix by running the function again", async () => {
    const { cwd, home } = await scan([STOPS], [[shownStop], [shownStop]]);
    writeFileSync(join(cwd, "functions", "index.js"), "// skips what it can't use\n");
    const again = (runs: Case[][]) => runVerify("1", { cwd, home, yes: true, docker: async () => undefined, runs: (_r, use) => use(rulesRun), backend: async () => runs });
    expect(await again([[nothing], [nothing]])).toMatchObject({ passed: true, hole: "closed", rows: [expect.objectContaining({ before: "allowed, and publish failed on it and did nothing for anybody else", after: "allowed, and nothing came of it: publish gets past that record" })] });
    expect(await again([[nothing], [shownStop]])).toMatchObject({ passed: false, hole: "open" });
    expect(await again([[{ result: "untested", why: "It fails on an ordinary record too" }], [nothing]])).toMatchObject({ passed: false, hole: "untested", exit: 2 });
    await expect(runVerify("1", { cwd, home, yes: true, docker: async () => undefined, runs: (_r, use) => use(rulesRun) })).rejects.toThrow(/only run with Docker/);
  });
});

describe("a yes to something else", () => {
  it("sends nothing to an AI: not --yes, and not a yes to running the project", async () => {
    for (const over of [{ yes: true }, { yes: false, ask: async () => "y" }]) {
      const r = await go(() => ({ ideas: [] }), { ...over, askAi: undefined });
      expect(r.outcome).toMatchObject({ exit: 1 });
      expect(r.asked).toEqual([]);
      expect(r.said).toMatch(/this goes to the model on this computer[^\n]*small: \d+ files?[^\n]*tokens/);
      expect(r.said).toMatch(/nothing was sent/);
    }
  });
});

describe("AI in writing", () => {
  const WORDS = { wrong: "Signed-in users can open notes that other people wrote.", matters: "Notes are private to whoever wrote them.", fix: "In `server.js` line 2, check the owner:\n\n```js\nif (note.owner !== req.user.id) return res.status(404).end();\n```" };
  const reword = async (answer: object, change?: (cwd: string) => void, over: Partial<ContributeOptions> = {}, files = EXPRESS) => {
    const r = await go(() => ({}), { files });
    change?.(r.cwd);
    const server = await fakeAi(() => answer);
    const said: string[] = [];
    const again = () => rewordDraft("1", { cwd: r.cwd, home: r.home, askAi: async () => "y", log: (l) => said.push(l), env: { SENTINLY_AI_URL: server.url, SENTINLY_AI_MODEL: "small" }, ...over });
    const before = runShow("1", r).report;
    await again();
    const after = runShow("1", r);
    await again();
    await server.close();
    return { before, after, asked: server.asked, said: said.join("\n"), text: formatShow(after), file: readFileSync(after.file, "utf8") };
  };

  it("words the draft and suggests a fix, and leaves the title, the steps and the proof", async () => {
    const r = await reword(WORDS);
    const { draft } = r.after.report;
    expect(draft).toMatchObject({ ...WORDS, ai: "small", title: r.before.draft.title, steps: r.before.draft.steps, proof: r.before.draft.proof });
    expect(draft.credit).toMatch(/^Found with Sentinly .* An AI \(small\) helped with the wording and the suggested fix\.$/);
    expect(r.file).toContain(WORDS.fix);
    expect(r.file).toContain("An AI (small) helped");
    expect(r.text).toMatch(/small worded what's wrong.*Sentinly didn't test that fix/);
    expect(r.asked[0]!.text).toContain("server.js");
    // Kept, so it's asked once.
    expect(r.asked).toHaveLength(1);
  });

  it.each([
    { ...WORDS, wrong: "See https://example.com for what's wrong." },
    { ...WORDS, matters: "Ask @somebody about why this matters." },
    { ...WORDS, fix: "Do this: <img src=x> and that's it." },
    { ...WORDS, fix: "```js\nnever closed" },
    { wrong: "Only this one thing." },
  ])("keeps its own draft when the answer has something in it that doesn't belong", async (answer) => {
    const r = await reword(answer);
    expect(r.after.report.draft).toEqual(r.before.draft);
    expect(r.text).not.toMatch(/ AI /);
  });

  it("stays out of it once the code has changed, without a yes, and where AI isn't wanted", async () => {
    const changed = await reword(WORDS, (cwd) => writeFileSync(join(cwd, "server.js"), "// fixed\n"));
    expect(changed.asked).toEqual([]);
    expect(changed.said).toMatch(/has changed since finding 1 was found/);
    const no = await reword(WORDS, undefined, { askAi: async () => "n" });
    expect(no.asked).toEqual([]);
    const banned = await reword(WORDS, undefined, {}, { ...EXPRESS, "CONTRIBUTING.md": "We do not accept AI-generated reports or code.\n" } as typeof EXPRESS);
    expect(banned.asked).toEqual([]);
    expect(banned.text).toMatch(/AI is off for this project/);
  });
});

describe("a project that doesn't take AI help", () => {
  it("runs with AI off, and shows the line that says so", async () => {
    const r = await go(() => ({}), { files: { ...EXPRESS, "CONTRIBUTING.md": "# Contributing\n\nWe do not accept AI-generated reports or code.\n" } });
    expect(r.outcome).toMatchObject({ exit: 1 });
    expect(r.asked).toEqual([]);
    expect(r.said).toMatch(/"We do not accept AI-generated reports or code\." \(CONTRIBUTING\.md line 3\)\n {2}So AI stays off/);
  });
});

it("nothing about the key is saved", async () => {
  const r = await go(() => ({}), {});
  expect(readFileSync(join(r.home, ".sentinly", "contribute", readdirOnly(join(r.home, ".sentinly", "contribute")), "results.json"), "utf8")).not.toMatch(/SENTINLY_AI|Bearer/);
});
