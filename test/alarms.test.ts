// What isn't an alarm, on small apps with something next to it that is.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { formatAuto, runAuto, type AutoOutcome } from "../src/commands/auto.js";
import { assumptionsOf } from "../src/config/assumptions.js";
import { parseConfig } from "../src/config/load.js";
import { buildEntries, NO_EFFECT, recolour, type LockEntry } from "../src/lock/entries.js";
import { contextFromLock } from "../src/lock/scope.js";
import { groupFindings } from "../src/report/findings.js";
import { checkedText, hint, sentence } from "../src/report/hints.js";
import { namesIn, safeKey, sameField } from "../src/run/owned.js";
import type { Try } from "../src/run/results.js";
import { leakyApp, mixedApp, nothingToDoApp, trackingApp } from "./alarm-apps.js";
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

  it("flags a key that turns out to be in the other account's records too, and a courier's whose id is the order's number", () => {
    expect(entry(a.o, "GET /orders/{id}/label", "member", "own")).toMatchObject({ colour: "yellow", exposed: ["api_token", "carrier_secret"], notes: expect.arrayContaining(["private_field"]) });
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

describe("a leak that looks like something fine", () => {
  const a = app(leakyApp);
  const all = () => a.o.map!.written.lock.entries;

  it("counts only what signed out really got as public", () => {
    // The board shows an email too, but only to members.
    expect(entry(a.o, "GET /board", "anonymous").theirs?.every((f) => f.field === "title")).toBe(true);
    expect(entry(a.o, "GET /people")).toMatchObject({ colour: "red", leaks: ["member 2"], theirs: [{ of: "member 2", field: "email" }] });
  });

  it("flags a key in the caller's own record that every account gets, or that's somebody else's", () => {
    expect(entry(a.o, "GET /tasks/{id}/receipt", "member", "own").exposed).toEqual(["stripe_secret"]);
    expect(entry(a.o, "GET /tasks/{id}/helper", "member", "own").exposed).toEqual(["api_token"]);
    // Its own link is fine, even where it names the owner.
    for (const own of ["GET /tasks/{id}", "GET /tasks/{id}/share", "GET /tasks/{id}/people"]) expect([own, entry(a.o, own, "member", "own").exposed]).toEqual([own, undefined]);
  });

  it("flags somebody else's key inside the caller's own record, whatever it's called", () => {
    const flagged: Record<string, string[]> = { swap: ["session_token"], watching: ["access_token"], flat: ["helper_api_token"], camel: ["courierTokens.access"], device: ["access_token"], runner: ["access_token"], customer: ["customer_token"], courier: ["door_token"], latest: ["access_token"], editor: ["door_token"], bare: ["editor_token"], kiosk: ["access_token"], badge: ["access_token"], tablet: ["access_token"] };
    for (const [path, exposed] of Object.entries(flagged)) {
      const e = entry(a.o, `GET /tasks/{id}/${path}`, "member", "own");
      expect([path, e.exposed, e.colour, e.notes?.includes("private_field")]).toEqual([path, exposed, "yellow", true]);
    }
    // The same shapes, about the caller or something of the caller's.
    expect(entry(a.o, "GET /tasks/{id}/mine", "member", "own").exposed).toBeUndefined();
    // Making something can make more things with it. That doesn't make a runner's sign-in the caller's.
    expect(entry(a.o, "POST /orders").exposed).toBeUndefined();
    expect(entry(a.o, "POST /errands").exposed).toEqual(["access_token", "refresh_token"]);
    expect(entry(a.o, "GET /notes/{id}/parent", "member", "own").exposed).toBeUndefined();
  });

  it("flags the app's own key in an answer to a create, and a password hash even for its owner", () => {
    // The same one for both accounts, and one that was already there before anybody made a badge.
    expect(entry(a.o, "POST /tasks").exposed).toEqual(["mail_secret"]);
    expect(entry(a.o, "POST /badges").exposed).toEqual(["map_token"]);
    expect(entry(a.o, "GET /me").exposed).toEqual(["app_secret", "password_hash"]);
  });

  it("knows a secret by what it's inside, and short reset codes", () => {
    expect(entry(a.o, "GET /team").exposed).toEqual(["api_key.value", "password.salt", "password.value", "reset_token", "session_tokens.{key}", "tokens.access", "tokens.refresh"]);
  });

  it("never writes an id, an email or a session key down as the name of a field", () => {
    const e = entry(a.o, "GET /online");
    expect(e.theirs).toEqual([{ of: "member 2", field: "{key}.email" }]);
    expect(e.fields).toEqual(["{key}"]);
    expect(sentence(e)).toBe("A member sent GET /online and got back member 2's email.");
    // Names that look like words are data as well, when what's under each looks the same.
    expect(entry(a.o, "GET /sessions").theirs).toEqual([{ of: "member 2", field: "{key}.email" }]);
    expect(entry(a.o, "GET /sessions").fields).toEqual(["{key}"]);
    expect(entry(a.o, "GET /session").fields).toEqual(["{key}"]);
    const written = readFileSync(join(a.dir, "sentinly/sentinly.lock"), "utf8");
    expect(written).not.toMatch(/sess_|made-up-|acc-1|fabtz|lantern|maple/);
    expect(a.html).not.toMatch(/sess_[a-z0-9]{6}/);
  });

  it("gives a visitor's key to that visitor only in the answer that made it", () => {
    expect(entry(a.o, "POST /visits", "anonymous").exposed).toBeUndefined();
    expect(entry(a.o, "GET /visits/recent", "anonymous").exposed).toEqual(["visitor_token"]);
    expect(entry(a.o, "POST /ping", "anonymous").exposed).toEqual(["visitor_token"]);
  });

  it("knows that a record made by an action the config doesn't list is its caller's", () => {
    expect(all().filter((e) => e.action === "GET /tasks/{id}" && e.role === "member" && e.target === "seen" && e.colour === "red")).toEqual([]);
  });

  it("tells names from data", () => {
    const names = ["email", "address1", "addressLine2", "sha256", "oauth2Token", "last_30", "p95", "iPhone12Model", "internationalStandardBookNumber", "2faEnabled", "x-request-id", "created_at", "en-US", "html5", "S3BucketName", "24h", "base64", "md5Hash", "tracking_token", "isoAlpha3Code", "Full name"];
    names.push("csrfToken", "webhookUrl", "i18nKey", "weekday", "thumbnailUrl", "last7Days", "days_30", "xlsxFile", "wind_speed_mph");
    expect(names.map((n) => safeKey(n))).toEqual(names);
    const data: Array<[string, string]> = [["ada@example.com", "{email}"], ["17", "{id}"], ["user_17", "{id}"], ["2026-12-22", "{id}"], ["3f2b8c1e-1111-4222-8333-444455556666", "{id}"], ["sess_iowb7e01", "{key}"], [["sk", "live", "51Hq8ZtR2v"].join("_"), "{key}"], ["9f86d081884c7d659a2f", "{key}"], [[{ alg: "none" }, { sub: "1" }, "signature"].map((x) => Buffer.from(JSON.stringify(x)).toString("base64url")).join("."), "{key}"], ["V1StGXR8_Z5jdHi6B-myT", "{key}"], ["sn-mark-ab12cd-member-1", "{key}"]];
    for (const start of ["sess", "sk", "cus", "tok"]) data.push([`${start}_word`, "{key}"]);
    // Random only in a part of it, and in parts too short to tell by themselves.
    data.push(["information_kq7x2z9w_description", "{key}"], ["hVq-Osq_xK9z", "{key}"]);
    expect(data.map(([k]) => [k, safeKey(k)])).toEqual(data);
  });

  it("lets next to no random key through, whatever makes it", () => {
    // The same ones every time, so this can't fail now and then.
    let seed = 7;
    const next = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const from = (letters: string, n: number) => Array.from({ length: n }, () => letters[Math.floor(next() * letters.length)]).join("");
    const [small, all] = ["abcdefghijklmnopqrstuvwxyz0123456789", "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"];
    const kinds: Record<string, () => string> = { base36: () => from(small, 11), session: () => `sess_${from(small, 11)}`, customer: () => `cus_${from(all, 14)}`, bare: () => from(all, 14), nanoid: () => from(`${all}_-`, 21), secret: () => ["sk", "live", from(all, 24)].join("_"), capitals: () => from("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567", 16) };
    for (const [kind, make] of Object.entries(kinds)) {
      const keys = Array.from({ length: 4_000 }, make);
      expect([kind, keys.filter((k) => safeKey(k) === k).length < 40]).toEqual([kind, true]);
      expect([kind, keys.filter((k) => namesIn({ [k]: { email: "a" } })(k) === k).length < 16]).toEqual([kind, true]);
      // In a list of them, none at all.
      expect([kind, keys.filter((k, i) => namesIn({ [k]: { email: "a" }, [keys[(i + 1) % 4_000]!]: { email: "b" } })(k) === k)]).toEqual([kind, []]);
    }
  });

  it("goes by what the names are next to", () => {
    const names = (o: Record<string, unknown>) => Object.keys(o).map(namesIn(o));
    const someone = { id: 1, email: "a" };
    expect(names({ maple: someone, lantern: someone })).toEqual(["{key}", "{key}"]);
    // One of them without its email.
    expect(names({ maple: someone, lantern: { id: 2 } })).toEqual(["{key}", "{key}"]);
    expect(names({ "17": someone, "18": someone })).toEqual(["{id}", "{id}"]);
    expect(names({ "17": someone, maple: someone })).toEqual(["{key}", "{key}"]);
    // Parts of one thing, things that look different, and plain values keep their names.
    for (const o of [{ owner: someone, sender: someone }, { maple: { email: "a" }, owner: someone }, { billing_address: someone, shippingAddress: someone }, { maple: someone, lantern: { price: 2, colour: "red" } }, { maple: someone, lantern: 3 }, { maple: "a", lantern: "b" }, { member: someone }, { lantern: someone }, { maple: [someone], lantern: [someone] }]) expect(names(o)).toEqual(Object.keys(o));
  });

  it("doesn't take one list by key for another", () => {
    const same = (here: string, there: string, field = "{key}.name") => sameField({ action: here, field }, { action: there, field: "{key}.name" });
    expect(same("GET /jobs", "GET /jobs")).toBe(true);
    expect(same("GET /candidates", "GET /jobs")).toBe(false);
    expect(same("GET /jobs", "GET /jobs", "name")).toBe(false);
    expect(same("GET /jobs", "GET /jobs", "{key}.email")).toBe(false);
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

  /** A title of member 2's, as customer 1 sees it at /digest and signed out at /jobs. */
  const field = (name: string, value: string) => ({ of: "customer 2", field: name, value });
  const board = { ...config, public: ["GET /jobs"] };
  const digest = { action: "GET /digest", target: "none", leaks: ["customer 2"] };
  const jobs = (theirs: Try["theirs"], over: Partial<Try> = {}): Partial<Try> => ({ action: "GET /jobs", role: "anonymous", caller: "signed out", target: "none", leaks: ["customer 2"], theirs: theirs!, ...over });
  const judged = (...tries: Array<Partial<Try>>) => buildEntries(tries.map(t), board).find((e) => e.action === "GET /digest")!;

  it("takes a field for public only where it's the same one, with every value of it", () => {
    const title = { ...digest, theirs: [field("job.title", "a")] };
    expect(judged(title, jobs([field("title", "a")]))).toMatchObject({ colour: "green", leaks: [] });
    // The same text, under another name.
    expect(judged(title, jobs([field("summary", "a")])).colour).toBe("red");
    // Two of them came back, and only one is on the public list.
    const both = { ...digest, theirs: [field("job.title", "a"), field("job.title", "b")] };
    for (const one of ["a", "b"]) expect(judged(both, jobs([field("title", one)])).colour).toBe("red");
    expect(judged(both, jobs([field("title", "a"), field("title", "b")])).colour).toBe("green");
  });

  it("doesn't take what signed out gets by a trick, or only members get, for public", () => {
    const title = { ...digest, theirs: [field("job.title", "a")] };
    const shut = jobs([], { result: "denied", status: 401, leaks: [] });
    expect(judged(title, shut, jobs([field("title", "a")], { pass: "variant:double_slash" })).colour).toBe("red");
    expect(judged(title, jobs([], { leaks: [] }), jobs([field("title", "a")], { role: "customer", caller: "customer 1" })).colour).toBe("red");
  });

  it("remembers what was public in a check of only part of the app", () => {
    const title = { ...digest, theirs: [field("job.title", "a")] };
    const old = buildEntries([t(title), t(jobs([field("title", "a")]))], board);
    const scoped = (scope: Parameters<typeof contextFromLock>[1], ...tries: Array<Partial<Try>>) => buildEntries(tries.map(t), board, contextFromLock(old, scope)).find((e) => e.action === "GET /digest")!;
    expect(scoped({ actions: ["GET /digest"] }, title)).toMatchObject({ colour: "green", leaks: [] });
    // Only as a customer: /jobs was tried, but not signed out.
    expect(scoped({ roles: ["customer"] }, title, jobs([field("title", "a")], { role: "customer", caller: "customer 1" })).colour).toBe("green");
    // Tried again signed out, and it doesn't show it any more.
    expect(scoped({ actions: ["GET /digest", "GET /jobs"] }, title, jobs([], { leaks: [] })).colour).toBe("red");
  });

  it("says how many results depend on a guess, on other actions too", () => {
    const guessed = { ...board, assumptions: { public: { "GET /jobs": { public: true, confidence: "high" as const, reason: "x", by: "guess" as const } }, roles: {} } };
    const entries = buildEntries([t({ ...digest, theirs: [field("job.title", "a")] }), t(jobs([field("title", "a")]))], guessed);
    expect(entries.map((e) => e.colour).sort()).toEqual(["expected", "green"]);
    // The board itself, and the digest that only repeats it.
    expect(assumptionsOf(guessed, entries)).toMatchObject([{ about: "GET /jobs", hides: 2 }]);
    expect(recolour(entries, { ...guessed, public: [] }).filter((e) => e.colour === "red")).toHaveLength(2);
  });

  it("keeps different causes on one action apart", () => {
    const entries = build({}, { target: "own", pass: "extra_fields", stuck: ["plan"] }, { target: "none", leaks: ["customer 2"] });
    expect(groupFindings(entries.filter((e) => e.colour === "red"))).toHaveLength(3);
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
