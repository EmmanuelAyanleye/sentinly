import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Assumption } from "../src/config/assumptions.js";
import { parseConfig } from "../src/config/load.js";
import { buildEntries, type LockEntry } from "../src/lock/entries.js";
import { makeLock } from "../src/lock/file.js";
import { hint, sentence, thingOf } from "../src/report/hints.js";
import { answerText, BLIND_SPOTS, esc, FEEDBACK_URL, renderReport, requestText } from "../src/report/page.js";
import { projectName } from "../src/report/project.js";
import type { RunResult } from "../src/run/engine.js";
import type { Try } from "../src/run/results.js";
import { minimalConfig, tempDir } from "./helpers.js";

const config = { ...parseConfig(minimalConfig("http://localhost:1")), roles: ["customer", "staff"], can_access_others: ["staff"] };

const t = (over: Partial<Try>): Try => ({
  action: "GET /api/bookings/{id}",
  pass: "main",
  role: "customer",
  caller: "customer 1",
  target: "other",
  targetOwner: "customer 2",
  request: { method: "GET", path: "/api/bookings/2" },
  result: "allowed",
  status: 200,
  fields: ["id", "note"],
  leaks: ["customer 2"],
  ...over,
});

function run(tries: Try[], skipped: RunResult["skipped"] = []): RunResult {
  return {
    version: 1,
    runId: "r1",
    startedAt: "2026-12-20T10:00:00.000Z",
    finishedAt: "2026-12-20T10:01:00.000Z",
    app: "http://localhost:1",
    roles: ["anonymous", "customer", "staff"],
    accounts: [],
    actions: [...new Set(tries.map((x) => x.action))],
    records: [],
    tries,
    skipped,
    leftovers: [],
    reset: { before: false, after: false },
  };
}

const entry = (over: Partial<LockEntry>): LockEntry => ({ ...buildEntries([t({})], config)[0]!, ...over });

describe("a run that isn't complete", () => {
  const page = (over: Partial<RunResult>, tries: Try[] = [t({ target: "own", leaks: [] }), t({ action: "GET /api/me", target: "none", leaks: [] })]) => {
    const r = { ...run(tries), ...over };
    return renderReport({ run: r, lock: makeLock(config, buildEntries(r.tries, config)) });
  };
  const badge = (html: string) => /<div class="verdict (\w*)"><i><\/i>([^<]*)</.exec(html)!.slice(1);
  const box = (html: string) => /<div class="empty">([^<]*)/.exec(html)![1];
  const covers = (html: string) => /<b>(\d+)%<\/b><span>of actions tried/.exec(html)![1];

  it("says nothing of the kind when it is", () => {
    expect([badge(page({})), box(page({})), covers(page({}))]).toEqual([["ok", "Nothing looks risky"], "Nothing looks risky. Every red rule passed.", "100"]);
  });

  it("says so in the badge and the findings when the app stopped, and counts only what was tried to the end", () => {
    const gone = "GET /api/me got no answer within 10 seconds, and nothing after it got an answer either";
    const html = page({ gone }, [t({ target: "own", leaks: [] }), t({ action: "GET /api/me", target: "none", leaks: [] }), t({ action: "GET /api/me", role: "staff", caller: "staff 1", target: "none", result: "skipped", status: undefined, reason: gone, leaks: [] })]);
    expect(badge(html)).toEqual(["part", "Nothing looks risky so far, but the app stopped answering before the end"]);
    expect(box(html)).toBe("Nothing looks risky so far, but this run isn't complete: the app stopped answering before the end. What came after that wasn't tried. It's under “Not checked”.");
    expect(covers(html)).toBe("50");
    expect(html).not.toMatch(/Every red rule passed|tried every action/);
    expect(html).toContain(esc(gone));
    // What it did find is still a finding.
    expect(badge(page({ gone }, [t({})]))).toEqual(["bad", "1 finding to fix, and the app stopped answering before the end"]);
  });

  it("says so when one request got no answer", () => {
    const html = page({ unanswered: [{ action: "DELETE /api/bookings/{id}", who: "customer 1", whose: "customer 2", why: "no answer within 10 seconds", readBack: "gone" }] });
    expect(badge(html)).toEqual(["part", "Nothing looks risky so far, but 1 request got no answer"]);
    expect(box(html)).not.toMatch(/Every red rule/);
    expect(html).toContain("No answer to DELETE /api/bookings/{id} as customer 1, on a record of customer 2: no answer within 10 seconds. Reading that record again as its owner, it was gone, so there may be a hole in it");
  });
});

describe("sentences and fixes", () => {
  it("says who did what to whose record, in plain words", () => {
    expect(sentence(entry({}))).toBe("A customer read a customer's booking, and got back data of customer 2.");
    expect(sentence(entry({ role: "anonymous", target: "other:admin", action: "POST /api/bookings/{id}/cancel", leaks: [] }))).toBe(
      'Someone signed out used "cancel" on an admin\'s booking.',
    );
    expect(sentence(entry({ role: "staff", target: "other_tenant", action: "DELETE /api/bookings/{id}", leaks: [] }))).toBe(
      "A staff deleted a staff's booking in another organisation.",
    );
    expect(sentence(entry({ target: "none", action: "GET /api/bookings", leaks: ["a 1", "a 2", "b 1", "b 2"] }))).toBe(
      "A customer sent GET /api/bookings and got back data of 4 other accounts.",
    );
    expect(sentence(entry({ pass: "variant:leading_zero", action: "GET /api/bookings/{id}/receipt", leaks: [] }))).toBe(
      "A customer read a customer's booking receipt by spelling the request differently (leading zero).",
    );
  });

  it("names the record an action is about", () => {
    expect(thingOf("DELETE /api/bookings/{bookingId}/comments/{id}")).toBe("comment");
    expect(thingOf("GET /api/users/by-username/{username}/bookings")).toBe("user bookings");
    expect(thingOf("GET /api/addresses/{id}")).toBe("address");
  });

  it("picks a fix by what made it red", () => {
    expect(hint(entry({}))).toMatch(/compare its owner with the signed-in user/);
    expect(hint(entry({ pass: "variant:method_override" }))).toMatch(/X-HTTP-Method-Override/);
    expect(hint(entry({ pass: "broken_token:alg_none", why: "a broken token (alg_none) is accepted" }))).toMatch(/signature and expiry/);
    expect(hint(entry({ stuck: ["role"], why: "extra field stuck: role" }))).toMatch(/Never take role/);
  });
});

describe("a request as shown", () => {
  it("includes the headers a variant added, then the body", () => {
    const t = { request: { method: "POST", path: "/api/bookings/2/comments/96", headers: { "X-HTTP-Method-Override": "DELETE" } } } as unknown as Try;
    expect(requestText(t)).toBe("POST /api/bookings/2/comments/96\nX-HTTP-Method-Override: DELETE");
    const b = { request: { method: "PATCH", path: "/x", body: { a: 1 } } } as unknown as Try;
    expect(requestText(b)).toBe('PATCH /x\n{\n  "a": 1\n}');
  });
});

describe("the report page", () => {
  const tries = [
    t({}),
    t({ role: "staff", caller: "staff 1", leaks: [] }),
    t({ role: "anonymous", caller: "signed out", target: "other:customer", result: "denied", status: 401, leaks: [], fields: [] }),
    t({ action: "GET /api/<script>alert(1)</script>", target: "none", request: { method: "GET", path: "/api/<script>" }, result: "denied", status: 404, leaks: [] }),
    t({ action: "DELETE /api/bookings/{id}", result: "skipped", status: undefined, reason: "no booking record of customer 2", leaks: [] }),
  ];
  const lock = makeLock(config, buildEntries(tries, config));
  const html = renderReport({ run: run(tries, [{ action: "POST /api/logout", reason: "would sign the test account out" }]), lock });

  it("is one file with nothing loaded from elsewhere", () => {
    expect(html).not.toMatch(/<script[^>]+src=|<link |@import|url\(/i);
    const links = [...html.matchAll(/https?:\/\/[^"'<>\s]+/g)].map((m) => m[0]);
    expect(new Set(links)).toEqual(new Set([FEEDBACK_URL, "http://localhost:1"]));
  });

  it("escapes everything that came from the app", () => {
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain(esc("GET /api/<script>alert(1)</script>"));
    // Inside the data block, < is written as \u003c so nothing can close the script element.
    const data = /<script type="application\/json" id="data">([\s\S]*?)<\/script>/.exec(html)![1]!;
    expect(data).not.toContain("<");
    expect(Object.keys(JSON.parse(data))).toHaveLength(lock.entries.length);
  });

  it("shows the answer of each one, and what became of the record where there was none", () => {
    const none = { result: "allowed", status: undefined, readBack: "gone" } as unknown as LockEntry;
    expect(answerText(none)).toBe("none, and reading the record back showed it was gone");
    expect(answerText({ ...none, readBack: "changed" })).toBe("none, and reading the record back showed it was changed");
    expect(answerText({ ...none, result: "error" })).toBe("error");
    expect(answerText({ result: "denied", status: 404, readBack: "unchanged" })).toBe("404 (denied)");
    const page = renderReport({ run: run(tries), lock: makeLock(config, lock.entries.map((e) => (e.colour === "red" ? { ...e, ...none } : e))) });
    const data = JSON.parse(/<script type="application\/json" id="data">([\s\S]*?)<\/script>/.exec(page)![1]!) as Record<string, { answer: string }>;
    expect(data[lock.entries.find((e) => e.colour === "red")!.id]!.answer).toBe(answerText(none));
    expect(page).toContain('kv(dl, "Answer", d.answer);');
  });

  it("shows the summary, the findings with replay commands, the grid and the not-checked list", () => {
    const red = lock.entries.find((e) => e.colour === "red")!;
    expect(html).toContain("<b>1</b><span>look risky</span>");
    expect(html).toContain("A customer read a customer&#39;s booking, and got back data of customer 2.");
    expect(html).toContain(`npx sentinly replay ${red.id}`);
    expect(html).toContain('class="cell red"');
    expect(html).toContain('class="cell expected"');
    expect(html).toContain("<code>POST /api/logout</code>: would sign the test account out");
    expect(html).toContain("no booking record of customer 2");
    for (const line of BLIND_SPOTS) expect(html).toContain(esc(line));
    expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
  });

  it("lists entries marked wrong first", () => {
    const wrong = { ...lock, entries: lock.entries.map((e) => (e.colour === "green" && e.role === "anonymous" ? { ...e, verdict: "wrong" as const } : e)) };
    const page = renderReport({ run: run(tries), lock: wrong });
    const findings = page.slice(page.indexOf("<h2>Findings</h2>"), page.indexOf("<h2>Who can do what</h2>"));
    expect(findings.indexOf("marked wrong")).toBeGreaterThan(0);
    expect(findings.indexOf("marked wrong")).toBeLessThan(findings.indexOf("A customer read"));
  });
});

describe("the assumptions", () => {
  const lock = makeLock(config, []);
  const one = (over: Partial<Assumption>): Assumption => ({ id: "a1", kind: "public", about: "GET /a", decided: true, confidence: "high", reason: "the README says so", by: "guess", hides: 0, risky: 0, ...over });
  const page = (assumptions: Assumption[]) => renderReport({ run: run([]), lock, assumptions });
  const bar = (html: string) => /<details class="fold" id="assumed">(<summary>.*?<\/summary>)/s.exec(html)?.[1];

  it("are in a closed drop-down that says what's in it", () => {
    const html = page([one({}), one({ id: "a2", confidence: "low", decided: false }), one({ id: "a3", hides: 2 }), one({ id: "a4", by: "you", hides: 3 })]);
    const closed = bar(html)!;
    expect(closed).toContain("4 assumptions");
    expect(closed).toContain('<span class="whenshut">Show</span><span class="whenopen">Hide</span>');
    // Folding them away doesn't hide that some need a look. One you settled isn't a guess any more.
    expect(closed).toContain("1 unsure");
    expect(closed).toContain("1 could hide a risk if wrong");
    expect(closed).toContain("1 you settled");
    const list = html.slice(html.indexOf('id="assumed"'), html.indexOf("</details>"));
    for (const id of ["a1", "a2", "a3", "a4"]) expect(list).toContain(`data-id="${id}"`);
    // The command to save what was marked stays in sight when the list is closed.
    expect(list).not.toContain('id="fixbar"');
  });

  it("say only what there is, and nothing when there are none", () => {
    expect(bar(page([one({})]))).toMatch(/>1 assumption<\/span><span class="foldbtn">/);
    expect(page([])).not.toContain('id="assumptions"');
  });
});

describe("which project a report is about", () => {
  const lock = makeLock(config, []);

  it("is in the title and the heading, and the folder too when it's called something else", () => {
    const html = renderReport({ run: run([]), lock, project: { name: "<Shop>", folder: "shop-copy" } });
    expect(html).toContain("<title>&lt;Shop&gt; · Sentinly report</title>");
    expect(html).toContain('Who can do what in <span class="project">&lt;Shop&gt;</span>');
    expect(html).toContain("In the folder shop-copy");
    expect(renderReport({ run: run([]), lock, project: { name: "shop" } })).not.toContain("In the folder");
  });

  it("comes from the project's own files, or its folder", () => {
    const inFolder = (folder: string, files: Record<string, string>) => {
      const dir = tempDir(Object.fromEntries(Object.entries({ "x.txt": "", ...files }).map(([f, text]) => [`${folder}/${f}`, text])));
      return projectName(join(dir, folder));
    };
    expect(inFolder("shop", { "package.json": '{"name":"@acme/shop"}' })).toEqual({ name: "@acme/shop" });
    expect(inFolder("Copy of it", { "package.json": '{"name":"bookings"}' })).toEqual({ name: "bookings", folder: "Copy of it" });
    // What a starter called it says nothing.
    for (const name of ["my-app", "vite-project", "server", "nextjs-app", ""]) expect(inFolder("shop", { "package.json": JSON.stringify({ name }) })).toEqual({ name: "shop" });
    expect(inFolder("shop", { "package.json": "{ not json" })).toEqual({ name: "shop" });
    expect(inFolder("x", { "pyproject.toml": '[build-system]\nname = "no"\n\n[project]\nversion = "1"\nname = "clinic"\n' })).toEqual({ name: "clinic", folder: "x" });
    expect(inFolder("clinic", {})).toEqual({ name: "clinic" });
  });
});
