// What `sentinly contribute` does with an AI key, with somebody answering in the AI's place.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runContribute, type ContributeOptions } from "../src/commands/contribute.js";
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
    const outcome = await runContribute({ cwd, home, yes: true, log: (l) => said.push(l), docker: async () => undefined, env: { SENTINLY_AI_URL: server.url, SENTINLY_AI_MODEL: "small" }, runs: (_repo, use) => use(async (input, hooks) => (inputs.push(input), test(input, hooks.ask))), ...options }).catch((err: Error) => err);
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
      test: async (_input, ask) => (ask && answers.push(await ask(question)), tested([])),
    });
    expect(questions).toEqual([expect.stringMatching(/^Run /), expect.stringMatching(/^Send it/), question]);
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
