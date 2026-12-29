// Firestore rules, with a stand-in for Firebase's emulator (test/fake-emulator.ts), so no Java is
// needed. The real one is in e2e/firebase-checks.mjs.
import { chmodSync, cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { formatAuto, runAuto } from "../src/commands/auto.js";
import { runDoctor } from "../src/commands/doctor.js";
import { runInit } from "../src/commands/init.js";
import { runCheck } from "../src/commands/check.js";
import { startReview } from "../src/commands/review.js";
import { ConfigError, loadConfig, parseConfig } from "../src/config/load.js";
import { findFirebase, NoRulesError } from "../src/firebase/project.js";
import { readRules, RulesError } from "../src/firebase/rules.js";
import { holds, solve, type State } from "../src/firebase/solve.js";
import { envOf } from "../src/firebase/model.js";
import { groupFindings } from "../src/report/findings.js";
import { ruleSentence } from "../src/report/hints.js";
import { colourOf, type LockEntry } from "../src/lock/entries.js";
import { FakeEmulator, inRules, modelFrom } from "./fake-emulator.js";
import { tempDir } from "./helpers.js";

vi.mock("../src/firebase/emulator.js", async (load) => ({
  ...(await load<typeof import("../src/firebase/emulator.js")>()),
  findTools: () => ({ firebase: "firebase", version: "15.0.0" }),
  startEmulator: async (rules: string) => Object.assign(new FakeEmulator(rules), { stop: async () => {} }),
}));
const real = await vi.importActual<typeof import("../src/firebase/emulator.js")>("../src/firebase/emulator.js");

const project = (rules: string, more: Record<string, string> = {}) => tempDir({ "firebase.json": '{ "firestore": { "rules": "firestore.rules" } }', "firestore.rules": rules, ...more });
const demo = (name: string) => {
  const dir = tempDir();
  cpSync(join("demos", name), dir, { recursive: true, filter: (p) => !/HOLES\.md$|README\.md$|sentinly(\.yml)?$/.test(p) });
  return dir;
};
const auto = (dir: string) => runAuto({ cwd: dir, env: {}, yes: true });
const risky = (entries: LockEntry[]) => groupFindings(entries.filter((e) => e.colour === "red")).map((l) => ruleSentence(l));
/** What's worth a look, but for what these short rules don't say about the fields: test/firebase-fields.test.ts is about those. */
const looks = (entries: LockEntry[]) => entries.filter((e) => e.colour === "yellow" && !e.why.startsWith("unsure: "));
/** The findings of one set of rules, in the report's words. */
const found = async (body: string, code: Record<string, string> = {}) => risky((await auto(project(inRules(body), code))).map!.written.lock.entries);

const HOLES = [
  "A customer can make themselves an admin: they may write role in their own user record.",
  "A customer can read other people's orders.",
  "A customer can give their own order to somebody else, by changing userId.",
  "A customer can add addresses in other people's names.",
  "A customer can change and delete other people's reviews.",
  "Anyone, even signed out, can read any message.",
  "A customer can change and delete any setting.",
];

describe("the demo shop", () => {
  it("has exactly its planted holes found, each with its rule and a fix", async () => {
    const dir = demo("firebase");
    const o = await auto(dir);
    const { entries } = o.map!.written.lock;
    expect(risky(entries).sort()).toEqual([...HOLES].sort());
    const lines = readFileSync(join(dir, "firestore.rules"), "utf8").split("\n");
    for (const e of entries.filter((x) => x.colour === "red")) {
      expect(e.rule).toMatchObject({ file: "firestore.rules" });
      expect(lines[e.rule!.line - 1]!.trim().split(":")[0]).toBe(e.rule!.allow.split(":")[0]);
      expect(e.rule!.fix.length).toBeGreaterThan(40);
    }
    const html = readFileSync(join(dir, "sentinly/report.html"), "utf8");
    expect(html).toContain("The rule that lets it through, in match /orders/{orderId}");
    expect(html).toContain("firestore.rules line 24");
    expect(html).toContain('<code class="write">allow read: if resource.data.userId == request.auth.uid || isAdmin();</code>');
    expect(html).toContain("grouped by the rule that lets it through");
    const said = formatAuto(o);
    expect(said).toContain("Your real Firebase project and its data weren't touched");
    expect(said).toContain("(firestore.rules line 24)");
  });

  it("comes back clean with safe rules, and shows nothing changed the second time", async () => {
    const dir = demo("firebase-safe");
    const o = await auto(dir);
    expect(risky(o.map!.written.lock.entries)).toEqual([]);
    expect(o.map!.written.lock.entries.filter((e) => e.colour === "yellow")).toEqual([]);
    expect(o.map!.result.partly ?? []).toEqual([]);
    expect(formatAuto(o)).toContain("Nothing looks risky");
    const again = await runCheck({ cwd: dir, env: {} });
    expect(again.exit).toBe(0);
  });

  // Each rule broken by itself, and what has to be said about it.
  it.each([
    ["role can be changed", " && unchanged('role')", "", "A customer can make themselves an admin: they may write role in their own user record."],
    ["role can be picked when signing up", " && request.resource.data.role == 'customer'", "", "A customer can make themselves an admin"],
    ["orders are for everyone signed in", "allow read, delete: if signedIn() && (resource.data.userId == request.auth.uid || isAdmin());", "allow read, delete: if signedIn();", "A customer can read and delete other people's orders."],
    ["orders can be made for others", "request.resource.data.userId == request.auth.uid && hasJust(['userId', 'items'", "hasJust(['userId', 'items'", "A customer can add orders in other people's names."],
    ["orders can be given away", " && unchanged('userId') && changesOnly(['userId', 'address'", " && changesOnly(['userId', 'address'", "A customer can give their own order to somebody else, by changing userId."],
    ["reviews can be changed by anyone", "resource.data.authorId == request.auth.uid && unchanged('authorId')", "unchanged('authorId')", "A customer can change other people's reviews."],
    ["messages are open", "allow read, delete: if isAdmin();", "allow read, delete: if signedIn();", "A customer can read and delete any message."],
    ["products can be written by anyone", "allow write: if isAdmin();", "allow write: if signedIn();", "A customer can change and delete any product."],
  ])("notices when %s", async (_, from, to, sentence) => {
    const dir = demo("firebase-safe");
    await auto(dir);
    const path = join(dir, "firestore.rules");
    const text = readFileSync(path, "utf8");
    expect(text).toContain(from);
    writeFileSync(path, text.replace(from, () => to));
    const o = await runCheck({ cwd: dir, env: {} });
    expect(o.exit).toBe(1);
    const said = risky(o.now);
    expect(said.some((s) => s.startsWith(sentence)), said.join("\n")).toBe(true);
    expect(said).toHaveLength(1);
  });

  it("suggests fixes that close the hole and leave owners what they had", async () => {
    const dir = demo("firebase");
    const text = readFileSync(join(dir, "firestore.rules"), "utf8");
    const { entries } = (await auto(dir)).map!.written.lock;
    const own = (all: LockEntry[]) => all.filter((e) => e.target === "own" && e.pass === "main" && !e.unowned && e.result === "allowed").map((e) => `${e.role} ${e.action}`);
    for (const [first] of groupFindings(entries.filter((e) => e.colour === "red"))) {
      const { line, fix } = first!.rule!;
      const lines = text.split("\n");
      const end = lines.findIndex((l, i) => i >= line - 1 && l.includes(";"));
      const instead = fix.match(/allow [a-z, ]+: if [^;]+;/g)!;
      expect(instead, fix).toBeTruthy();
      lines.splice(line - 1, end - line + 2, instead.join("\n"));
      const now = (await auto(project(lines.join("\n"), { "src/shop.js": readFileSync(join(dir, "src/shop.js"), "utf8") }))).map!.written.lock.entries;
      const sentence = ruleSentence([first!]);
      expect(risky(now), sentence).toHaveLength(HOLES.length - 1);
      expect(own(now), sentence).toEqual(expect.arrayContaining(own(entries)));
    }
  });
});

describe("other ways to write rules", () => {
  const ORG = "function me(){ return get(/databases/$(database)/documents/users/$(request.auth.uid)).data; }\n";
  const MEMBER = "function member(p){ return exists(/databases/$(database)/documents/teams/$(p)/members/$(request.auth.uid)); }\n";

  it.each([
    ["test mode", "match /{document=**} { allow read, write: if request.time < timestamp.date(2100, 1, 1); }", ["Anyone, even signed out, can read, add, change and delete anything, in any collection."]],
    ["nobody may do anything", "match /{document=**} { allow read, write: if false; }", []],
    ["a list of members in the record", "match /projects/{p} { allow read, delete: if request.auth.uid in resource.data.members; allow create: if request.auth.uid in request.resource.data.members; allow update: if request.auth.uid in resource.data.members && request.auth.uid in request.resource.data.members; }", []],
    ["roles in a map in the record", "match /projects/{p} { allow read: if resource.data.roles[request.auth.uid] in ['owner', 'viewer']; allow delete: if resource.data.roles[request.auth.uid] == 'owner'; }", []],
    ["members in documents of their own", `${MEMBER}match /teams/{p} { allow read: if member(p); match /members/{uid} { allow read: if member(p); allow write: if false; } match /docs/{d} { allow read, write: if member(p); } }`, []],
    [
      "members who add themselves",
      `${MEMBER}match /teams/{p} { allow read: if member(p); match /members/{uid} { allow read: if member(p); allow write: if request.auth.uid == uid; } }`,
      ["A user can let themselves into somebody else's team, by adding a member record for themselves."],
    ],
    ["an organisation in the sign-in", "match /orgs/{org}/files/{f} { allow read, write: if request.auth.token.orgId == org; }", []],
    ["an organisation in the user's document", `${ORG}match /users/{u} { allow read: if request.auth.uid == u; } match /tasks/{t} { allow read, delete: if resource.data.orgId == me().orgId; }`, []],
    [
      "an organisation people pick for themselves",
      `${ORG}match /users/{u} { allow read, write: if request.auth.uid == u; } match /tasks/{t} { allow read: if resource.data.orgId == me().orgId; }`,
      ["A user can move themselves into somebody else's group: they may write orgId in their own user record."],
    ],
    [
      "a list of admins people add themselves to",
      "function admin(){ return exists(/databases/$(database)/documents/admins/$(request.auth.uid)); } match /admins/{u} { allow write: if request.auth.uid == u; } match /logs/{l} { allow read: if admin(); }",
      ["A user can make themselves an admin, by adding an admin record for themselves."],
    ],
    ["only the new owner is looked at", "match /orders/{o} { allow read: if request.auth.uid == resource.data.userId; allow create, update: if request.auth.uid == request.resource.data.userId; }", ["A user can make somebody else's order their own, by putting themselves in userId."]],
    ["the caller's email", "match /tickets/{t} { allow read: if request.auth.token.email == resource.data.email; allow create: if request.auth.token.email == request.resource.data.email; }", []],
    ["a write to what's published", "match /lists/{l} { allow read: if resource.data.visibility == 'public' || resource.data.owner == request.auth.uid; allow delete: if resource.data.visibility == 'public' || resource.data.owner == request.auth.uid; }", ["Anyone, even signed out, can delete other people's lists when visibility is public."]],
  ])("%s", async (_, body, sentences) => {
    const got = await found(body);
    expect(got.sort()).toEqual([...sentences].sort());
  });

  it("gives an owner in the record something to do, so refusals mean something", async () => {
    const strict = `function valid(d){ return d.keys().hasAll(['ownerId','title','createdAt']) && d.keys().hasOnly(['ownerId','title','createdAt','done','rank']) && d.title.matches('^[A-Z].*') && d.title.size() > 3 && d.done is bool && d.rank is int && d.rank >= 1 && d.rank <= 5; }
      match /todos/{id} { allow get, delete: if request.auth.uid == resource.data.ownerId; allow list: if request.auth.uid == resource.data.ownerId && request.query.limit <= 5;
      allow create: if valid(request.resource.data) && request.resource.data.ownerId == request.auth.uid && request.resource.data.createdAt == request.time;
      allow update: if valid(request.resource.data) && resource.data.ownerId == request.auth.uid && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['title','done']); }`;
    const { entries } = (await auto(project(inRules(strict)))).map!.written.lock;
    expect(entries.filter((e) => e.target === "own" && e.pass === "main" && e.result === "allowed").map((e) => e.op).sort()).toEqual(["create", "delete", "get", "list", "update"]);
    expect(entries.filter((e) => e.target !== "own" && e.result === "allowed")).toEqual([]);
  });

  it("says which rules nobody got through on, rather than calling them safe", async () => {
    const o = await auto(project(inRules("match /posts/{p} { allow delete: if resource.data.level == 1 && resource.data.level == 2 && request.auth != null; }")));
    expect(o.map!.result.partly?.map((p) => p.action)).toEqual(["DELETE /posts/{p}"]);
    expect(formatAuto(o)).toContain("Nobody got through on 1 action your rules allow somebody");
  });
});

describe("guesses", () => {
  it("asks once for a rule, and uses the answer for all of it", async () => {
    const dir = project(inRules("match /rides/{r} { allow read: if request.auth != null; allow create: if request.resource.data.riderId == request.auth.uid; }"));
    const asked: string[] = [];
    const o = await runAuto({ cwd: dir, env: {}, ask: async (q) => (asked.push(q), "y") });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("Anyone signed in can");
    expect(loadConfig("sentinly.yml", dir, {}).config.shared?.sort()).toEqual(["GET /rides", "GET /rides/{r}"]);
    expect(risky(o.map!.written.lock.entries)).toEqual([]);
  });

  it("counts what it isn't sure of as a hole, until it's marked", async () => {
    const dir = project(inRules("match /rides/{r} { allow get: if request.auth != null; allow create: if request.resource.data.riderId == request.auth.uid; }"));
    const o = await auto(dir);
    expect(risky(o.map!.written.lock.entries)).toEqual(["A user can read another user's ride."]);
    const id = /--fix (a[0-9a-f]+)/.exec(formatAuto(o))![1]!;
    const fixed = await runAuto({ cwd: dir, env: {}, fix: [id] });
    expect(risky(fixed.check!.now)).toEqual([]);
    expect(loadConfig("sentinly.yml", dir, {}).config.shared).toEqual(["GET /rides/{r}"]);
  });

  it("believes a comment about one thing and not about the other", async () => {
    const rules = (comment: string) => inRules(`match /notes/{n} {\n// ${comment}\nallow get: if request.auth != null;\nallow create: if request.resource.data.userId == request.auth.uid;\n}`);
    expect(risky((await auto(project(rules("Everyone signed in can read notes.")))).map!.written.lock.entries)).toEqual([]);
    expect(risky((await auto(project(rules("TODO: only the owner.")))).map!.written.lock.entries)).toEqual(["A user can read another user's note."]);
  });

  it("takes an account the rules name for staff, and roles from the rules for kinds of user", () => {
    const kinds = (body: string) => modelFrom(inRules(body)).kinds.map((k) => k.name);
    expect(kinds("function isOwner(){ return request.auth.uid == 'abc'; } match /posts/{p} { allow write: if isOwner(); }")).toEqual(["user", "owner"]);
    expect(kinds("match /posts/{p} { allow write: if request.auth.token.role in ['admin', 'editor'] || request.auth.token.superuser == true; }")).toEqual(["user", "admin", "editor", "superuser"]);
  });
});

describe("what counts as risky", () => {
  const entries = async (body: string, code: Record<string, string> = {}) => {
    const dir = project(inRules(body), code);
    const all = (await auto(dir)).map!.written.lock.entries;
    return { all, config: loadConfig("sentinly.yml", dir, {}).config, dir };
  };
  const MINE = "allow create: if request.resource.data.userId == request.auth.uid;";
  const ADMIN = "function admin(){ return request.auth.token.admin == true; }\n";

  it("leaves a record that's up for taking to a person, when the rule looks at its state", async () => {
    const { all } = await entries(`match /rides/{r} { allow read: if request.auth.uid == resource.data.userId; ${MINE} allow update: if resource.data.status == 'waiting' && request.resource.data.userId == request.auth.uid; }`);
    expect(risky(all)).toEqual([]);
    expect(looks(all).map((e) => e.why)).toEqual(["others can take it over, and the rule only looks at status"]);
  });

  it("only blames those who aren't staff for taking over", async () => {
    const got = await found(`${ADMIN}match /orders/{o} { allow read: if request.auth.uid == resource.data.userId; allow delete: if admin(); allow create, update: if request.auth.uid == request.resource.data.userId; }`);
    expect(got).toEqual(["A user can make somebody else's order their own, by putting themselves in userId."]);
  });

  it("says in which state others can change or read it", async () => {
    const open = (op: string, test: string) => `match /lists/{l} { allow ${op}: if ${test} || resource.data.userId == request.auth.uid; ${MINE} }`;
    expect(await found(open("update", "resource.data.visibility == 'public'"))).toContain("Anyone, even signed out, can change other people's lists when visibility is public.");
    // What's published is meant to be seen. A level could mean anything.
    const published = (await entries(open("get", "resource.data.visibility == 'public'"))).all;
    expect(looks(published)).toEqual([]);
    expect(published.map((e) => e.why)).toContain("shared by its owner: visibility is public");
    const level = (await entries(open("get", "resource.data.level == 3"))).all;
    expect(new Set(looks(level).map((e) => e.why))).toEqual(new Set(["others can read it when level is 3"]));
  });

  it("lets a kind of user do what the rules give to it alone", async () => {
    const { all } = await entries("match /parcels/{p} { allow read: if request.auth.token.role == 'courier'; }");
    expect(risky(all)).toEqual([]);
    expect(all.filter((e) => e.colour === "expected").map((e) => [e.role, e.why])).toContainEqual(["courier", "your rules let courier do this"]);
  });

  it("takes shared to mean reading, by whoever is signed in", () => {
    const config = parseConfig("version: 1\nframework: firebase\nfirebase: { rules: firestore.rules }\nroles: [user]\ncan_access_others: []\nshared: [\"GET /notes/{n}\", \"PATCH /notes/{n}\"]\n", {});
    const colour = (action: string, role: string) => colourOf({ action, role, target: "other:user", pass: "main", result: "allowed", status: 200, leaks: [], op: action.startsWith("GET") ? "get" : "update" } as never, { config, openSignedOut: new Set() } as never).colour;
    expect(colour("GET /notes/{n}", "user")).toBe("expected");
    expect(colour("GET /notes/{n}", "anonymous")).toBe("red");
    expect(colour("PATCH /notes/{n}", "user")).toBe("red");
  });

  it("guesses what's public from what the rules say about it", async () => {
    const guess = async (body: string, action: string, code: Record<string, string> = {}) => (await entries(body, code)).config.assumptions?.public[action];
    const staff = "allow write: if admin();";
    expect(await guess(`${ADMIN}match /products/{p} { allow read: if true; ${staff} }`, "GET /products")).toMatchObject({ public: true, confidence: "high" });
    // Firebase's test mode, which runs out by itself.
    expect(await guess(`${ADMIN}match /products/{p} { allow read: if request.time < timestamp.date(2100, 1, 1); ${staff} }`, "GET /products")).toMatchObject({ public: false, reason: expect.stringContaining("open until a date") });
    expect(await guess(`${ADMIN}match /{document=**} { allow read: if true; } match /products/{p} { ${staff} }`, "GET /products")).toMatchObject({ public: false, reason: expect.stringContaining("every collection at once") });
    expect(await guess(`${ADMIN}match /branches/{p} { allow read: if true; allow write: if admin() && request.resource.data.keys().hasOnly(['title', 'salary']); }`, "GET /branches")).toMatchObject({ public: false, reason: expect.stringContaining("salary") });
    expect(await guess(`${ADMIN}match /callbacks/{p} { allow create: if request.resource.data.keys().hasOnly(['when', 'title']); allow read: if admin(); }`, "POST /callbacks")).toMatchObject({ public: true, reason: expect.stringContaining("works like a form") });
  });

  it("takes an account named by its id for staff, whatever it's called", async () => {
    const { config } = await entries("function isBoris(){ return request.auth.uid == 'abc'; } match /posts/{p} { allow read: if true; allow write: if isBoris(); }");
    const [name] = config.can_access_others!;
    expect(config.can_access_others).toHaveLength(1);
    expect(config.assumptions?.roles[name!]).toMatchObject({ allowed: true, confidence: "high", reason: "your rules name this account by its id or email" });
  });

  it("writes fixes that work for records without the field", async () => {
    const { all } = await entries("function admin(){ return get(/databases/$(database)/documents/users/$(request.auth.uid)).data.role == 'admin'; } match /users/{u} { allow read, write: if request.auth.uid == u; } match /logs/{l} { allow read: if admin(); }");
    const { fix } = all.find((e) => e.pass === "new_role:admin" && e.colour === "red")!.rule!;
    expect(fix).toContain("!request.resource.data.diff(resource.data).affectedKeys().hasAny(['role'])");
    expect(fix).not.toContain("request.resource.data.role == resource.data.role");
  });

  it("names its project in every report", async () => {
    const { dir } = await entries("match /notes/{n} { allow read: if false; }", { "package.json": '{"name":"night-shop"}' });
    const title = () => /<title>(.*)<\/title>/.exec(readFileSync(join(dir, "sentinly/report.html"), "utf8"))![1];
    expect(title()).toBe("night-shop · Sentinly report");
    writeFileSync(join(dir, "package.json"), '{"name":"day-shop"}');
    await runCheck({ cwd: dir, env: {} });
    expect(title()).toBe("day-shop · Sentinly report");
    const server = await startReview({ cwd: dir, env: {} });
    try {
      expect(await (await fetch(server.url)).text()).toContain("<title>day-shop · Sentinly report</title>");
    } finally {
      await server.close();
    }
  });
});

describe("reading rules", () => {
  const st = (over: Partial<State> = {}): State => ({ op: "update", me: { uid: "u1", token: { email: "a@b.c" } }, vars: {}, path: "x/1", old: { a: 1, tags: ["x"], owner: "u1" }, fresh: { a: 1, owner: "u1" }, docs: {}, limit: 10, ...over });
  const test = (condition: string, over: Partial<State> = {}) => {
    const [allow] = readRules(inRules(`match /x/{id} { allow update: if ${condition}; }`)).allows;
    return holds(allow!.condition, envOf(allow!), st(over));
  };

  // The way Firebase's own emulator answers these.
  it.each([
    ["request.auth != null", true],
    ["resource.data.owner == request.auth.uid", true],
    ["resource.data.missing == 'x'", false],
    ["true || resource.data.missing == 'x'", true],
    ["resource.data.a is int", true],
    ["resource.data.a is float", false],
    ["'abc'.matches('b')", false],
    ["'abc'.matches('.b.')", true],
    ["request.resource.data.keys().hasOnly(['a', 'owner', 'other'])", true],
    ["request.resource.data.diff(resource.data).affectedKeys().hasOnly(['tags'])", true],
    ["request.resource.data.get('role', 'user') == 'user'", true],
    ["'x' in resource.data.tags", true],
    ["1 + 1 == 2 && 7 % 4 == 3", true],
  ])("%s is %s", (condition, value) => {
    expect(test(condition) === true).toBe(value);
  });

  it("finds a record that a rule would let through", () => {
    const [allow] = readRules(inRules("match /x/{id} { allow get: if resource.data.status == 'open' && resource.data.count > 3; }")).allows;
    const [best] = solve(allow!.condition, envOf(allow!), st({ op: "get", old: { status: "shut", count: 0 }, fresh: null }));
    expect(best).toMatchObject({ sure: true, state: { old: { status: "open" } } });
  });

  it("says which line it can't read", () => {
    const wrong = (body: string) => {
      try {
        readRules(inRules(body));
      } catch (err) {
        return err as RulesError;
      }
      return undefined;
    };
    expect(wrong("match /a/{b} {\n  allow read: if (true;\n}")).toMatchObject({ line: 5 });
  });

  it("starts nothing and writes nothing when they can't be read", async () => {
    const dir = project("service cloud.firestore { match /databases/{d}/documents { match /a/{b} { allow read: if");
    await expect(auto(dir)).rejects.toThrow(/Sentinly can't read firestore.rules: line 1/);
    expect(existsSync(join(dir, "sentinly.yml"))).toBe(false);
  });
});

describe("finding the project", () => {
  const RULES = inRules("match /notes/{n} { allow read: if resource.data.userId == request.auth.uid; }");

  it("reads a firebase.json with comments, and names what else it uses", () => {
    const dir = tempDir({ "firebase.json": '{\n// the rules\n"firestore": { "rules": "config/fs.rules", }, "storage": {}, "functions": [], /* x */ "hosting": { "public": "http://x" } }', "config/fs.rules": RULES });
    expect(findFirebase(dir)).toEqual({ rules: "config/fs.rules", others: [], uses: ["Cloud Functions", "Cloud Storage"] });
  });

  it("takes the usual database first, and says the others weren't tested", async () => {
    const dir = tempDir({ "firebase.json": '{"firestore":[{"database":"eu","rules":"eu.rules"},{"database":"(default)","rules":"main.rules"}],"storage":{"rules":"storage.rules"}}', "eu.rules": RULES, "main.rules": RULES });
    expect(findFirebase(dir)).toMatchObject({ rules: "main.rules", others: ["eu.rules"] });
    const o = await auto(dir);
    const said = formatAuto(o);
    expect(said).toContain("Not tested: Cloud Storage");
    expect(said).toContain("eu.rules");
    expect(readFileSync(join(dir, "sentinly/report.html"), "utf8")).toContain("Cloud Storage");
  });

  it("works from firestore.rules alone, and in a folder of a bigger project", () => {
    expect(findFirebase(tempDir({ "firestore.rules": RULES }))?.rules).toBe("firestore.rules");
    expect(findFirebase(tempDir({ "apps/web/firebase.json": '{"firestore":{"rules":"firestore.rules"}}', "apps/web/firestore.rules": RULES }))?.rules).toBe("apps/web/firestore.rules");
    expect(findFirebase(tempDir({ "package.json": "{}" }))).toBeUndefined();
  });

  it("says so when the rules aren't where firebase.json says", async () => {
    const dir = tempDir({ "firebase.json": '{"firestore":{"rules":"rules/fs.rules"}}' });
    expect(() => findFirebase(dir)).toThrow(NoRulesError);
    await expect(auto(dir)).rejects.toThrow(/there's no such file.*copy them into that file/);
  });

  it("has nothing for init to set up, and lets doctor check the rules", async () => {
    const dir = project(RULES);
    expect(() => runInit(dir, {})).toThrow(/Just run: npx sentinly$/);
    await auto(dir);
    const { checks } = await runDoctor({ cwd: dir, env: {} });
    expect(checks.map((c) => [c.name, c.ok])).toEqual([
      ["Config is valid", true],
      ["Rules can be read", true],
      ["Java and the Firebase CLI are installed", true],
      ["Firebase's emulator runs them", true],
    ]);
  });

  it("keeps to rules inside the project, and has no use for an address", () => {
    const config = (rules: string) => `version: 1\nframework: firebase\nfirebase:\n  rules: ${rules}\nroles: [user]\n`;
    expect(parseConfig(config("firestore.rules"), {}).firebase).toEqual({ rules: "firestore.rules" });
    const dir = tempDir({ "sentinly.yml": config("../other/firestore.rules") });
    expect(() => loadConfig("sentinly.yml", dir, {})).toThrow(ConfigError);
    const fine = tempDir({ "sentinly.yml": config("firestore.rules"), "firestore.rules": RULES });
    expect(() => loadConfig("sentinly.yml", fine, { SENTINLY_URL: "http://localhost:3000" })).toThrow(/--url/);
  });
});

describe("Firebase's emulator", () => {
  it("says what to install, all at once, and what it is for", async () => {
    const empty = tempDir();
    const message = await (async () => {
      try {
        await real.findTools(empty, { PATH: empty });
      } catch (err) {
        return (err as Error).message;
      }
      return "";
    })();
    expect(message).toContain("npm install -g firebase-tools");
    expect(message).toContain("Nothing was started or changed");
  });

  it("reads Java's version the way old and new ones say it", () => {
    const v = (stderr: string, status = 0) => real.javaVersion({ status, stderr });
    expect(v('openjdk version "21.0.2" 2024-01-16')).toBe(21);
    expect(v('java version "1.8.0_391"')).toBe(8);
    // macOS's own java only says there isn't one.
    expect(v("The operation couldn't be completed. Unable to locate a Java Runtime.", 1)).toBeUndefined();
  });

  // Something that answers like the CLI, and writes down how it was started.
  const cli = (more = "") => {
    const dir = tempDir({
      "bin/firebase": `#!${process.execPath}
const fs = require("node:fs");
const { firestore } = JSON.parse(fs.readFileSync("firebase.json", "utf8")).emulators;
const log = process.env.HOME + "/started.jsonl";
fs.appendFileSync(log, JSON.stringify({ args: process.argv.slice(2), env: process.env, host: firestore.host, cwd: process.cwd() }) + "\\n");
${more}
require("node:http").createServer((q, s) => s.end(JSON.stringify({ error: { status: "NOT_FOUND" } }))).listen(firestore.port, "127.0.0.1", () => console.log("All emulators ready!"));
process.on("SIGINT", () => process.exit(0));
`,
    });
    chmodSync(join(dir, "bin/firebase"), 0o755);
    const started = () => readFileSync(join(dir, "started.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { args: string[]; env: Record<string, string>; host: string; cwd: string });
    return { dir, tools: { firebase: join(dir, "bin/firebase"), version: "15.0.0" }, started };
  };

  it.skipIf(process.platform === "win32")("starts away from the real project, without its keys, and leaves nothing", async () => {
    const c = cli();
    const secrets = { GOOGLE_APPLICATION_CREDENTIALS: "/keys/real.json", FIREBASE_TOKEN: "real-token", GCLOUD_PROJECT: "real-project", MY_KEY: "real-key" };
    const emulator = await real.startEmulator("rules", c.tools, () => {}, { ...process.env, ...secrets, HOME: c.dir });
    await emulator.stop();
    const [s] = c.started();
    expect(s!.args.join(" ")).toMatch(/^emulators:start --only firestore --project demo-/);
    for (const k of Object.keys(secrets)) expect(s!.env[k]).toBeUndefined();
    expect(s!.env.XDG_CONFIG_HOME).toContain("sentinly-firebase-");
    expect(s!.host).toBe("127.0.0.1");
    expect(existsSync(s!.cwd)).toBe(false);
    await expect(fetch(emulator.origin)).rejects.toThrow();
  });

  it.skipIf(process.platform === "win32")("tries again when another program took the port", async () => {
    const c = cli(`if (fs.readFileSync(log, "utf8").trim().split("\\n").length === 1) { console.error("Error: Could not start Firestore Emulator, port taken."); process.exit(1); }`);
    const emulator = await real.startEmulator("rules", c.tools, () => {}, { ...process.env, HOME: c.dir });
    await emulator.stop();
    expect(c.started()).toHaveLength(2);
  });

  // The CLI looks at the port first. When it's taken right after that, only the emulator's own log says so.
  it.skipIf(process.platform === "win32")("tries again when the emulator itself found its port taken", async () => {
    const c = cli(`if (fs.readFileSync(log, "utf8").trim().split("\\n").length === 1) { fs.writeFileSync("firestore-debug.log", "SEVERE: Exiting due to unexpected exception.\\njava.net.BindException: Address already in use\\n"); console.error("⚠  firestore: Fatal error occurred: \\n   Firestore Emulator has exited with code: 1, \\n   stopping all running emulators"); process.exit(1); }`);
    const emulator = await real.startEmulator("rules", c.tools, () => {}, { ...process.env, HOME: c.dir });
    await emulator.stop();
    expect(c.started()).toHaveLength(2);
  });

  it.skipIf(process.platform === "win32")("passes on what the emulator wrote in its own log", async () => {
    const c = cli(`fs.writeFileSync("firestore-debug.log", "INFO: hello\\nSEVERE: Exiting due to unexpected exception.\\njava.lang.OutOfMemoryError: Java heap space\\n"); console.error("Fatal error occurred: \\n   Firestore Emulator has exited with code: 1"); process.exit(1);`);
    await expect(real.startEmulator("rules", c.tools, () => {}, { ...process.env, HOME: c.dir })).rejects.toThrow("Firebase's emulator didn't start. It said: java.lang.OutOfMemoryError: Java heap space");
    expect(c.started()).toHaveLength(1);
  });

  it.skipIf(process.platform === "win32")("passes on why it didn't start", async () => {
    const c = cli(`console.error("Error: something odd failed"); process.exit(1);`);
    await expect(real.startEmulator("rules", c.tools, () => {}, { ...process.env, HOME: c.dir })).rejects.toThrow("Firebase's emulator didn't start. It said: something odd failed");
  });

  it.skipIf(process.platform === "win32")("passes on the line after, when that has the reason", async () => {
    const c = cli(`console.error("⚠  firestore: Fatal error occurred: \\n   Firestore Emulator has exited with code: 1, \\n   stopping all running emulators"); process.exit(1);`);
    await expect(real.startEmulator("rules", c.tools, () => {}, { ...process.env, HOME: c.dir })).rejects.toThrow("It said: firestore: Fatal error occurred: Firestore Emulator has exited with code: 1");
  });
});
