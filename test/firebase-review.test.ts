// Found by breaking things on the real emulator. Each is a set of rules Sentinly once got wrong.
import { chmodSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { formatAuto, runAuto } from "../src/commands/auto.js";
import { loadConfig } from "../src/config/load.js";
import { groupFindings } from "../src/report/findings.js";
import { ruleSentence } from "../src/report/hints.js";
import { redact } from "../src/secrets.js";
import type * as Emulators from "../src/firebase/emulator.js";
import { findFirebase } from "../src/firebase/project.js";
import { RulesRun } from "../src/firebase/run.js";
import { FakeEmulator, inRules, modelFrom, tryRules } from "./fake-emulator.js";
import { tempDir } from "./helpers.js";

vi.mock("../src/firebase/emulator.js", async (load) => ({
  ...(await load<typeof import("../src/firebase/emulator.js")>()),
  findTools: () => ({ firebase: "firebase", version: "15.0.0" }),
  startEmulator: async (rules: string) => Object.assign(new FakeEmulator(rules), { stop: async () => {} }),
}));

async function run(body: string, code: Record<string, string> = {}, ask?: (q: string) => Promise<string>) {
  const dir = tempDir({ "firestore.rules": inRules(body), ...code });
  const o = await runAuto({ cwd: dir, env: {}, ...(ask ? { ask } : { yes: true }) });
  const entries = o.map!.written.lock.entries;
  return { dir, o, entries, found: groupFindings(entries.filter((e) => e.colour === "red")).map((l) => ruleSentence(l)).sort(), yellow: entries.filter((e) => e.colour === "yellow"), config: loadConfig("sentinly.yml", dir, {}).config };
}
const DOC = "/databases/$(database)/documents";
const MINE = "allow read, write: if request.auth.uid == uid;";

describe("a record with an owner", () => {
  const owned = (name: string, read: string, before = "") => `match /${name}/{id} {\n${before}\nallow read: if ${read};\nallow create: if request.resource.data.ownerId == request.auth.uid;\n}`;

  it.each(["projects", "jobs", "items", "threads", "services", "scores", "pages", "events", "posts", "reviews"])("isn't for everyone signed in just because it's called %s", async (name) => {
    const asked: string[] = [];
    const { found, config } = await run(owned(name, "request.auth != null"), {}, async (q) => (asked.push(q), ""));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^A user can read other people's /);
    expect(config.assumptions?.shared?.[`GET /${name}`]).toMatchObject({ shared: false, confidence: "low" });
    expect(asked).toHaveLength(1);
  });

  it.each(["projects", "items", "posts"])("isn't public just because it's called %s", async (name) => {
    const { found, config } = await run(owned(name, "true"));
    expect(found.join()).toContain("Anyone, even signed out, can read");
    expect(config.assumptions?.public[`GET /${name}`]).toMatchObject({ public: false, confidence: "low" });
  });

  it("isn't shared because a comment says people read their own", async () => {
    for (const comment of ["Any signed-in user can read their own notes.", "Every signed-in user can read the notes they wrote.", "Signed-in users can see notes that belong to them", "Anyone signed in can view his own notes"]) {
      const { found } = await run(owned("notes", "request.auth != null", `// ${comment}`));
      expect([comment, found]).toEqual([comment, ["A user can read other people's notes."]]);
    }
    expect((await run(owned("notes", "true", "// Anyone can read their own notes."))).found).toHaveLength(1);
  });

  it("is shared when a comment says so", async () => {
    expect((await run(owned("posts", "request.auth != null", "// Any signed-in user can read every post."))).found).toEqual([]);
    expect((await run(owned("posts", "true", "// Posts are public."))).found).toEqual([]);
  });
});

describe("making oneself an admin", () => {
  const sentence = /^A user can make themselves an admin/;

  it("is found under users/{uid}/{document=**}, with nothing in the code about users", async () => {
    const { found } = await run(`function adm() { return get(${DOC}/users/$(request.auth.uid)).data.role == 'admin'; }
      match /users/{uid}/{document=**} { ${MINE} }
      match /orders/{o} { allow read: if adm(); }`);
    expect(found.some((s) => sentence.test(s)), found.join()).toBe(true);
  });

  it("is found when the role is in a document under the user's own", async () => {
    const adm = `function adm() { return get(${DOC}/users/$(request.auth.uid)/private/access).data.role == 'admin'; }`;
    const open = await run(`${adm} match /users/{uid}/private/{d} { ${MINE} } match /orders/{o} { allow read: if adm(); }`);
    expect(open.found.some((s) => sentence.test(s)), open.found.join()).toBe(true);
    const shut = await run(`${adm} match /users/{uid}/private/{d} { allow read: if request.auth.uid == uid; } match /orders/{o} { allow read: if adm(); }`);
    expect(shut.found).toEqual([]);
  });

  it("is found when only a record without a role yet lets it in", async () => {
    const rules = (keys: string) => `function adm() { return get(${DOC}/users/$(request.auth.uid)).data.role == 'admin'; }
      match /users/{uid} { allow read: if request.auth.uid == uid; allow create: if request.auth.uid == uid && !('role' in request.resource.data);
        allow update: if request.auth.uid == uid && !request.resource.data.diff(resource.data).${keys}.hasAny(['role']); }
      match /orders/{o} { allow read: if adm(); }`;
    const open = await run(rules("changedKeys()"));
    expect(open.found.some((s) => sentence.test(s)), open.found.join()).toBe(true);
    expect((await run(rules("affectedKeys()"))).found).toEqual([]);
  });
});

describe("ways of keeping a list of admins", () => {
  it.each([
    ["ids in one document", `request.auth.uid in get(${DOC}/config/access).data.admins`],
    ["ids in one document, with hasAny", `get(${DOC}/roles/admins).data.uids.hasAny([request.auth.uid])`],
    ["a map in one document", `get(${DOC}/config/access).data.admins[request.auth.uid] == true`],
    ["a document for each email", `exists(${DOC}/admins/$(request.auth.token.email))`],
    ["a flag in a document under the user's own", `get(${DOC}/users/$(request.auth.uid)/private/access).data.admin == true`],
  ])("%s", async (_, test) => {
    const { found, entries, config, o } = await run(`match /orders/{o} { allow read, write: if ${test}; }`);
    expect(found).toEqual([]);
    // Somebody does get in, or the refusals would mean nothing.
    expect(config.roles).toHaveLength(2);
    expect(config.can_access_others).toEqual([config.roles[1]]);
    expect(entries.filter((e) => e.role === config.roles[1] && e.result === "allowed" && e.op === "get")).not.toEqual([]);
    expect(entries.filter((e) => e.role === "user" && e.result === "allowed")).toEqual([]);
    expect(formatAuto(o)).not.toContain("Nobody got through");
  });

  it("anybody can write in is a hole", async () => {
    const list = await run(`match /config/{d} { allow read, write: if request.auth != null; } match /orders/{o} { allow read: if request.auth.uid in get(${DOC}/config/access).data.admins; }`);
    expect(list.found.some((s) => /make themselves an? (admin|access)|anything|change/.test(s)), list.found.join()).toBe(true);
  });
});

describe("a change anyone can make", () => {
  it("is red, also when the record can be taken over as well", async () => {
    const make = "allow create: if request.resource.data.sellerId == request.auth.uid;";
    for (const more of ["", " && request.resource.data.sellerId == resource.data.sellerId"]) {
      const { entries } = await run(`match /listings/{id} { ${make} allow update: if resource.data.status == 'active' && request.auth != null${more}; }`);
      const red = entries.filter((e) => e.colour === "red" && e.op === "update" && e.target !== "own");
      expect(red.map((e) => e.role)).toContain("user");
    }
    // Taking an open one is all they may do here, so it stays a question.
    const { found, yellow } = await run(`match /rides/{id} { ${make.replace("sellerId", "driverId")} allow update: if resource.data.status == 'open' && request.resource.data.driverId == request.auth.uid; }`);
    expect(found).toEqual([]);
    expect(yellow).not.toEqual([]);
  });
});

describe("secrets", () => {
  const files = (dir: string): string => readdirSync(dir).map((n) => join(dir, n)).map((p) => (statSync(p).isDirectory() ? files(p) : readFileSync(p, "utf8"))).join("\n");

  it("in the code or the rules are in nothing Sentinly writes or says", async () => {
    const key = ["sk", "live", "4eC39HqLyjWDarjtT1zdp7dc"].join("_");
    const { dir, o } = await run(
      `match /logins/{l} { allow read, create: if request.auth != null; }
       match /hooks/{h} { allow create, read: if request.resource.data.apiKey == '${key}' || resource.data.apiKey == '${key}'; }
       match /doors/{h} { allow read: if resource.data.get('pin', '') == 'pin-Rule-77' || resource.data["passcode"] in ['pass-Rule-88']; }`,
      { "app.js": `addDoc(collection(db, "logins"), { password: "hunter2-Code-55", token: "tok-Code-66", apiKey: "${key}", nested: { clientSecret: "sec-Code-99" }, title: "plain-Code-11" });` },
    );
    const all = `${files(join(dir, "sentinly"))}\n${readFileSync(join(dir, "sentinly.yml"), "utf8")}\n${formatAuto(o)}`;
    for (const s of ["hunter2-Code-55", "tok-Code-66", key, "sec-Code-99", "pin-Rule-77", "pass-Rule-88"]) expect(all.includes(s), s).toBe(false);
    expect(all).toContain("plain-Code-11");
  });
});

describe("one document by its own id", () => {
  it("is tried like any other", async () => {
    const { found, entries } = await run("match /settings/global { allow read, write: if request.auth != null; }");
    expect(found.join()).toMatch(/A user can .*the settings\/global document/);
    expect(new Set(entries.map((e) => e.action))).toEqual(new Set(["POST /settings/global", "GET /settings/global", "PATCH /settings/global", "DELETE /settings/global"]));
    const { found: safe } = await run(`match /settings/global { allow read: if request.auth.token.admin == true; }`);
    expect(safe).toEqual([]);
  });

  it("under each user is still theirs", async () => {
    const { found } = await run("match /users/{uid}/private/card { allow read, write: if request.auth != null; }");
    expect(found.join()).toContain("other people's private/card documents");
    expect((await run(`match /users/{uid}/private/card { ${MINE} }`)).found).toEqual([]);
  });
});

describe("a list of admins", () => {
  it("never gets an ordinary user in it, for a kind past the first few either", async () => {
    const kinds = ["a", "b", "c", "d", "e", "f", "g"].map((k) => `match /${k}s/{x} { allow read: if request.auth.uid in get(${DOC}/config/access).data.crew_${k}; }`);
    const { tries, model, emulator } = await tryRules(inRules(kinds.join("\n")), {}, []);
    expect(model.moreKinds.length).toBeGreaterThan(0);
    expect(tries.filter((t) => t.role === "user" && t.result === "allowed")).toEqual([]);
    expect(JSON.stringify(emulator.docs["config/access"])).not.toContain("sentinly-user");
  });

  it("holds everybody of its kind, by id or by email, as keys too", async () => {
    for (const test of [`request.auth.token.email in get(${DOC}/config/access).data.admins`, `request.auth.uid in get(${DOC}/config/access).data.admins.keys()`, `get(${DOC}/config/access).data.admins[request.auth.uid] != null`, `get(${DOC}/admins/$(request.auth.token.email)).data.active == true`, `get(${DOC}/users/$(request.auth.token.email)).data.role == 'admin'`]) {
      const { tries, model } = await tryRules(inRules(`match /orders/{o} { allow read: if ${test}; }`));
      const role = model.kinds[1]?.name;
      expect([test, new Set(tries.filter((t) => t.result === "allowed").map((t) => t.caller))]).toEqual([test, new Set([`${role} 1`, `${role} 2`])]);
    }
  });

  it("that anybody can add themselves to says so in the report's words", async () => {
    const { found, entries } = await run(`match /config/{d} { allow write: if request.auth != null; } match /orders/{o} { allow read: if request.auth.uid in get(${DOC}/config/access).data.admins; }`);
    expect(found).toContain("A user can make themselves an admin: they may write admins in the config document that says who an admin is.");
    const fix = entries.find((e) => e.pass === "new_role:admin" && e.result === "allowed")!.rule!.fix;
    expect(fix).toContain("Whoever may write in /config/access decides who's an admin.");
    expect(fix).toMatch(/Instead of this line, write: allow write: if false;$/);
  });

  it("gives people the name their list has, never a secret's", () => {
    const named = (test: string) => modelFrom(inRules(`match /o/{o} { allow read: if ${test}; }`)).kinds.map((k) => k.name);
    expect(named(`request.auth.uid in get(${DOC}/config/access).data.moderators`)).toEqual(["user", "moderator"]);
    expect(named(`exists(${DOC}/users/$(request.auth.uid)/roles/editor)`)).toEqual(["user", "editor"]);
    expect(named(`exists(${DOC}/users/$(request.auth.uid)/roles/admin)`)).toEqual(["user", "admin"]);
    expect(named("request.auth.token.secret == 'tango77'")).not.toContain("tango77");
  });
});

describe("what a guess goes by", () => {
  const decided = async (body: string, action: string, code: Record<string, string> = {}) => {
    const { config } = await run(body, code);
    const p = config.assumptions?.public[action] ?? config.assumptions?.shared?.[action];
    return p && [("public" in p ? p.public : p.shared), p.confidence, p.reason];
  };

  it("adding one in somebody's name is never public", async () => {
    // By its name alone it would be something visitors send, and the comment says anyone may.
    const got = await decided("// Anyone can send one.\nmatch /messages/{m} { allow create: if true; allow read: if resource.data.userId == request.auth.uid; }", "POST /messages");
    expect(got).toEqual([false, expect.any(String), expect.stringMatching(/somebody's name/)]);
  });

  it("a comment that says only some people isn't for everyone", async () => {
    for (const comment of ["Any signed-in user can see these, only admins for now.", "Only staff and any signed-in user who is an owner"]) {
      const got = await decided(`// ${comment}\nmatch /plans/{p} { allow read: if request.auth != null; allow write: if request.auth.uid != null; }`, "GET /plans");
      expect([comment, got?.[0], got?.[1]]).toEqual([comment, false, "low"]);
    }
    expect((await decided("// Every signed-in user can see these.\nmatch /plans/{p} { allow read: if request.auth != null; allow write: if request.auth.uid != null; }", "GET /plans"))?.slice(0, 2)).toEqual([true, "high"]);
  });

  it("a name for things put up to be seen counts when they're nobody's", async () => {
    const body = (name: string) => `match /${name}/{p} { allow read: if true; allow write: if request.auth != null; }`;
    for (const name of ["posts", "articles", "comments", "products", "categories", "events", "faqs", "testimonials", "leaderboards"]) expect([name, (await decided(body(name), `GET /${name}`))?.slice(0, 2)]).toEqual([name, [true, "high"]]);
    for (const name of ["ledgers", "drafts", "visits"]) expect([name, (await decided(body(name), `GET /${name}`))?.slice(0, 2)]).toEqual([name, [false, "low"]]);
  });

  it("what only staff can write is there to be read, and what anybody can write may not be", async () => {
    const body = (write: string) => `match /ledgers/{p} { allow read: if true; allow write: if ${write}; }`;
    expect((await decided(body("request.auth.token.admin == true"), "GET /ledgers"))?.slice(0, 2)).toEqual([true, "high"]);
    expect((await decided(body("request.auth != null"), "GET /ledgers"))?.slice(0, 2)).toEqual([false, "low"]);
  });
});

describe("what a guess goes by, one sign at a time", () => {
  const decided = async (body: string, action: string) => {
    const { config } = await run(body);
    const p = config.assumptions?.public[action] ?? config.assumptions?.shared?.[action];
    return p && [("public" in p ? p.public : p.shared), p.confidence, p.reason];
  };
  const PLANS = "match /plans/{p} { allow read: if request.auth != null; allow write: if request.auth.uid != null; }";

  it("a comment that says it's still to do settles nothing", async () => {
    for (const word of ["TODO", "FIXME"]) expect((await decided(`// ${word}: any signed-in user can see these.\n${PLANS}`, "GET /plans"))?.slice(0, 2)).toEqual([false, "high"]);
  });

  it("things put up to be seen, that are nobody's, are for everyone signed in too", async () => {
    expect((await decided("match /posts/{p} { allow read: if request.auth != null; allow write: if request.auth.uid != null; }", "GET /posts"))?.slice(0, 2)).toEqual([true, "high"]);
  });

  it("says that the rule says true, and still asks", async () => {
    const got = await decided("match /ledgers/{p} { allow read: if true; allow create: if request.resource.data.ownerId == request.auth.uid; }", "GET /ledgers");
    expect(got).toEqual([false, "low", expect.stringContaining("the rule says true")]);
  });

  it("somebody's own profile isn't for everyone, however the name sounds", async () => {
    expect((await decided("match /profiles/{uid} { allow read: if true; allow write: if request.auth.uid == uid; }", "GET /profiles"))).toEqual([false, "high", expect.stringContaining("each record belongs to somebody")]);
  });

  it("only members means everyone signed in, unless it's about admins or their own", async () => {
    const of = (comment: string) => decided(`// ${comment}\nmatch /posts/{p} { allow read: if request.auth != null; allow write: if request.auth.uid != null; }`, "GET /posts");
    expect((await of("Only members can read."))?.slice(0, 2)).toEqual([true, "high"]);
    expect((await of("Only admins can read."))?.[0]).toBe(false);
  });
});

describe("what Sentinly's own records are left as", () => {
  const allowed = (tries: Array<{ result: string; role: string; pass: string; action: string }>, role = "user") => tries.filter((t) => t.result === "allowed" && t.role === role);

  it("a list of admins it can't name a kind for still never gets a user", async () => {
    // Being on the list with any role at all: != "none" doesn't say what they are.
    const { tries, emulator } = await tryRules(inRules(`match /orders/{o} { allow read, write: if get(${DOC}/config/access).data.people[request.auth.uid] != 'none'; }`));
    expect(allowed(tries)).toEqual([]);
    expect(JSON.stringify(emulator.docs["config/access"] ?? {})).not.toContain("sentinly-user");
  });

  it("everybody's own record is back as it was after trying without a role", async () => {
    const { emulator, tries } = await tryRules(inRules(`match /users/{uid} { ${MINE} } match /orders/{o} { allow read: if get(${DOC}/users/$(request.auth.uid)).data.role == 'admin'; }`), { "a.js": 'setDoc(doc(db, "users", user.uid), { role: "customer", city: "Lagos" })' }, ["admin"]);
    expect(emulator.docs["users/sentinly-customer-1"]).toMatchObject({ role: "customer", city: "Lagos" });
    expect(emulator.docs["users/sentinly-admin-1"]).toMatchObject({ role: "admin" });
    // One line for each account and way of doing it.
    const rising = tries.filter((t) => t.pass === "new_role:admin").map((t) => `${t.caller} ${t.action}`);
    expect(new Set(rising).size).toBe(rising.length);
  });

  it("without a role, a refused try and the one that got through make one line", async () => {
    const { tries, emulator } = await tryRules(inRules(`match /users/{uid} { allow update: if request.auth.uid == uid && !request.resource.data.diff(resource.data).changedKeys().hasAny(['role']); }
      match /orders/{o} { allow read: if get(${DOC}/users/$(request.auth.uid)).data.role == 'admin'; }`), { "a.js": 'setDoc(doc(db, "users", user.uid), { role: "customer", city: "Lagos" })' });
    expect(tries.filter((t) => t.pass === "new_role:admin" && t.action.startsWith("PATCH")).map((t) => [t.caller, t.result])).toEqual([["customer 1", "allowed"], ["customer 2", "allowed"]]);
    expect(emulator.docs["users/sentinly-customer-1"]).toMatchObject({ role: "customer" });
    const shut = await tryRules(inRules(`match /users/{uid} { allow update: if request.auth.uid == uid && !request.resource.data.diff(resource.data).affectedKeys().hasAny(['role']); }
      match /orders/{o} { allow read: if get(${DOC}/users/$(request.auth.uid)).data.role == 'admin'; }`), { "a.js": 'setDoc(doc(db, "users", user.uid), { role: "customer", city: "Lagos" })' });
    expect(shut.tries.filter((t) => t.pass === "new_role:admin" && t.action.startsWith("PATCH")).map((t) => [t.caller, t.result])).toEqual([["customer 1", "denied"], ["customer 2", "denied"]]);
  });

  it("a record that can be changed and taken over makes one line, the worse", async () => {
    const { tries } = await tryRules(inRules("match /listings/{id} { allow create: if request.resource.data.sellerId == request.auth.uid; allow update: if resource.data.status == 'active' && request.auth != null; }"), {}, []);
    const got = allowed(tries).filter((t) => t.action.startsWith("PATCH") && t.pass !== "main" && t.pass !== "new_owner");
    expect(got.map((t) => t.pass)).toEqual(["when:status=active", "when:status=active"]);
  });

  it("one document for everybody is tried once by each account", async () => {
    const { tries } = await tryRules(inRules("match /settings/global { allow read: if resource.data.ownerId == request.auth.uid; allow write: if request.auth.token.admin == true; }"));
    const gets = tries.filter((t) => t.action === "GET /settings/global");
    expect(gets.map((t) => t.caller).sort()).toEqual(["admin 1", "admin 2", "signed out", "user 1", "user 2"]);
    // Whoever's name is in it, there's only one.
    expect(gets.every((t) => t.unowned)).toBe(true);
  });
});

describe("collections that only a wildcard covers", () => {
  const paths = (body: string, version = "2") => modelFrom(`rules_version = '${version}';\nservice cloud.firestore { match /databases/{database}/documents { ${body} } }`).collections.map((c) => c.shown);
  it("are there from the start of it in version 2, and one further in version 1", () => {
    expect(paths(`match /notes/{n}/{rest=**} { allow read: if true; }`)).toEqual(["/notes/{noteId}", "/notes/{noteId}/{collection}/{id}"]);
    expect(paths(`match /notes/{n}/{rest=**} { allow read: if true; }`, "1")).toEqual(["/notes/{noteId}/{collection}/{id}"]);
    // One part of it is enough for a document in the collection itself, in either.
    expect(paths(`match /notes/{rest=**} { allow read: if true; }`, "1")).toContain("/notes/{noteId}");
  });

  it("are tried when they say who somebody is and a wildcard lets people write there", async () => {
    const { found } = await run(`match /{any}/{id} { allow write: if request.auth.uid == id; } match /orders/{o} { allow read: if get(${DOC}/staffers/$(request.auth.uid)).data.role == 'admin'; }`);
    expect(found.join()).toContain("A user can make themselves an admin: they may write role in their own staffer record.");
  });

  it("are named by the email when that's how they're looked up", async () => {
    const { model, tries } = await tryRules(inRules(`match /users/{who} { allow read: if request.auth != null; } match /orders/{o} { allow read: if get(${DOC}/users/$(request.auth.token.email)).data.role == 'admin'; }`));
    expect(model.collections.find((c) => c.key === "users")!.byUser).toEqual([{ in: "email" }]);
    expect(tries.find((t) => t.action === "GET /users/{who}" && t.target === "own")!.request.path).toMatch(/^\/users\/sentinly-user-1@/);
  });

  it("don't make an ordinary user a member of a document for everybody", () => {
    const { kinds } = modelFrom(inRules(`match /orders/{o} { allow read: if get(${DOC}/config/access).data.people[request.auth.uid] == 'admin'; }`));
    expect(kinds.map((k) => [k.name, k.facts.length])).toEqual([["user", 0], ["admin", 1]]);
  });
});

it("remembers the secrets in the rules, so no message can show them", async () => {
  await run("match /a/{b} { allow read: if resource.data.password == 'swordfish-Rule-1'; }");
  expect(redact("the emulator said swordfish-Rule-1")).toBe("the emulator said [hidden]");
});

it("hides a key in the code by its look, whatever the field is called", async () => {
  const key = ["sk", "live", "9aB39HqLyjWDarjtT1zd"].join("_");
  const { dir } = await run("match /notes/{n} { allow read, create: if request.auth != null; }", { "a.js": `addDoc(collection(db, "notes"), { text: "${key}" })` });
  expect(readFileSync(join(dir, "sentinly/sentinly.lock"), "utf8") + readFileSync(join(dir, "sentinly/report.html"), "utf8")).not.toContain(key);
});

it("says where a hidden value goes in the suggested fix", async () => {
  const { entries } = await run("match /notes/{n} { allow create: if request.resource.data.ownerId == request.auth.uid; allow update: if request.resource.data.password == 'swordfish-Rule-2'; }");
  const fixes = entries.filter((e) => e.colour === "red" && e.rule).map((e) => e.rule!.fix);
  expect(fixes.join()).toContain("== '[hidden]' &&");
  expect(fixes.every((f) => f.endsWith("Your own value goes where this says [hidden]."))).toBe(true);
});

it("writes a fix with the email where people's documents are named by it", async () => {
  const { entries } = await run(`match /files/{f} { allow read: if request.auth != null; allow create: if request.resource.data.org == get(${DOC}/users/$(request.auth.token.email)).data.org; }`);
  expect(entries.filter((e) => e.colour === "red" && e.rule).map((e) => e.rule!.fix).join()).toContain("get(/databases/$(database)/documents/users/$(request.auth.token.email)).data.org == resource.data.org");
});

describe("the fix for each kind of hole", () => {
  const fixes = async (body: string, code: Record<string, string> = {}) => (await run(body, code)).entries.filter((e) => e.colour === "red" && e.rule).map((e) => [e.pass.split(":")[0], e.rule!.fix] as const);
  const IN_TEAM = `exists(${DOC}/teams/$(t)/members/$(request.auth.uid))`;

  it("names what goes wrong, and the line to write instead", async () => {
    const of = async (pass: string, body: string) => (await fixes(body)).find(([p]) => p === pass)?.[1];
    expect(await of("moves", `match /users/{uid} { ${MINE} } match /files/{f} { allow read, create: if get(${DOC}/users/$(request.auth.uid)).data.org == resource.data.org; }`)).toBe(
      "Whoever writes this document decides their own org, and other rules go by it. Set it from your own server. Instead of this line, write: allow read, delete: if request.auth.uid == uid; allow create: if request.auth.uid == uid && !('org' in request.resource.data); allow update: if request.auth.uid == uid && !request.resource.data.diff(resource.data).affectedKeys().hasAny(['org']);",
    );
    expect(await of("takes", "match /orders/{o} { allow create, update: if request.resource.data.userId == request.auth.uid; }")).toBe(
      "The rule looks at who the order will belong to, and not at who it belongs to now. Instead of this line, write: allow create: if request.resource.data.userId == request.auth.uid; allow update: if request.resource.data.userId == request.auth.uid && resource.data.userId == request.auth.uid;",
    );
    expect(await of("joins", `match /teams/{t} { allow read: if ${IN_TEAM}; match /members/{uid} { allow write: if request.auth.uid == uid; } }`)).toBe(
      "Being in /teams/{t}/members is what lets somebody into a team, so nobody may put themselves there. Let whoever runs the team add people, or do it from your own server. Instead of this line, write: allow create: if false; allow update, delete: if request.auth.uid == uid;",
    );
    expect(await of("new_owner", "match /orders/{o} { allow update: if resource.data.userId == request.auth.uid; }")).toBe(
      "An order should stay with whoever it belongs to. Instead of this line, write: allow update: if resource.data.userId == request.auth.uid && request.resource.data.userId == resource.data.userId;",
    );
  });

  it("asks for the owner the way the records keep it", async () => {
    const main = async (body: string) => (await fixes(body)).find(([p]) => p === "main")?.[1];
    // A list of people, a list of members under it, and the record it's under.
    expect(await main("match /boards/{b} { allow create: if request.auth.uid in request.resource.data.people; allow read: if request.auth != null; }")).toContain("allow read: if request.auth.uid in resource.data.people;");
    expect(await main(`match /teams/{t} { allow update: if ${IN_TEAM}; allow read: if request.auth != null; }`)).toContain("allow read: if exists(/databases/$(database)/documents/teams/$(t)/members/$(request.auth.uid));");
    expect(await main("match /orders/{o} { allow create: if request.resource.data.userId == request.auth.uid; match /items/{i} { allow read: if request.auth != null; } }")).toContain("allow read: if get(/databases/$(database)/documents/orders/$(o)).data.userId == request.auth.uid;");
    // Part of it is right. Only the other part has to go.
    expect(await main("match /orders/{o} { allow create: if request.resource.data.userId == request.auth.uid; allow read: if resource.data.userId == request.auth.uid || resource.data.userId != 'x' && request.auth != null; }")).toBe(
      "Some part of this rule lets in people the order doesn't belong to. In place of that part, write what only its owner passes: resource.data.userId == request.auth.uid",
    );
  });
});

describe("the emulator has the last word", () => {
  const body = inRules(`match /users/{uid} { ${MINE} } match /orders/{o} { allow read: if get(${DOC}/users/$(request.auth.uid)).data.role == 'admin'; }
    match /listings/{id} { allow create: if request.resource.data.sellerId == request.auth.uid; allow read, update, delete: if resource.data.level == 3; }
    match /rides/{id} { allow create, update: if request.resource.data.driverId == request.auth.uid; }`);
  it("nothing counts as let through that it refused, whatever Sentinly expected", async () => {
    const no = { status: 403, text: "", json: {} };
    const go = async (refuse: boolean) => {
      const emulator = new FakeEmulator(body);
      for (const name of ["get", "list", "write"] as const) {
        const real = emulator[name].bind(emulator) as (...a: unknown[]) => Promise<typeof no>;
        Object.assign(emulator, { [name]: async (...a: unknown[]) => (a.at(-1) === "admin" || !refuse ? real(...a) : no) });
      }
      const model = modelFrom(body);
      return new RulesRun({ rulesText: body, file: "firestore.rules", model, roles: model.kinds.map((k) => k.name), staff: ["admin"], emulator: emulator as never, scope: {}, log: () => {} }).run();
    };
    const passes = (t: Awaited<ReturnType<typeof go>>) => new Set(t.tries.filter((x) => x.result === "allowed").map((x) => x.pass));
    expect(passes(await go(false))).toEqual(new Set(["main", "when:level=3", "takes", "new_role:admin", "new_owner", "extras"].filter((p) => p !== "new_owner")));
    expect(passes(await go(true))).toEqual(new Set());
  });

  it("stops when it won't take Sentinly's own records", async () => {
    const emulator = Object.assign(new FakeEmulator(body), { write: async () => ({ status: 500, text: "disk full", json: {} }) });
    const model = modelFrom(body);
    const going = new RulesRun({ rulesText: body, file: "firestore.rules", model, roles: ["user"], staff: [], emulator: emulator as never, scope: {}, log: () => {} }).run();
    await expect(going).rejects.toThrow("The emulator refused Sentinly's own records: disk full");
  });

  it("a run about one action tries that one and no other", async () => {
    const model = modelFrom(body);
    const only = async (action: string) => new Set((await new RulesRun({ rulesText: body, file: "firestore.rules", model, roles: model.kinds.map((k) => k.name), staff: ["admin"], emulator: new FakeEmulator(body) as never, scope: { actions: [action] }, log: () => {} }).run()).tries.map((t) => t.action));
    for (const action of ["GET /orders/{o}", "PATCH /users/{uid}", "POST /users"]) expect(await only(action)).toEqual(new Set([action]));
  });
});

it("changing a record is never public, whatever says so", async () => {
  const { config } = await run("// Public: anyone may do anything here, on purpose.\nmatch /posts/{p} { allow read, write: if true; }");
  expect(config.public).not.toContain("PATCH /posts/{p}");
  expect(config.assumptions?.public["PATCH /posts/{p}"]).toMatchObject({ public: false, reason: expect.stringContaining("it changes a record that's already there") });
});

it("a record's own fields never make an ordinary user staff by accident", async () => {
  // The code writes role: "admin" for whoever it makes an admin. That's no reason for every user to be one.
  const { tries } = await tryRules(inRules(`match /users/{uid} { allow read: if request.auth.uid == uid; } match /orders/{o} { allow read: if get(${DOC}/users/$(request.auth.uid)).data.staff == true; }`), { "a.js": 'setDoc(doc(db, "users", user.uid), { staff: true, city: "Lagos" })' }, ["staff"]);
  expect(tries.filter((t) => t.role === "user" && t.result === "allowed" && t.action.includes("orders"))).toEqual([]);
  expect(tries.filter((t) => t.role === "staff" && t.result === "allowed" && t.action.includes("orders"))).not.toEqual([]);
});

describe("what's read from the rules", () => {
  const model = (body: string, code: Record<string, string> = {}) => modelFrom(inRules(body), code);
  const readBy = (test: string) => model(`match /orders/{o} { allow read: if ${test}; allow delete: if ${test}; }`).kinds;
  const ownersOf = (test: string, code: Record<string, string> = {}, more = "") => model(`match /files/{f} { allow read, create: if ${test}; ${more} }`, code).collections.find((c) => c.key === "files")!;

  it("accounts named one by one, each of them once", () => {
    expect(readBy("request.auth.uid == 'boss-1' || request.auth.uid == 'boss-2'")[1]).toMatchObject({ uids: ["boss-1", "boss-2"], emails: [], facts: [], open: false });
    expect(readBy("request.auth.token.email in ['a@example.com', 'b@example.com']")[1]).toMatchObject({ uids: [], emails: ["a@example.com", "b@example.com"], facts: [], open: false });
  });

  it("what everybody has makes no kind of user", () => {
    for (const test of ["request.auth.token.email_verified == true", "request.auth.token.email_verified", `exists(${DOC}/users/$(request.auth.uid))`, `exists(${DOC}/profiles/$(request.auth.uid))`, `get(${DOC}/users/$(request.auth.uid)).data.active == true`]) expect([test, readBy(test).length]).toEqual([test, 1]);
    expect(readBy("request.auth.token.beta == true").map((k) => k.name)).toEqual(["user", "beta"]);
  });

  it("roles people may pick for themselves when they sign up, and no other words", () => {
    const { selfServed } = model(`match /users/{uid} { allow create: if request.auth.uid == uid && request.resource.data.role in ['customer', 'vendor'] && request.resource.data.plan == 'free'; allow update: if request.resource.data.role != 'guest'; allow read: if request.auth.uid == uid && request.resource.data.role == 'reader'; }
      match /jobs/{j} { allow create: if request.resource.data.role == 'driver'; }
      match /orders/{o} { allow read: if get(${DOC}/users/$(request.auth.uid)).data.role == 'admin'; }`);
    expect(selfServed).toEqual(["customer", "vendor"]);
  });

  it("which collections there are", () => {
    const keys = (body: string) => model(body).collections.map((c) => c.key);
    expect(keys("match /{col}/{id} { allow read: if col in ['posts', 'pages']; }")).toEqual(["pages", "posts"]);
    expect(keys("match /{col}/{id} { allow read: if !(col in ['posts', 'pages']); }")).toEqual(["sentinly_other"]);
    expect(keys("match /{col}/{id} { allow read: if col != 'posts'; }")).toEqual(["sentinly_other"]);
    // Closing everything is how rules often end. It opens nothing.
    expect(keys("match /notes/{n} { allow read: if true; } match /{document=**} { allow read, write: if false; }")).toEqual(["notes"]);
    expect(keys("match /notes/{n=**} { allow read: if true; }")).toEqual(["notes", "notes/{}/sentinly_other"]);
  });

  it("whose a record is", () => {
    const me = { in: "uid" };
    expect(ownersOf("resource.data.people.hasAny([request.auth.uid])").owners).toEqual([{ path: ["people"], how: "list", of: me }]);
    expect(ownersOf("resource.data.people.hasAny([request.auth.token.email])").owners).toEqual([{ path: ["people"], how: "list", of: { in: "email" } }]);
    expect(ownersOf("resource.data.roles[request.auth.uid] in ['editor', 'viewer']").owners).toEqual([{ path: ["roles"], how: "map", of: me, value: "editor" }]);
    expect(ownersOf("resource.data.roles[request.auth.uid] == 'editor'").owners).toEqual([{ path: ["roles"], how: "map", of: me, value: "editor" }]);
    expect(ownersOf("resource.data.orgId in request.auth.token.orgs").owners).toEqual([{ path: ["orgId"], how: "is", of: { in: "token", path: ["orgs"], list: true } }]);
    // Being kept out isn't owning it.
    expect(ownersOf("!(request.auth.uid == resource.data.blocked) && !(request.auth.uid in resource.data.muted)").owners).toEqual([]);
    // A name that sounds like an owner counts only when nothing says who it is.
    expect(ownersOf("resource.data.keeper == request.auth.uid", { "a.js": 'addDoc(collection(db, "files"), { creatorId: "x", keeper: "y" })' }).owners.map((o) => o.path)).toEqual([["keeper"]]);
    expect(ownersOf("resource.data.size > 1", { "a.js": 'addDoc(collection(db, "files"), { creatorId: "x", size: 2 })' }).owners.map((o) => o.path)).toEqual([["creatorId"]]);
    // doc(db, "files", user.uid)
    expect(ownersOf("resource.data.size > 1", { "a.js": 'setDoc(doc(db, "files", user.uid), { size: 2 })' }).byUser).toEqual([me]);
  });

  it("fields the rules mention, wherever they stand", async () => {
    const { about } = await tryRules(inRules("match /files/{f} { allow read: if resource.data.a == 'x' && 'y' in resource.data.b && resource.data.c is string && resource.data.d.size() > 1 && request.resource.data.keys().hasOnly(['e', 'g']); }"));
    expect(about.get("/files/{f}")!.fields).toEqual(expect.arrayContaining(["a", "b", "c", "d", "e", "g"]));
  });
});

describe("a project around the rules", () => {
  it("isn't looked for in what's installed or built, and says what else there is", async () => {
    const dir = tempDir({ "node_modules/x/firestore.rules": inRules(""), "dist/firestore.rules": inRules(""), ".hidden/firestore.rules": inRules("") });
    expect(findFirebase(dir)).toBeUndefined();
    const more = tempDir({ "firestore.rules": inRules(`match /users/{uid} { ${MINE} }`), "storage.rules": "x", "api/package.json": '{"dependencies":{"express":"5"},"scripts":{"start":"node index.js"}}', "api/index.js": 'const app = require("express")(); app.get("/things", (q, s) => s.json([])); app.listen(3000);' });
    const { map } = await runAuto({ cwd: more, env: {}, yes: true });
    expect(map!.result.notTested!.join("\n")).toMatch(/^Cloud Storage: your project uses it[^\n]*\nYour API in api\//);
    writeFileSync(join(more, "sentinly.yml"), readFileSync(join(more, "sentinly.yml"), "utf8").replace("roles:\n  - user\n", "roles:\n  - user\n  - ghost\n"));
    const again = await runAuto({ cwd: more, env: {}, yes: true });
    const told = again.kind === "check" ? again.check!.result.notTested : [];
    expect(told!.join("\n")).toContain("What only ghost may do: your rules don't name this kind of user");
  });
});

describe("a way through is never lost", () => {
  it("everybody is in their own organisation, when only a lookup says which", async () => {
    const { tries } = await tryRules(inRules(`match /files/{f} { allow read: if get(${DOC}/profiles/$(request.auth.uid)).data.org == resource.data.org; }`));
    const got = (target: string) => tries.filter((t) => t.role === "user" && t.action === "GET /files/{f}" && t.pass === "main" && (t.target === "own") === (target === "own")).map((t) => t.result);
    expect(new Set(got("own"))).toEqual(new Set(["allowed"]));
    expect(new Set(got("other"))).toEqual(new Set(["denied"]));
  });

  it("a list that's only allowed with a filter is asked for with it", async () => {
    const { tries } = await tryRules(inRules("match /drafts/{p} { allow create: if request.resource.data.userId == request.auth.uid && request.resource.data.open == true; allow list: if resource.data.open == true; }"));
    const lists = tries.filter((t) => t.op === "list" && t.role === "user");
    expect(lists.length).toBeGreaterThan(0);
    expect(new Set(lists.map((t) => `${t.pass} ${t.result}`))).toEqual(new Set(["main denied", "when:open=true allowed"]));
  });

  it("the first try that gets through counts, whatever the next would say", async () => {
    const body = inRules("match /orders/{o} { allow create: if request.resource.data.userId == request.auth.uid; allow update: if resource.data.userId == request.auth.uid && (request.resource.data.a == 1 || request.resource.data.b == 2); }");
    const emulator = new FakeEmulator(body);
    const real = emulator.write.bind(emulator);
    let given = 0;
    emulator.write = async (writes, who) => {
      const [w] = writes;
      const gives = who !== "admin" && w && "set" in w && w.when === "there" && (w.data as Record<string, unknown>).userId !== (who as { uid: string } | undefined)?.uid;
      if (gives && given > 0) return { status: 403, text: "", json: {} };
      const answer = await real(writes, who);
      if (gives && answer.status === 200) given++;
      return answer;
    };
    const model = modelFrom(body);
    const { tries } = await new RulesRun({ rulesText: body, file: "firestore.rules", model, roles: ["user"], staff: [], emulator: emulator as never, scope: {}, log: () => {} }).run();
    expect(given).toBe(1);
    expect(tries.filter((t) => t.pass === "new_owner").map((t) => t.result)).toContain("allowed");
  });
});

describe("nobody is made into somebody they're not", () => {
  it("a user isn't put among the admins to have a record there", async () => {
    const { tries } = await tryRules(inRules(`match /admins/{uid} { allow read: if request.auth.uid == uid; } match /orders/{o} { allow read: if exists(${DOC}/admins/$(request.auth.uid)); }`));
    expect(new Set(tries.filter((t) => t.action.includes("orders") && t.result === "allowed").map((t) => t.role))).toEqual(new Set(["admin"]));
  });

  it("staff aren't told off for choosing their own group", async () => {
    const { tries } = await tryRules(inRules(`match /users/{uid} { ${MINE} } match /files/{f} { allow read, create: if get(${DOC}/users/$(request.auth.uid)).data.org == resource.data.org || request.auth.token.admin == true; }`));
    expect(new Set(tries.filter((t) => t.pass.startsWith("moves:") && t.result === "allowed").map((t) => t.role))).toEqual(new Set(["user"]));
  });

  it("one document among people's isn't anybody's", async () => {
    const { found } = await run(`match /users/{uid} { ${MINE} } match /users/stats { allow update: if request.auth != null; }`);
    expect(found).toEqual(["A user can change the users/stats document."]);
  });

  it("taking over any record is said as that, also when some can be changed as well", async () => {
    const { found } = await run("match /orders/{o} { allow create: if request.resource.data.userId == request.auth.uid; allow update: if request.resource.data.userId == request.auth.uid || resource.data.stage == 'open' && request.auth != null; }");
    expect(found).toContain("A user can make somebody else's order their own, by putting themselves in userId.");
  });
});

it("hides secrets that are numbers, in lists and from functions", async () => {
  const { dir, o } = await run(
    `function word() { return 'swordfish-Rule-3'; }
     match /doors/{d} { allow read, create: if request.auth != null; allow update: if request.resource.data.pin == 482193 && request.resource.data.tokens == ['tok-Rule-4'] && request.resource.data.password == word(); }`,
    { "a.js": 'addDoc(collection(db, "doors"), { pin: 773915, cvv: 604, tokens: ["x"], floor: 88 })' },
  );
  const files = [readFileSync(join(dir, "sentinly/sentinly.lock"), "utf8"), readFileSync(join(dir, "sentinly/report.html"), "utf8"), ...readdirSync(join(dir, "sentinly/runs")).map((n) => readFileSync(join(dir, "sentinly/runs", n), "utf8")), formatAuto(o)].join("\n");
  for (const s of ["482193", "tok-Rule-4", "swordfish-Rule-3", "773915"]) expect([s, files.includes(s)]).toEqual([s, false]);
  // Somebody got through, so there was something to hide.
  expect(o.map!.result.tries.some((t) => t.op === "update" && t.result === "allowed" && JSON.stringify(t.request.body).includes("[hidden]"))).toBe(true);
});

describe("rules that can't be used as they are", () => {
  it("outside the project's folder: says where to run instead, and leaves nothing behind", async () => {
    const dir = tempDir({ "web/firebase.json": '{ "firestore": { "rules": "../firestore.rules" } }', "web/index.html": "<p>", "firestore.rules": inRules(`match /users/{uid} { ${MINE} }`) });
    const err = (await runAuto({ cwd: join(dir, "web"), env: {}, yes: true }).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("firebase.json says your Firestore rules are in ../firestore.rules, outside this folder. Nothing was started or changed.");
    expect(err.message).toContain(`Run npx sentinly in ${dir} instead`);
    expect(existsSync(join(dir, "web", "sentinly.yml"))).toBe(false);
    // And there it works, the second time too.
    for (let i = 0; i < 2; i++) expect((await runAuto({ cwd: dir, env: {}, yes: true })).exit).toBe(0);
  });

  it("with brackets too deep to follow: says so, with the line", async () => {
    for (const deep of [`${"(".repeat(20_000)}true${")".repeat(20_000)}`, `${"!".repeat(20_000)}true`, `${"[".repeat(20_000)}`]) {
      const err = (await run(`match /a/{b} { allow read: if ${deep}; }`).catch((e: unknown) => e)) as Error;
      expect(err.message).toMatch(/^Sentinly can't read firestore\.rules: line 4: brackets are nested more than 150 deep/);
    }
    const long = (await run(`match /a/{b} { allow read: if ${Array(30_000).fill("true").join(" && ")}; }`).catch((e: unknown) => e)) as Error;
    if (long instanceof Error) expect(long.message).toContain("too long or too deeply nested to follow");
    expect((await run(`match /a/{b} { allow read: if ${"(".repeat(100)}request.auth.uid == 'x'${")".repeat(100)}; }`)).found).toEqual([]);
  });
});

it("says that roles inside one team aren't tried", async () => {
  const said = async (body: string) => ((await run(body)).o.map!.result.notTested ?? []).filter((s) => s.startsWith("Roles inside one record or team"));
  expect(await said(`match /teams/{t} { allow read: if get(${DOC}/teams/$(t)/members/$(request.auth.uid)).data.role == 'admin'; match /members/{m} { ${MINE.replace("uid;", "m;")} } }`)).toEqual([expect.stringContaining("in /teams/{teamId}/members: ")]);
  expect(await said("match /docs/{d} { allow read: if resource.data.roles[request.auth.uid] in ['owner', 'viewer']; }")).toEqual([expect.stringContaining("in /docs/{docId}: ")]);
  expect(await said(`match /users/{uid} { ${MINE} } match /orders/{o} { allow read: if get(${DOC}/users/$(request.auth.uid)).data.role == 'admin'; }`)).toEqual([]);
});

describe("quoting a rule with a secret in it", () => {
  // Put together here, so no scanner takes a made-up one in this file for real.
  const VALUE = ["S3", "CR3T"].join("");
  const put = (text: string) => text.replaceAll("<value>", VALUE);
  const hidden = (condition: string, more = "") => modelFrom(inRules(put(`${more} match /a/{b} { allow read: if ${condition}; }`))).rules.allows[0]!.text;
  it("leaves the secret out, whatever stands around it", () => {
    for (const c of ["resource.data.apiKey == '<value>'", "'<value>' == resource.data.api_key", "resource.data['password'] == \"<value>\"", "resource.data.get('pin', '') == '<value>'", "resource.data.get('pin', '<value>') != ''", "request.resource.data.secrets.hasAny(['<value>'])", "resource.data.token in ['<value>', 'other']", "request.auth.token.apiKey == '<value>'", "resource.data.password.lower() == '<value>'", "resource.data.password.matches('<value>')", "check('<value>')", "resource.data.note == 'sk_live_<value><value>'", "resource.data.apiKey /* <value> */ == '<value>' // <value>\n", "resource.data.url == 'https://me:<value>@example.com'",
      "!(resource.data.pin != '<value>')", "resource.data.apiKey + 'x' == '<value>'", "(resource.data.open ? resource.data.pin == '<value>' : false)", "resource.data.pin == (resource.data.open ? '<value>' : 'x')", "resource.data.secrets == {'a': '<value>'}", "resource.data.apiKey + '<value>' == 'x'", "resource.data.apiKey == 'x' + '<value>'", "word() == resource.data.apiKey", "field() == '<value>'", "resource.data.password[0:9] == '<value>'", "resource.data.secrets['a'] == '<value>'", "exists(/databases/x/documents/a/$('sk_live_<value><value>'))", "[resource.data.pin == '<value>'] == [true]", "{'a': resource.data.pin == '<value>'} == {'a': true}", "string(resource.data.pin == '<value>') == 'true'", "(resource.data.pin == '<value>') is bool", "resource.data[string(resource.data.pin == '<value>')] == 1", "resource.data.get(string(resource.data.pin == '<value>'), 1) == 1", "string(resource.data.pin == '<value>').size() == 4", "resource.data.pin == string('<value>')"]) {
      expect([c, hidden(c, "function check(k) { let mine = resource.data.apiKey; return mine == k; } function field() { return resource.data.apiKey; } function word() { return 'x'; }").includes(VALUE)]).toEqual([c, false]);
    }
    const inFunction = modelFrom(inRules(put("function ok() { return request.auth.token.key == '<value>'; } match /a/{b} { allow read: if request.auth.token.key == '<value>'; }")));
    expect(JSON.stringify([inFunction.kinds.map((k) => k.test), inFunction.rules.allows.map((a) => a.text)])).not.toContain(VALUE);
  });

  it("and leaves the rest as it's written", () => {
    for (const c of ["resource.data.status == 'open'", "request.auth.token.role == 'admin'", "request.resource.data.password.size() >= 8", "request.resource.data.keys().hasOnly(['password', 'email'])", "resource.data.password.matches('^.{8,}$')", "resource.data.get('pin', '') is string", "request.auth.uid == 'kR3JfX0uYbQm9TzLw2PpVd8sAhG1'", "resource.data.link == 'https://example.com/a'"]) expect(hidden(c)).toBe(`allow read: if ${c}`);
  });
});

it.skipIf(process.platform === "win32")("asks the Firebase CLI its version with none of the developer's settings or keys", async () => {
  const { findTools } = await vi.importActual<typeof Emulators>("../src/firebase/emulator.js");
  const dir = tempDir({ "bin/java": '#!/bin/sh\necho \'openjdk version "21.0.1"\' >&2\n', "bin/firebase": '#!/bin/sh\nenv > "$(dirname "$0")/../seen"\necho changed > "$XDG_CONFIG_HOME/firebase-tools.json"\necho 15.1.2\n', "home/.config/configstore/firebase-tools.json": "{ signed in }" });
  for (const f of ["java", "firebase"]) chmodSync(join(dir, "bin", f), 0o755);
  const env = { PATH: `${join(dir, "bin")}:/usr/bin:/bin`, HOME: join(dir, "home"), FIREBASE_TOKEN: "tok-secret-1", GOOGLE_APPLICATION_CREDENTIALS: "/key.json", XDG_CONFIG_HOME: join(dir, "home/.config") };
  expect(await findTools(dir, env)).toMatchObject({ version: "15.1.2", firebase: join(dir, "bin", "firebase") });
  const seen = readFileSync(join(dir, "seen"), "utf8");
  expect(seen).not.toMatch(/FIREBASE_TOKEN|GOOGLE_APPLICATION_CREDENTIALS/);
  const settings = /^XDG_CONFIG_HOME=(.*)$/m.exec(seen)![1]!;
  expect(settings).not.toContain(dir);
  // Its folder is gone again, and the developer's is as it was.
  expect(existsSync(settings)).toBe(false);
  expect(readdirSync(join(dir, "home/.config"))).toEqual(["configstore"]);
});

it("suggests a fix that says something new, and says nothing twice", async () => {
  const fixes = async (body: string) => (await run(body)).entries.filter((e) => e.colour === "red" && e.rule).map((e) => e.rule!.fix);
  const kept = "request.resource.data.sellerId == resource.data.sellerId";
  const [listing] = await fixes(`match /listings/{id} { allow create: if request.resource.data.sellerId == request.auth.uid; allow update: if resource.data.status == 'active' && request.auth != null && ${kept}; }`);
  expect(listing).toContain(`allow update: if resource.data.status == 'active' && request.auth != null && ${kept} && resource.data.sellerId == request.auth.uid;`);
  expect((await fixes("match /ledgers/{t} { allow read, create: if request.auth != null; }"))[0]).toContain("allow read: if false;");
  expect((await fixes("match /ledgers/{t} { allow read: if true; allow write: if request.auth.token.admin == true; }")).join()).not.toContain("if false");
  expect((await fixes("match /ledgers/{t} { allow read, write: if true; }"))[0]).toContain("allow read: if request.auth != null;");
  // Keeping a list of admins: staff may go on writing it when the rules can say who they are.
  const list = `match /orders/{o} { allow read: if request.auth.uid in get(${DOC}/config/access).data.admins; }`;
  const open = `match /config/{d} { allow write: if request.auth != null; }`;
  expect((await fixes(`${open} ${list}`)).find((f) => f.includes("/config/access"))).toContain("Only let your own server write in it. Instead");
  expect((await fixes(`function isAdmin() { return request.auth.uid in get(${DOC}/config/access).data.admins; } ${open} match /orders/{o} { allow read: if isAdmin(); }`)).find((f) => f.includes("/config/access"))).toContain("write in it, or staff. Instead of this line, write: allow write: if isAdmin();");
});
