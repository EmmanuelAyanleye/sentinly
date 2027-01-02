// `sentinly contribute` itself: who has to say yes, what it says it can't test, and what it leaves
// behind. e2e/contribute-checks.mjs runs it with real Docker.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { forContribute, formatContribute, formatShow, runContribute, runShow, type ContributeOptions } from "../src/commands/contribute.js";
import type { Tested } from "../src/contribute/test.js";
import { untriedIn } from "../src/contribute/unsure.js";
import type { LockEntry } from "../src/lock/entries.js";
import { SAME_PAGE } from "../src/run/answers.js";
import { clone, entry, git } from "./clone.js";
import { tempDir } from "./helpers.js";
import { smallApp, TASKS } from "./small-app.js";

const EXPRESS = { "package.json": JSON.stringify({ scripts: { start: "node server.js" }, dependencies: { express: "5" } }), "server.js": 'app.get("/notes/:id", (req, res) => res.json({}));\napp.post("/login", login);\napp.post("/signup", signup);\n' };


/** GitHub with these issues, or none to be reached. */
const github = (issues?: object[], privateReports = false) => ({
  fetch: (async (url: string) => {
    if (!issues) throw new Error("offline");
    const path = new URL(url).pathname;
    return new Response(JSON.stringify(path.endsWith("/issues") ? issues : path.endsWith("/private-vulnerability-reporting") ? { enabled: privateReports } : {}), { status: 200 });
  }) as unknown as typeof fetch,
});

const tested = (entries: LockEntry[]): Tested => ({
  config: "version: 1\n",
  lock: { entries } as Tested["lock"],
  result: { roles: ["anonymous", "user"], actions: [{}], tries: [{ result: "allowed" }], skipped: [], leftovers: [] } as unknown as Tested["result"],
  assumptions: [],
  firebase: false,
});

describe("sentinly contribute", () => {
  const setUp = (entries: LockEntry[] = [], files: Record<string, string> = EXPRESS) => {
    const cwd = clone(tempDir(files), "https://github.com/some-one/notes");
    const home = tempDir();
    const said: string[] = [];
    let runs = 0;
    const go = (over: Partial<ContributeOptions> = {}) =>
      runContribute({ cwd, home, log: (l) => said.push(l), docker: async () => undefined, github: github(), runs: (_repo, use) => use(async () => (runs++, tested(entries))), ...over });
    return { cwd, home, said, go, ran: () => runs };
  };
  const answers = (...list: string[]) => {
    const asked: string[] = [];
    return { asked, ask: async (q: string) => (asked.push(q), list.shift() ?? "") };
  };

  it("warns and asks before a new repo, once, and runs nothing on a no", async () => {
    const t = setUp();
    const no = answers("n");
    await expect(t.go({ ask: no.ask })).rejects.toThrow("Nothing was run.");
    expect(t.said.join("\n")).toMatch(/runs code from some-one\/notes/);
    expect(t.ran()).toBe(0);
    const yes = answers("y");
    await t.go({ ask: yes.ask });
    expect(yes.asked).toEqual(["Run some-one/notes? (y/n) "]);
    expect(t.ran()).toBe(2);
    const again = answers();
    await t.go({ ask: again.ask });
    expect(again.asked).toEqual([]);
  });

  it("puts messages made for your own project in terms of somebody else's", () => {
    expect(forContribute('Your app stopped. Nothing of yours was changed. Say how: sentinly --start "x". For now: npx sentinly init')).toBe('The app stopped. Say how: npx sentinly contribute --start "x". For now: npx sentinly init');
    expect(forContribute("Starting a copy of it. Your own app and data aren't used")).toBe("Starting a copy of it.");
    expect(forContribute("/opt/sentinly --x, sentinly.yml")).toBe("/opt/sentinly --x, sentinly.yml");
  });

  it("needs --yes when there's nobody to ask", async () => {
    const t = setUp();
    await expect(t.go()).rejects.toThrow(/contribute --yes/);
    expect(t.ran()).toBe(0);
    expect(await t.go({ yes: true })).toMatchObject({ exit: 0, docker: true });
  });

  it("without Docker, explains the risk and takes nothing less than a clear yes", async () => {
    const t = setUp();
    const docker = async () => "Docker isn't installed.";
    await expect(t.go({ docker, yes: true })).rejects.toThrow(/Nothing was run.*--without-docker/s);
    for (const answer of ["y", "", "no"]) await expect(t.go({ docker, ...answers(answer) })).rejects.toThrow("Nothing was run.");
    expect(t.said.join("\n")).toMatch(/could read your files and keys/);
    expect(t.ran()).toBe(0);
    expect(await t.go({ docker, ...answers("yes") })).toMatchObject({ docker: false });
    // Not remembered: the next time asks again.
    await expect(t.go({ docker, ...answers("") })).rejects.toThrow("Nothing was run.");
    expect(await t.go({ docker, withoutDocker: true })).toMatchObject({ docker: false });
  });

  it("won't install a repo's packages on this computer", async () => {
    const t = setUp();
    await expect(t.go({ withoutDocker: true, runs: undefined })).rejects.toThrow(/won't install them on your computer/);
  });

  it("says clearly what it can't test, before anything runs or is asked", async () => {
    const django = setUp([], { "manage.py": "import django", "requirements.txt": "django==5.2\n", "shop/urls.py": "from django.urls import path\n" });
    const { asked, ask } = answers();
    await expect(django.go({ ask })).rejects.toThrow(/can't test some-one\/notes.*None of its code was run.*Django.*sentinly init/s);
    const postgres = setUp([], { ...EXPRESS, "package.json": JSON.stringify({ scripts: { start: "node server.js" }, dependencies: { express: "5", pg: "8" } }) });
    await expect(postgres.go({ ask })).rejects.toThrow(/Postgres/);
    const pages = setUp([], { "index.html": "<p>hi</p>" });
    await expect(pages.go({ ask })).rejects.toThrow(/web pages/);
    expect(asked).toEqual([]);
    expect([django.ran(), postgres.ran(), pages.ran()]).toEqual([0, 0, 0]);
  });

  it("exits 1 with a hole, and saves everything outside the clone, for this account only", async () => {
    const t = setUp([entry({})]);
    const o = await t.go({ yes: true });
    expect(o).toMatchObject({ exit: 1, repo: "some-one/notes", holes: [{ n: 1 }] });
    const text = formatContribute(o);
    expect(text).toMatch(/1 hole proved\n {2}1\. /);
    expect(text).toContain("Nothing was sent to anyone");
    expect(git(t.cwd, "status", "--porcelain")).toBe("");
    expect(readdirSync(o.folder).sort()).toEqual(["agreed.json", "drafts", "fixes", "results.json", "runs", "sentinly.yml"]);
    expect(JSON.parse(readFileSync(join(o.folder, "results.json"), "utf8"))).toMatchObject({ version: 7, repo: "some-one/notes", holes: [{ n: 1, action: "GET /notes/{id}" }] });
    if (process.platform !== "win32") {
      expect(statSync(o.folder).mode & 0o077).toBe(0);
      expect(statSync(join(o.folder, "results.json")).mode & 0o077).toBe(0);
    }
  });

  const issue = (number: number, title: string, state = "open") => ({ number, title, body: "", html_url: `https://github.com/some-one/notes/issues/${number}`, state });
  const three = [entry({}), entry({ action: "DELETE /notes/{id}" }), entry({ action: "GET /files/{id}" })];

  it("says which holes were reported, and has nothing to report when all of them were", async () => {
    const t = setUp(three);
    const some = await t.go({ yes: true, github: github([issue(98, "Any user can read another user's note")]) });
    expect(some.exit).toBe(1);
    const text = formatContribute(some);
    expect(text).toMatch(/1 {2}already in #98 +skipped/);
    expect(text).toMatch(/2 {2}related to #98 {2}read it before you report/);
    expect(text).toMatch(/3 {2}no match found {2}draft ready/);
    expect(text).toContain("Private reports can't be searched");
    const all = [issue(98, "Any user can read another user's note"), issue(99, "Any user can delete another user's note"), issue(100, "Any user can read another user's file")];
    expect((await t.go({ yes: true, github: github(all) })).exit).toBe(0);
    // Closed, and it still happens.
    expect((await t.go({ yes: true, github: github([...all.slice(1), issue(98, "Any user can read another user's note", "closed")]) })).exit).toBe(1);
  });

  it("never calls a hole new without GitHub", async () => {
    const t = setUp([entry({})]);
    const o = await t.go({ yes: true });
    expect(o.unchecked).toBe("GitHub couldn't be reached");
    const text = `${formatContribute(o)}\n${formatShow(runShow("1", t))}`;
    expect(text).toMatch(/Duplicates weren't checked\. GitHub couldn't be reached/);
    expect(text).not.toMatch(/no match|\bnew\b/i);
  });

  it("shows one finding from the last run, ready to send, without running anything", async () => {
    const t = setUp(three, { ...EXPRESS, "CONTRIBUTING.md": "We don't accept AI-written reports.\n" });
    expect(() => runShow("1", t)).toThrow(/no results for some-one\/notes yet/);
    await t.go({ yes: true, github: github([], true) });
    expect(t.said.join("\n")).toMatch(/We don't accept AI-written reports.*CONTRIBUTING\.md line 1.*\n.*AI stays off/);
    const o = runShow("2", t);
    expect(t.ran()).toBe(2);
    expect(o.report).toMatchObject({ n: 2, action: "DELETE /notes/{id}", where: { kind: "form" } });
    const text = formatShow(o);
    for (const box of ["Title", "Summary", "Details", "Proof of concept", "Impact"]) expect(text).toContain(`--- ${box} -`);
    expect(text).toMatch(/security\/advisories\/new/);
    expect(text).toMatch(/AI is off for this project.*no AI in it/);
    expect(readFileSync(o.file, "utf8")).toContain("Found with Sentinly");
    expect(() => runShow("9", t)).toThrow("There's no finding 9. The last run here has 1 to 3.");
    // Another commit is another app.
    git(t.cwd, "commit", "-q", "--allow-empty", "-m", "more");
    expect(formatShow(runShow("2", t))).toMatch(/the clone has moved since/);
  });

  it("never calls it clean when something couldn't be tried", async () => {
    const t = setUp();
    const run = (over: object) => t.go({ yes: true, runs: (_repo, use) => use(async () => ({ ...tested([]), result: { ...tested([]).result, ...over } }) as Tested) });
    const clean = await run({ skipped: [{ action: "POST /login", reason: "Sentinly's own sign-in action" }, { action: "POST /logout", reason: "would sign the test account out" }] });
    expect(clean.untried).toEqual([]);
    expect(formatContribute(clean)).toContain("No holes found");
    const o = await run({ skipped: [{ action: "POST /notes/{id}/sticker", reason: "Sentinly couldn't work out what it expects. Give it a body under actions.bodies to have it tried" }] });
    expect(o).toMatchObject({ exit: 0, untried: [{ action: "POST /notes/{id}/sticker", why: "Sentinly couldn't work out what it expects" }] });
    const text = formatContribute(o);
    expect(text).not.toContain("No holes found");
    expect(text).toMatch(/Unsure: no hole proved for sure\n\n1 action Sentinly is unsure about, because it saw nobody it signed in as get through\. There may be a hole in it\n {2}- POST \/notes\/\{id\}\/sticker: Sentinly couldn't work out what it expects\n/);
  });

  it("nor when nothing says whose account a sign-in link opened", async () => {
    const t = setUp();
    const text = formatContribute(await t.go({ yes: true, runs: (_repo, use) => use(async () => ({ ...tested([]), result: { ...tested([]).result, whoseUnknown: true } }) as Tested) }));
    expect(text).toContain("Unsure: no hole proved for sure");
    expect(text).not.toContain("No holes found");
  });

  it("nor when nobody got through an action, its owner included", async () => {
    const sticker = "POST /api/notes/{id}/sticker";
    const t = (over: object) => ({ action: sticker, role: "user", target: "own", pass: "main", status: 400, result: "rejected", ...over });
    const untried = (...tries: object[]) => untriedIn({ skipped: [], tries } as unknown as Parameters<typeof untriedIn>[0]);
    const both = (over: object) => [t(over), t({ ...over, target: "other" }), t({ role: "anonymous", target: "none", status: 401, result: "denied" })];
    const why = (over: object) => untried(...both(over)).map((u) => u.why);
    expect(why({})).toEqual(["the app answered 400 to everybody, also on their own note, so Sentinly may not know what it expects"]);
    expect(why({ status: 404, result: "denied" })).toEqual(["everybody was refused (404), also on their own note"]);
    expect(why({ status: 403, result: "denied" })).toEqual(["everybody was refused (403), also on their own note"]);
    expect(why({ status: 200, result: "unclear", readBack: "unchanged", noEffect: true })).toEqual(["the app answered 200 to everybody and nothing changed, not even on their own note"]);
    expect(untried(...both({ status: 200, result: "unclear" }), t({ pass: "extra_fields", status: 200, result: "allowed" }))).toHaveLength(1);
    expect(why({ status: 429, result: "skipped", reason: "still rate limited (429) after waiting and trying again" })).toEqual(["still rate limited (429) after waiting and trying again"]);
    expect(why({ status: undefined, result: "error", reason: "no answer within 10 seconds" })).toEqual(["no answer within 10 seconds"]);
    expect(untried(t({ action: "GET /admin/stats", target: "none", status: 403, result: "denied" }))).toEqual([{ action: "GET /admin/stats", why: "everybody was refused (403)" }]);
    // Said in the terminal and in --json.
    const run = setUp();
    const o = await run.go({ yes: true, runs: (_repo, use) => use(async () => ({ ...tested([]), result: { ...tested([]).result, tries: both({ status: 404, result: "denied" }) } }) as unknown as Tested) });
    expect(JSON.parse(readFileSync(join(o.folder, "results.json"), "utf8"))).toMatchObject({ untried: [{ action: sticker, why: "everybody was refused (404), also on their own note" }] });
    const text = formatContribute(o);
    expect(text).toMatch(/Unsure: no hole proved for sure\n\n1 action .*\n {2}- POST \/api\/notes\/\{id\}\/sticker: everybody was refused \(404\), also on their own note\n/);
    expect(text).not.toContain("No holes found");
  });

  it("and says nothing about an action somebody got through, or one with nothing in it", () => {
    const t = (over: object) => ({ action: "PATCH /notes/{id}", role: "user", target: "own", pass: "main", status: 404, result: "denied", ...over });
    const untried = (...tries: object[]) => untriedIn({ skipped: [], tries } as unknown as Parameters<typeof untriedIn>[0]);
    expect(untried(t({}), t({ role: "admin", status: 200, result: "allowed" }))).toEqual([]);
    expect(untried(t({ target: "other", ownerStatus: 200 }))).toEqual([]);
    expect(untried(t({ target: "other", ownerStatus: 404 }))).toHaveLength(1);
    // Nobody signed in was tried.
    expect(untried(t({ role: "anonymous", target: "none" }))).toEqual([]);
    // What rules refuse can be read in them.
    expect(untried(t({ op: "update" }))).toEqual([]);
    const page = { action: "GET /welcome", target: "none", status: 200, reason: SAME_PAGE };
    expect(untried(t(page))).toEqual([]);
    expect(untried(t({ ...page, action: "GET /notes/{id}/print", target: "own" }))).toHaveLength(1);
    expect(untried(t({ action: "GET /", target: "none", status: 302, result: "other" }))).toEqual([]);
  });

  it("nor when only the code that reads a record can say if it's a hole", async () => {
    const t = setUp();
    const half = entry({ action: "create /questions", op: "create", target: "own", pass: "half", colour: "yellow", stuck: ["jobId"], why: "unsure: the rule accepts it without jobId, and backend code that reads it may fail", rule: { file: "firestore.rules", line: 9, allow: "allow create: if true", fix: "Name the fields that have to be there." } } as Partial<LockEntry>);
    const text = formatContribute(await t.go({ yes: true, runs: (_repo, use) => use(async () => ({ ...tested([half]), firebase: true })) }));
    expect(text).toMatch(/Unsure: no hole proved for sure\n\n1 result Sentinly is unsure about: /);
    expect(text).not.toMatch(/No holes found|smaller thing/);
    expect(formatShow(runShow("1", t))).toMatch(/unsure about this one/);
  });

  it("notes whether an edit of one's own account does anything", async () => {
    const own = `app.get("/me", (req, res) => (req.user ? res.json(200, { id: req.user.id, email: req.user.email, name: req.user.name, city: "Here" }) : res.json(401, {})));
app.patch("/me", (req, res) => {
  if (!req.user) return res.json(401, {});
  const { name } = req.body;
  if (typeof name !== "string") return res.json(400, { error: "name is text" });
  if (SAVES) req.user.name = name;
  res.json(200, { id: req.user.id, email: req.user.email, name: req.user.name });
});`;
    const readBack = async (saves: boolean) => {
      const home = tempDir();
      const o = await runContribute({ cwd: clone(smallApp(TASKS(`const SAVES = ${saves};\n${own}`))), home, withoutDocker: true });
      const { tries } = JSON.parse(readFileSync(join(o.folder, "runs", "2.json"), "utf8")) as Tested["result"];
      return tries.find((x) => x.action === "PATCH /me" && x.role === "member" && x.pass === "main")?.readBack;
    };
    expect(await Promise.all([readBack(true), readBack(false)])).toEqual(["changed", "unchanged"]);
  }, 120_000);

  it("without Docker, tests the real app twice on fresh copies and leaves the clone alone", async () => {
    const cwd = clone(smallApp(TASKS()));
    const o = await runContribute({ cwd, home: tempDir(), withoutDocker: true });
    expect(o.holes.map((h) => h.action)).toEqual(["DELETE /tasks/{id}"]);
    expect(git(cwd, "status", "--porcelain")).toBe("");
  }, 120_000);
});
