// `sentinly contribute` itself: who has to say yes, what it says it can't test, and what it leaves
// behind. e2e/contribute-checks.mjs runs it with real Docker.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { forContribute, formatContribute, runContribute, type ContributeOptions } from "../src/commands/contribute.js";
import type { Tested } from "../src/contribute/test.js";
import type { LockEntry } from "../src/lock/entries.js";
import { clone, entry, git } from "./clone.js";
import { tempDir } from "./helpers.js";
import { smallApp, TASKS } from "./small-app.js";

const EXPRESS = { "package.json": JSON.stringify({ scripts: { start: "node server.js" }, dependencies: { express: "5" } }), "server.js": 'app.get("/notes/:id", (req, res) => res.json({}));\napp.post("/login", login);\napp.post("/signup", signup);\n' };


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
      runContribute({ cwd, home, log: (l) => said.push(l), docker: async () => undefined, runs: (_repo, use) => use(async () => (runs++, tested(entries))), ...over });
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
    expect(readdirSync(o.folder).sort()).toEqual(["agreed.json", "results.json", "runs", "sentinly.yml"]);
    expect(JSON.parse(readFileSync(join(o.folder, "results.json"), "utf8"))).toMatchObject({ version: 1, repo: "some-one/notes", holes: [{ n: 1, action: "GET /notes/{id}" }] });
    if (process.platform !== "win32") {
      expect(statSync(o.folder).mode & 0o077).toBe(0);
      expect(statSync(join(o.folder, "results.json")).mode & 0o077).toBe(0);
    }
  });

  it("without Docker, tests the real app twice on fresh copies and leaves the clone alone", async () => {
    const cwd = clone(smallApp(TASKS()));
    const o = await runContribute({ cwd, home: tempDir(), withoutDocker: true });
    expect(o.holes.map((h) => h.action)).toEqual(["DELETE /tasks/{id}"]);
    expect(git(cwd, "status", "--porcelain")).toBe("");
  }, 120_000);
});
