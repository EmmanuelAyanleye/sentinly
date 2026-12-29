// What a bad record does to other people once a function has read it, on a database and functions made up here.
import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ideasIn } from "../src/ai/ideas.js";
import { CantRunError, jobsIn, paramsIn, plainOf, saysWho, tryIdea, type Case, type CodeSays, type Db, type Did, type JobIdea, type Jobs } from "../src/firebase/backend.js";
import { fieldsToWire, type Answer, type Asker, type Wire } from "../src/firebase/emulator.js";
import { functionFolders } from "../src/firebase/project.js";
import type { Data } from "../src/firebase/solve.js";
import { writtenAt } from "../src/contribute/jobs.js";
import { tempDir } from "./helpers.js";

type Docs = Map<string, Record<string, Wire>>;
const said = (status: number): Answer => ({ status, text: "", json: undefined });
const plain = (f: Record<string, Wire>): Record<string, unknown> => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, plainOf(v)]));

/** @param takes The rules for adding: which fields may be there, for whom. */
function made(takes: (path: string, fields: Record<string, unknown>, uid: string) => boolean, reads: (path: string, as: Asker) => boolean = () => true) {
  const docs: Docs = new Map();
  const db: Db = {
    all: async () => new Map([...docs].sort(([a], [b]) => (a < b ? -1 : 1))),
    clear: async () => docs.clear(),
    get: async (path, as) => said(docs.has(path) && reads(path, as) ? 200 : 403),
    write: async (writes, as) => {
      for (const w of writes) {
        if ("remove" in w) continue;
        const fields = w.wire ?? fieldsToWire(w.data);
        if (as !== "admin" && !(as && takes(w.set, plain(fields), as.uid))) return said(403);
        docs.set(w.set, fields);
      }
      return said(200);
    },
  };
  return { db, docs };
}
/** A function over everything that's waiting, that stops at the first error, as one without a try does. */
function nightly(docs: Docs, each: (q: Record<string, unknown>, path: string) => { path: string; fields: Data } | undefined, on?: string): Jobs & { ran: number } {
  let id = 0;
  const jobs = {
    ran: 0,
    info: async (name: string) => {
      if (name !== "publish") throw new CantRunError(`There's no function called ${name}`);
      return on ? { on: { pattern: on, kind: "created" as const, old: false } } : {};
    },
    run: async (_name: string, doc?: string): Promise<Did> => {
      jobs.ran++;
      try {
        for (const path of doc ? [doc] : [...docs.keys()].filter((p) => p.startsWith("questions/")).sort()) {
          const out = each(plain(docs.get(path)!), path);
          if (out) docs.set(`${out.path}/${++id}`, fieldsToWire(out.fields));
          if (!doc) docs.delete(path);
        }
        return { ok: true };
      } catch (err) {
        return { ok: false, error: String(err) };
      }
    },
  };
  return jobs;
}
const CODE: CodeSays = { sends: () => ["askerId", "jobId", "text"], uses: (f) => f === "answeredBy" };
const ask = (over: Partial<JobIdea>): JobIdea => ({ run: "publish", tries: "fake", collection: "questions", good: { askerId: "{me}", jobId: "job1", text: "{text}" }, needs: [], add: { answer: "Yes", answeredBy: "{other}" }, ...over });
const own = (path: string, f: Record<string, unknown>, uid: string) => path.startsWith("questions/") && f.askerId === uid;
const copies = (q: Record<string, unknown>) => ({ path: `jobs/${(q.jobId as string).trim()}/faqs`, fields: q as Data });
const whyOf = (c: Case) => (c.result === "shown" ? "" : c.why);

describe("a record that ends up in somebody else's name", () => {
  const go = (idea: JobIdea, each: Parameters<typeof nightly>[1], options: { takes?: typeof own; reads?: (path: string, as: Asker) => boolean; code?: CodeSays; on?: string } = {}) => {
    const { db, docs } = made(options.takes ?? own, options.reads);
    return tryIdea(db, nightly(docs, each, options.on), idea, options.code ?? CODE);
  };

  it("is shown when a function writes what the attacker can't, where others read it", async () => {
    expect(await go(ask({}), copies)).toMatchObject({ result: "shown", shown: { names: ["answeredBy"], open: true, wrote: { path: expect.stringMatching(/^jobs\/job1\/faqs\//), fields: { answer: "Yes", answeredBy: "b-user2", text: "Hello from user1" } }, bad: { path: "questions/a-user1" } } });
    expect(await go(ask({}), copies, { on: "questions/{id}" })).toMatchObject({ result: "shown", shown: { on: { params: { id: "a-user1" } } } });
  });

  it.each<[string, JobIdea, Parameters<typeof nightly>[1], Parameters<typeof go>[2], string, RegExp]>([
    ["the function picks its fields", ask({}), (q) => ({ path: "jobs/a/faqs", fields: { text: q.text as string, by: q.askerId as string } }), {}, "nothing", /writes nothing in somebody else's name/],
    ["the rules refuse it", ask({}), copies, { takes: (p, f, u) => own(p, f, u) && !("answer" in f) }, "nothing", /rules refuse/],
    ["they may write it there anyway", ask({}), copies, { takes: (p, f, u) => own(p, f, u) || p.startsWith("jobs/") }, "nothing", /themselves/],
    ["nobody else can read it", ask({}), copies, { reads: () => false }, "nothing", /nobody else can read it/],
    ["nothing in the code uses the field", ask({}), copies, { code: { ...CODE, uses: () => false } }, "untested", /nothing in the code uses that/],
    ["the app sends that field itself", ask({}), copies, { code: { ...CODE, sends: () => ["answeredBy"] } }, "nothing", /somebody else's name/],
    ["it's who it is for, not who it's from", ask({ add: { sentTo: "{other}" } }), copies, { code: { ...CODE, uses: () => true } }, "nothing", /somebody else's name/],
    ["the ordinary record isn't one", ask({ good: { text: "{text}" } }), copies, {}, "untested", /meant to be an ordinary one/],
    ["the function does nothing with it", ask({}), () => undefined, { on: "questions/{id}" }, "untested", /does nothing with an ordinary record/],
    ["there's no such function", ask({ run: "other" }), copies, {}, "error", /no function called other/],
    ["it runs for something else", ask({}), copies, { on: "jobs/{id}" }, "untested", /doesn't run for documents in questions/],
  ])("isn't when %s", async (_name, idea, each, options, result, why) => {
    const c = await go(idea, each, options).catch((err: Error) => ({ result: "error", why: err.message }) as unknown as Case);
    expect([c.result, whyOf(c)]).toEqual([result, expect.stringMatching(why)]);
  });
});

describe("a record that stops a function for everybody", () => {
  const stops = ask({ tries: "stops", leave_out: ["jobId"] });
  const go = (idea: JobIdea, each: Parameters<typeof nightly>[1], takes = own, on?: string) => {
    const { db, docs } = made(takes);
    const jobs = nightly(docs, each, on);
    return tryIdea(db, jobs, idea, CODE).then((c) => ({ c, ran: jobs.ran }));
  };

  it("is shown when it fails twice, and does nothing for the other one either time", async () => {
    const { c, ran } = await go(stops, copies);
    expect(c).toMatchObject({ result: "shown", shown: { bad: { fields: { askerId: "a-user1" } }, good: { path: "questions/b-user2" }, error: expect.stringMatching(/TypeError/) } });
    // An ordinary day, and then twice.
    expect(ran).toBe(3);
  });

  it.each<[string, Parameters<typeof nightly>[1], typeof own | undefined, string | undefined, string, RegExp]>([
    ["the function skips it", (q) => (q.jobId ? copies(q) : undefined), undefined, undefined, "nothing", /gets past/],
    ["the rules refuse it", copies, (p, f, u) => own(p, f, u) && "jobId" in f, undefined, "nothing", /rules refuse/],
    ["it always fails", () => { throw new Error("no mail server"); }, undefined, undefined, "untested", /ordinary record too: Error: no mail server/],
    ["it runs once for each record", copies, undefined, "questions/{id}", "untested", /one document at a time/],
  ])("isn't when %s", async (_name, each, takes, on, result, why) => {
    const { c } = await go(stops, each, takes, on);
    expect([c.result, whyOf(c)]).toEqual([result, expect.stringMatching(why)]);
  });
});

describe("the small parts", () => {
  it("knows a name for whoever it's from, and one for whoever it's for", () => {
    for (const n of ["answeredBy", "answered_by", "authorId", "userId", "from", "senderUid"]) expect(saysWho(n), n).toBe(true);
    for (const n of ["to", "recipientId", "assignedTo", "mentionedUser", "answer", "invitedBy", "byline"]) expect(saysWho(n), n).toBe(false);
  });
  it("reads the names in a path", () => {
    expect(paramsIn("users/{uid}/posts/{id}", "users/a/posts/b")).toEqual({ uid: "a", id: "b" });
    expect(paramsIn("users/{uid}", "posts/b")).toBeUndefined();
  });
  it("finds the folders with functions", () => {
    const dir = tempDir({ "firebase.json": '{ "functions": [{ "source": "api" }, { "source": "jobs" }, { "source": "../out" }] }', "api/package.json": "{}", "functions/package.json": "{}" });
    expect(functionFolders(dir)).toEqual(["api"]);
    writeFileSync(join(dir, "firebase.json"), "{}");
    expect(functionFolders(dir)).toEqual(["functions"]);
  });
  it("finds where a function is written, when that's one place", () => {
    const code = new Map([["functions/index.js", "const a = 1;\nexports.publish = onSchedule(x);\npublish();"], ["src/app.js", "const publish = () => {};"]]);
    expect(writtenAt(code, "functions", "publish")).toEqual({ file: "functions/index.js", line: 2 });
    expect(writtenAt(code, ".", "publish")).toBeUndefined();
    expect(writtenAt(code, "functions", "nothere")).toBeUndefined();
    expect(writtenAt(new Map([["functions/mail.ts", "export const send = onDocumentCreated(y);"]]), "functions", "mail-send")).toEqual({ file: "functions/mail.ts", line: 1 });
  });
  it("takes an idea about a function only when it can be tried", () => {
    const files = new Map([["functions/index.js", "a\nb\nc"]]);
    const of = (job: object) => ideasIn([{ kind: "job", job, why: "It copies all of it.", file: "functions/index.js", line: 2 }], files)[0]!.way;
    expect(of(ask({}))).toEqual({ kind: "job", job: ask({}) });
    expect(of({ ...ask({}), add: { answer: "Yes" } }).kind).toBe("read");
    expect(of({ ...ask({}), add: { askerId: "{other}" } }).kind).toBe("read");
    expect(of({ ...ask({ tries: "stops" }), leave_out: ["nothere"] }).kind).toBe("read");
    expect(of({ ...ask({}), collection: "../x" }).kind).toBe("read");
    expect(of({ ...ask({}), run: "a; b" }).kind).toBe("read");
  });
});

describe("the project's functions", () => {
  const dir = tempDir({
    "package.json": '{ "main": "index.js" }',
    "index.js": `
      const fn = (endpoint, run) => Object.assign(() => {}, { __endpoint: endpoint, run });
      exports.nightly = fn({ scheduleTrigger: { schedule: "every 5 minutes" } }, async () => { if (process.env.KEEP_OUT || process.env.GCLOUD_PROJECT !== "demo-x") throw new Error("wrong settings"); });
      exports.group = { fails: fn({ scheduleTrigger: {} }, async () => { throw new TypeError("no such thing"); }) };
      exports.page = fn({ httpsTrigger: {} }, async () => {});
      exports.plain = () => {};`,
  });
  mkdirSync(join(dir, "broken"));
  writeFileSync(join(dir, "broken", "package.json"), "{}");
  writeFileSync(join(dir, "broken", "index.js"), 'require("./nothing.js");');
  const at = { origin: "http://127.0.0.1:9", project: "demo-x" };
  process.env.KEEP_OUT = "a setting of the shell";
  afterAll(() => delete process.env.KEEP_OUT);

  it("are run with settings for the emulator, and none of the shell's", async () => {
    const jobs = jobsIn(dir, at);
    expect(await jobs.run("nightly")).toEqual({ ok: true });
    expect(await jobs.run("group-fails")).toEqual({ ok: false, error: "TypeError: no such thing" });
    expect(await jobs.run("group.fails")).toEqual({ ok: false, error: "TypeError: no such thing" });
  });
  it("say why when they can't be", async () => {
    await expect(jobsIn(dir, at).info("page")).rejects.toThrow(/isn't run at set times/);
    await expect(jobsIn(dir, at).info("plain")).rejects.toThrow(/no function called plain/);
    await expect(jobsIn(join(dir, "broken"), at).info("nightly")).rejects.toThrow(/don't start: Error: Cannot find module/);
  });
});
