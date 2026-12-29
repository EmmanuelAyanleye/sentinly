// Was it reported before? With a pretend GitHub, down to the ways it can fail.
import { describe, expect, it } from "vitest";
import { closeness, isTaken, lookOnGitHub, wantedFor, type GitHubOptions } from "../src/contribute/github.js";
import type { Finding } from "../src/contribute/prove.js";
import { entry } from "./clone.js";
import type { LockEntry } from "../src/lock/entries.js";

const finding = (n: number, over: Partial<LockEntry>): Finding => {
  const e = entry(over);
  return { n, sentence: "", hint: "", action: e.action, entries: [e] };
};
const readNote = finding(1, { action: "GET /api/notes/{id}" });
const near = (f: Finding, title: string, body = "") => closeness(wantedFor(f), title, body).state;

describe("somebody's words about a hole", () => {
  it.each([
    ["Any user can read another user's note", ""],
    ["IDOR in notes", "Send GET /api/notes/12 as another user and you can read it."],
    ["Missing authorization", "GET /api/notes/:id returns notes of other users, so anyone can read them"],
    ["Unauthorized access to notes", ""],
  ])("are about it: %s", (title, body) => expect(near(readNote, title, body)).toBe("reported"));

  it.each([
    ["Any user can delete another user's note", "DELETE /api/notes/12"],
    ["Permissions for notes", "Who should be able to share them?"],
  ])("are close to it: %s", (title, body) => expect(near(readNote, title, body)).toBe("related"));

  it.each([
    ["Notes don't save on Safari", ""],
    ["Notes: read them offline", ""],
    ["Crash on GET /api/notes/12", "It fails when the id is long"],
  ])("only name the same thing: %s", (title, body) => expect(near(readNote, title, body)).toBe("near"));

  it.each([
    ["Dark mode", ""],
    ["Any user can read another user's invoice", ""],
    ["Security of the login page", "Rate limit it"],
    ["Release notebook", "any user can read other users' footnotes"],
  ])("are about something else: %s", (title, body) => expect(near(readNote, title, body)).toBe("no"));

  it("know one address from another", () => {
    const w = wantedFor(readNote).pathRe;
    expect(["/api/notes/12", "`/api/notes/:id`", "/api/notes/{noteId}.", "https://x.test/api/notes/abc?x=1"].map((t) => w.test(t))).toEqual([true, true, true, true]);
    expect(["/api/notes", "/api/notes/12/files", "/api/footnotes/1"].map((t) => w.test(t))).toEqual([false, false, false]);
  });

  it("have to be about the field when the hole is a field", () => {
    const role = finding(2, { action: "PATCH /api/me", target: "own", pass: "extra_fields", stuck: ["role"] });
    expect(near(role, "Users can set their own role with PATCH /api/me")).toBe("reported");
    expect(near(role, "Anyone can change another user's name", "PATCH /api/me")).not.toBe("reported");
    const out = finding(3, { action: "GET /api/notes/{id}", role: "anonymous" });
    expect(near(out, "Notes can be read without signing in")).toBe("reported");
    expect(near(out, "Any user can read another user's note")).not.toBe("reported");
  });
});

describe("somebody's words about what a function does", () => {
  const add = { action: "POST /questions", target: "own", op: "create" as const };
  const stops = finding(4, { ...add, pass: "stops:publishQuestions", stuck: ["jobId"] });
  const fakes = finding(5, { ...add, pass: "fakes:publishQuestions", stuck: ["answeredBy"] });

  it.each<[Finding, string, string, string]>([
    [stops, "publishQuestions crashes when jobId is missing", "", "reported"],
    [stops, "One bad record stops the publish questions job", "", "reported"],
    [stops, "publishQuestions fails", "TypeError: jobId is undefined", "reported"],
    // For another reason, as far as anybody can tell.
    [stops, "publishQuestions fails when the quota is used up", "", "related"],
    [stops, "The question page crashes", "", "related"],
    [stops, "Run publishQuestions every hour", "", "near"],
    [stops, "Any user can fake an answer through publishQuestions", "", "near"],
    [fakes, "Any user can fake an answer through publishQuestions", "", "reported"],
    [fakes, "Questions can be published in another user's name", "", "related"],
    [fakes, "publishQuestions crashes when jobId is missing", "", "near"],
    [fakes, "Dark mode", "", "no"],
  ])("%#: %s, %s", (f, title, body, state) => expect(near(f, title, body)).toBe(state));

  it("are searched by the function's name and by what it works on", async () => {
    const many = Array.from({ length: 100 }, (_, i) => issue(i + 1, "Something else"));
    const h = hub({ "/repos/o/r/issues": () => Response.json(many), "/search/issues": () => ({ items: [issue(500, "publishQuestions crashes when jobId is missing")] }), "/repos/o/r": () => ({}) });
    const looked = await lookOnGitHub({ owner: "o", repo: "r" }, "abc", [stops], h);
    expect(looked.marks.get(4)).toMatchObject({ state: "reported", reports: [{ number: 500 }] });
    const searches = h.asked.map((a) => decodeURIComponent(a)).filter((a) => a.includes("/search/"));
    expect(searches.some((q) => /publishQuestions/.test(q)) && searches.some((q) => / questions?$/.test(q))).toBe(true);
  });
});

const issue = (number: number, title: string, body = "", over = {}) => ({ number, title, body, html_url: `https://github.com/o/r/issues/${number}`, state: "open", ...over });

/** GitHub, with these answers by the start of their path. Anything else is a 404. */
function hub(answers: Record<string, (url: URL, headers: Headers) => Response | object>): GitHubOptions & { asked: string[]; waited: number[] } {
  const asked: string[] = [];
  const waited: number[] = [];
  return {
    asked,
    waited,
    wait: async (ms) => void waited.push(ms),
    fetch: (async (input: string, init: { headers: Record<string, string> }) => {
      const url = new URL(input);
      const path = decodeURIComponent(url.pathname + url.search);
      asked.push(path);
      const key = Object.keys(answers).sort((a, b) => b.length - a.length).find((k) => path.startsWith(k));
      if (!key) return new Response("{}", { status: 404 });
      const a = answers[key]!(url, new Headers(init.headers));
      return a instanceof Response ? a : new Response(JSON.stringify(a), { status: 200 });
    }) as unknown as typeof fetch,
  };
}
const repo = { owner: "o", repo: "r" };
const spent = (reset: number) => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + reset) } });
const full = (from: number) => Array.from({ length: 100 }, (_, i) => issue(from + i, `Something else ${i}`));

describe("looking on GitHub", () => {
  const deleteNote = finding(2, { action: "DELETE /api/notes/{id}" });
  const invoice = finding(3, { action: "GET /api/invoices/{id}" });

  it("gives a reported hole, a similar one and a new one each their mark, with links", async () => {
    const h = hub({ "/repos/o/r/issues": () => [issue(98, "Any user can read another user's note"), issue(142, "Permissions for invoices", "", { pull_request: {} }), issue(7, "Dark mode")] });
    const { marks, problem } = await lookOnGitHub(repo, "abc", [readNote, invoice, finding(4, { action: "GET /api/files/{id}" })], h);
    expect(marks.get(1)).toMatchObject({ state: "reported", reports: [{ number: 98, open: true, pull: false, url: "https://github.com/o/r/issues/98" }] });
    expect(marks.get(3)).toMatchObject({ state: "related", reports: [{ number: 142, pull: true }] });
    expect(marks.get(4)).toEqual({ state: "none", reports: [] });
    expect(problem).toBeUndefined();
    // Small enough to read whole, so nothing is searched for.
    expect(h.asked.filter((p) => p.startsWith("/search"))).toEqual([]);
  });

  it("doesn't count a closed report as taken care of when the hole is still there", async () => {
    const { marks } = await lookOnGitHub(repo, "abc", [readNote], hub({ "/repos/o/r/issues": () => [issue(98, "Any user can read another user's note", "", { state: "closed" })] }));
    expect(marks.get(1)!.state).toBe("reported");
    expect(isTaken(marks.get(1))).toBe(false);
    const both = await lookOnGitHub(repo, "abc", [readNote], hub({ "/repos/o/r/issues": () => [issue(98, "Any user can read another user's note GET /api/notes/1", "", { state: "closed" }), issue(120, "Anyone can read any user's notes")] }));
    expect(both.marks.get(1)!.reports.map((r) => r.number)).toEqual([120, 98]);
    expect(isTaken(both.marks.get(1))).toBe(true);
  });

  it("searches a big project, issues and pull requests both, by the thing and by the address", async () => {
    const h = hub({ "/repos/o/r/issues": (u) => full(1000 * Number(u.searchParams.get("page"))), "/search/issues": (u) => ({ items: /is:pull-request "/.test(u.searchParams.get("q")!) ? [issue(98, "Check the owner", "GET /api/notes/:id lets anyone read it", { pull_request: {} })] : [] }) });
    const { marks } = await lookOnGitHub(repo, "abc", [readNote, invoice], h);
    expect(marks.get(1)).toMatchObject({ state: "reported", reports: [{ number: 98 }] });
    expect(marks.get(3)!.state).toBe("none");
    expect(h.asked.filter((p) => p.startsWith("/search")).map((p) => p.split("q=")[1])).toEqual(["repo:o/r is:issue note", "repo:o/r is:pull-request note", 'repo:o/r is:issue "/api/notes"', 'repo:o/r is:pull-request "/api/notes"', "repo:o/r is:issue invoice", "repo:o/r is:pull-request invoice", 'repo:o/r is:issue "/api/invoices"', 'repo:o/r is:pull-request "/api/invoices"']);
  });

  it("waits for the next minute's searches, and gives up on the next hour's", async () => {
    let n = 0;
    const big = { "/repos/o/r/issues": (u: URL) => full(1000 * Number(u.searchParams.get("page"))) };
    const soon = hub({ ...big, "/search/issues": () => (n++ === 1 ? spent(30) : { items: [] }) });
    expect((await lookOnGitHub(repo, "abc", [readNote], soon)).marks.get(1)!.state).toBe("none");
    expect(soon.waited).toHaveLength(1);
    const later = await lookOnGitHub(repo, "abc", [readNote, deleteNote], hub({ ...big, "/search/issues": () => spent(3000) }));
    expect([...later.marks.values()].map((m) => m.state)).toEqual(["unchecked", "unchecked"]);
    expect(later.problem).toMatch(/limit for requests without a token is used up\. With GITHUB_TOKEN set it's higher/);
  });

  it("never calls a hole new when GitHub can't be reached", async () => {
    const off = await lookOnGitHub(repo, "abc", [readNote], { fetch: (async () => { throw new Error("offline"); }) as unknown as typeof fetch });
    expect(off.marks.get(1)).toEqual({ state: "unchecked", reports: [] });
    expect(off.problem).toBe("GitHub couldn't be reached");
    expect(off.privateReports).toBeUndefined();
  });

  it("goes on without a token GitHub doesn't take", async () => {
    const h = hub({ "/repos/o/r/issues": (_u, headers) => (headers.has("authorization") ? new Response("{}", { status: 401 }) : []) });
    expect((await lookOnGitHub(repo, "abc", [readNote], { ...h, token: "made-up-token" })).marks.get(1)!.state).toBe("none");
  });

  it("says whether private reports are on, what the owner's own security file says, and that the clone is behind", async () => {
    const h = hub({ "/repos/o/r/private-vulnerability-reporting": () => ({ enabled: false }), "/repos/o/.github/contents/SECURITY.md": () => new Response("Report to safe@o.app"), "/repos/o/r/compare/abc...HEAD": () => ({ ahead_by: 3 }), "/repos/o/r": () => ({ archived: true, has_issues: false }), "/repos/o/r/issues": () => [] });
    expect(await lookOnGitHub(repo, "abc", [readNote], h)).toMatchObject({ privateReports: false, behind: 3, archived: true, noIssues: true, contact: { to: "safe@o.app", file: "SECURITY.md in o/.github" } });
  });
});
