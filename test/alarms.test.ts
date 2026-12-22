// What isn't an alarm, on small apps with something next to it that is.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { formatAuto, runAuto, type AutoOutcome } from "../src/commands/auto.js";
import { parseConfig } from "../src/config/load.js";
import { buildEntries, NO_EFFECT, recolour, type LockEntry } from "../src/lock/entries.js";
import { groupFindings } from "../src/report/findings.js";
import { checkedText, hint, sentence } from "../src/report/hints.js";
import { sameField } from "../src/run/owned.js";
import type { Try } from "../src/run/results.js";
import { mixedApp, nothingToDoApp, trackingApp } from "./alarm-apps.js";
import { minimalConfig } from "./helpers.js";

const app = (make: () => string) => {
  const it: { dir: string; o: AutoOutcome; html: string } = { dir: "", o: undefined!, html: "" };
  beforeAll(async () => {
    it.dir = make();
    it.o = await runAuto({ cwd: it.dir, env: {}, yes: true });
    it.html = readFileSync(join(it.dir, "sentinly/report.html"), "utf8");
  }, 60_000);
  return it;
};
const entry = (o: AutoOutcome, action: string, role = "member", target = "none", pass = "main"): LockEntry => {
  const e = o.map!.written.lock.entries.find((x) => x.action === action && x.role === role && x.target === target && x.pass === pass);
  if (!e) throw new Error(`no entry for ${action} as ${role} on ${target}`);
  return e;
};

describe("what a request made is its caller's own", () => {
  const a = app(trackingApp);

  it("doesn't flag the token and receipt of an order in the answer that made it", () => {
    for (const role of ["anonymous", "member"]) {
      const e = entry(a.o, "POST /orders", role);
      expect(e.fields).toContain("tracking_token");
      expect(e.exposed).toBeUndefined();
      expect(e.why).not.toContain("private field");
    }
    expect(entry(a.o, "GET /orders/{id}", "member", "own").exposed).toBeUndefined();
  });

  it("still flags the token of an order somebody else made", () => {
    const e = entry(a.o, "GET /orders/{id}", "member", "other");
    expect(e.colour).toBe("red");
    expect(e.exposed).toEqual(["secret", "tracking_token"]);
  });
});

describe("data anyone can see isn't somebody else's", () => {
  const a = app(mixedApp);

  it("doesn't flag an answer that only repeats what's public", () => {
    const e = entry(a.o, "GET /digest");
    expect(e.theirs).toEqual([expect.objectContaining({ of: "member 2", field: "newest.job_title", public: true })]);
    expect(e.leaks).toEqual([]);
    expect(e.colour).not.toBe("red");
  });

  it("names only the fields that aren't public", () => {
    const e = entry(a.o, "GET /feed");
    expect(e.colour).toBe("red");
    expect(sentence(e)).toBe("A member sent GET /feed and got back member 2's poster_email, which isn't public.");
    expect(hint(e)).toBe("Leave poster_email out of what GET /feed answers, unless it's the caller's own: here it was member 2's.");
    // Seen twice, counted once, wherever the report counts it.
    expect(a.html).toContain("<b>1</b><span>look risky</span>");
    expect(a.html).toContain("1 finding to fix");
    expect(a.html).toContain("Seen 2 times, as member");
  });

  it("is a leak again as soon as the public place isn't public", () => {
    const entries = a.o.map!.written.lock.entries;
    const config = parseConfig(minimalConfig("http://localhost:1"));
    const now = recolour(entries, { ...config, roles: ["member"], can_access_others: [], public: [] });
    expect(now.find((e) => e.action === "GET /digest" && e.role === "member" && e.pass === "main")).toMatchObject({ colour: "red", leaks: ["member 2"] });
  });

  it("goes by the field's name and what it's about, since every text field holds the same marker", () => {
    const jobs = { action: "GET /jobs", field: "items.title" };
    const same = (action: string, field: string, there = jobs) => sameField({ action, field }, there);
    expect(same("GET /applications", "job.title")).toBe(true);
    expect(same("GET /applications", "jobTitle")).toBe(true);
    expect(same("GET /jobs/{id}/summary", "title")).toBe(true);
    expect(same("GET /jobs", "internal_title")).toBe(false);
    expect(same("GET /jobs", "memo")).toBe(false);
    expect(same("GET /messages", "title")).toBe(false);
    expect(same("GET /applications", "employer.name", { action: "GET /jobs", field: "employer.name" })).toBe(true);
    expect(same("GET /applications", "candidate.name", { action: "GET /jobs", field: "employer.name" })).toBe(false);
  });
});

describe("a write that had nothing to change", () => {
  const a = app(nothingToDoApp);

  it("is no effect to check, with what was compared and what would show it", () => {
    const e = entry(a.o, "POST /posts/{id}/tidy", "member", "own");
    expect(e).toMatchObject({ colour: "grey", why: NO_EFFECT });
    expect(checkedText(e)).toBe("Sentinly read GET /posts/{id} as the record's owner before and after, and compared id, owner, remarks and title. Nothing was different, for the owner's own request either.");
    expect(hint(e)).toContain("it needs a post this would change");
    expect(entry(a.o, "POST /posts/{id}/tidy", "member", "other").colour).toBe("green");
    expect(a.html).toContain("<code>POST /posts/{id}/tidy</code>: no effect to check. Sentinly read GET /posts/{id}");
    // Its cell in the grid isn't green, whatever its other spellings answered.
    expect(a.html).toMatch(/title="POST \/posts\/\{id\}\/tidy, member, their own records: grey"/);
    expect(a.html).toMatch(/title="POST \/posts\/\{id\}\/tidy, member, others&#39; records: green"|title="POST \/posts\/\{id\}\/tidy, member, others' records: green"/);
    expect(formatAuto(a.o)).toContain("2 actions had nothing to change on a new record");
  });

  it("still needs a look when it said yes to someone else", () => {
    expect(entry(a.o, "POST /posts/{id}/nudge", "member", "own").why).toBe(NO_EFFECT);
    expect(entry(a.o, "POST /posts/{id}/nudge", "member", "other")).toMatchObject({ colour: "yellow", why: "unclear: answered 2xx but nothing changed" });
  });

  it("still needs a look when the edit asked for something new and didn't get it", () => {
    const e = entry(a.o, "PATCH /posts/{id}", "member", "own");
    expect(e.colour).toBe("yellow");
    expect(checkedText(e)).toContain("compared title. Nothing was different.");
  });
});

describe("the fix, and how often", () => {
  const config = { ...parseConfig(minimalConfig("http://localhost:1")), roles: ["customer", "staff"], can_access_others: ["staff"] };
  const t = (over: Partial<Try>): Try => ({ action: "GET /things/{id}", pass: "main", role: "customer", caller: "customer 1", target: "other", request: { method: "GET", path: "/things/2" }, result: "allowed", status: 200, fields: [], leaks: [], ...over });
  const build = (...tries: Array<Partial<Try>>) => buildEntries(tries.map(t), config);

  it("names the field that came back, and nothing that didn't", () => {
    const [hash] = build({ action: "GET /me", target: "none", notes: ["private_field"], exposed: ["password_hash"] });
    expect(hash!.why).toBe("private field: password_hash");
    expect(hint(hash!)).toMatch(/^Leave password_hash out of what GET \/me answers\. Nobody needs it/);
    expect(hint(hash!)).not.toMatch(/token|secret/);
    const [token] = build({ action: "GET /things", target: "none", notes: ["private_field"], exposed: ["access_token"] });
    expect(hint(token!)).toMatch(/^Leave access_token out of what GET \/things answers here\. It isn't for a record this caller made/);
    expect(hint(token!)).not.toMatch(/password|secret/);
    const [stuck] = build({ target: "own", pass: "extra_fields", stuck: ["plan"] });
    expect(hint(stuck!)).toContain("Never take plan from the request body");
    for (const framework of ["fastapi", "django"]) {
      expect(hint(hash!, framework)).toContain("password_hash");
      expect(hint(stuck!, framework)).toContain("plan");
      expect(hint(stuck!, framework)).not.toMatch(/organisation|owner/);
    }
  });

  it("shows the same action and cause once, with every try behind it", () => {
    const entries = build({}, { target: "other:staff" }, { pass: "param_swap" }, { target: "own", pass: "variant:double_slash" }, { target: "own", pass: "variant:letter_case" }, { target: "own", pass: "variant:head" });
    const groups = groupFindings(entries.filter((e) => e.colour === "red"));
    // Another account's record, three ways. The path spellings need one fix, HEAD another.
    expect(groups.map((g) => g.length).sort()).toEqual([1, 2, 3]);
    // Another action is another finding.
    expect(groupFindings(build({}, { action: "GET /others/{id}" }))).toHaveLength(2);
  });
});
