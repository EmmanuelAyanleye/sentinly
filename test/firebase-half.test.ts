// A rule with an "or" in it lets people in by more than one way. One way that was tried says nothing about the others.
import { describe, expect, it } from "vitest";
import { copyLimits } from "../src/copy/run.js";
import { inRules, tryRules } from "./fake-emulator.js";

const DOC = "/databases/$(database)/documents";
const ADMIN = `function isAdmin() { return get(${DOC}/users/$(request.auth.uid)).data.role == 'admin'; }
match /users/{uid} { allow read, create: if request.auth.uid == uid && request.resource.data.role == 'member'; }`;
const items = (update: string, more = "") => inRules(`${ADMIN}
match /items/{id} {
  allow read: if request.auth != null;
  allow create: if request.resource.data.owner == request.auth.uid;
  allow update: if ${update};
  ${more}
}`);
const changed = (r: Awaited<ReturnType<typeof tryRules>>) => r.tries.filter((t) => t.action === "PATCH /items/{id}" && t.result === "allowed" && t.target !== "own").map((t) => t.role);

describe("half of a rule Sentinly couldn't work out", () => {
  it.each([
    ["arithmetic on what's in the record", "(request.auth != null && resource.data.a * 2 + resource.data.b == 41)", "resource.data.a * 2 + resource.data.b == 41"],
    ["a lookup of a document the record names", `get(${DOC}/groups/$(resource.data.group)).data.level + 1 == 6`, `get(${DOC}/groups/$(resource.data.group)).data.level + 1 == 6`],
    ["part of a text", "(request.auth != null && resource.data.tag.split('-')[1] == 'open')", "resource.data.tag.split('-')[1] == 'open'"],
    ["a function of the rules' own", "isOpen(resource.data)", "d.count % 5 == 3"],
  ])("is said, when only staff got through: %s", async (_, half, words) => {
    const rules = items(`isAdmin() || ${half}`, "function isOpen(d) { return request.auth != null && d.count % 5 == 3; }");
    const r = await tryRules(rules);
    expect(changed(r)).toContain("admin");
    expect(changed(r)).not.toContain("member");
    const line = rules.split("\n").findIndex((l) => l.includes("allow update")) + 1;
    expect(r.halves).toEqual([expect.stringContaining(`line ${line}`)]);
    expect(r.halves[0]).toContain(words);
    expect(copyLimits({ notTested: r.halves })[0]).toMatch(/^Not tested: part of the rule on line/);
  });

  it("is said for reading, adding and deleting too, once for a rule about them all", async () => {
    const r = await tryRules(inRules(`${ADMIN}\nmatch /items/{id} { allow read, write: if isAdmin() || (request.auth != null && resource.data.a * 2 + resource.data.b == 41); }`));
    expect(r.halves).toHaveLength(1);
    expect(r.halves[0]).toMatch(/read.*change.*delete/);
  });

  it("is tried all the same when only the emulator can tell, and found when it lets somebody in", async () => {
    const half = "(request.auth != null && resource.data.kind == 'open' && hashing.md5(resource.data.code).toHexString() != 'x')";
    const r = await tryRules(items(`isAdmin() || ${half}`), {}, ["admin"], (st) => Boolean(st.me) && st.old?.kind === "open");
    expect(changed(r)).toContain("member");
    expect(r.halves).toEqual([]);
  });

  it("is said when it's tried and the emulator lets nobody in", async () => {
    const r = await tryRules(items("isAdmin() || (request.auth != null && hashing.md5(resource.data.code).toHexString() == 'x')"));
    expect(changed(r)).not.toContain("member");
    expect(r.halves).toEqual([expect.stringContaining("hashing.md5(resource.data.code)")]);
  });
});

describe("half of a rule that depends on who's signed in", () => {
  it.each([
    ["an email of a kind", "(request.auth != null && request.auth.token.email.matches('.*@corp[.]com'))", "request.auth.token.email.matches('.*@corp[.]com')"],
    ["a number in their sign-in", "(request.auth != null && request.auth.token.level > 3)", "request.auth.token.level > 3"],
    ["one email", "request.auth.token.email == 'boss@corp.com'", "request.auth.token.email == 'boss@corp.com'"],
    ["one account", "request.auth.uid == 'boss'", "request.auth.uid == 'boss'"],
    ["a number in their own document", `get(${DOC}/users/$(request.auth.uid)).data.level > 3`, ".data.level > 3"],
    ["part of their email", "request.auth.token.email.split('@')[1] == 'corp.com'", "request.auth.token.email.split('@')[1] == 'corp.com'"],
  ])("is said, when only somebody who's staff anyway had it: %s", async (_, half, words) => {
    // Whichever is written first.
    for (const rules of [items(`isAdmin() || ${half}`), items(`${half} || isAdmin()`)]) {
      const r = await tryRules(rules);
      expect(changed(r)).toEqual(expect.arrayContaining(["admin"]));
      expect(changed(r)).not.toContain("member");
      expect(r.halves).toHaveLength(1);
      expect(r.halves[0]).toContain(words);
      expect(r.halves[0]).toMatch(/change records depending on .*nobody Sentinly tried got in by that part alone/);
      expect(copyLimits({ notTested: r.halves })[0]).toMatch(/^Not tested: part of the rule on line/);
    }
  });

  it.each([
    ["the rules have a name for them", `isAdmin() || isBoss()`, "function isBoss() { return request.auth.token.email == 'boss@corp.com'; }"],
    ["the rules call them admins too", "isStaff()", `function isStaff() { return isAdmin() || isRoot(); }\nfunction isRoot() { return isAdminMail(); }\nfunction isAdminMail() { return request.auth.token.email == 'boss@corp.com'; }`],
    ["everybody has it", "isAdmin() || request.auth.token.email_verified == true", ""],
  ])("isn't said when %s", async (_, update, more) => {
    expect((await tryRules(items(update, more))).halves).toEqual([]);
  });

  it("isn't said when it's all there is, as somebody with only that was tried", async () => {
    const r = await tryRules(inRules("match /items/{id} { allow read: if request.auth != null; allow create: if request.resource.data.owner == request.auth.uid; allow update: if resource.data.owner == request.auth.uid || request.auth.token.level > 3; }"));
    expect(changed(r)).toEqual(expect.arrayContaining(["admin"]));
    expect(r.halves).toEqual([]);
  });

  it("isn't said of two accounts by their ids, each tried on its own", async () => {
    const r = await tryRules(inRules("match /items/{id} { allow read: if request.auth != null; allow create: if request.resource.data.owner == request.auth.uid; allow update: if request.auth.uid == 'one' || request.auth.uid == 'two'; }"));
    expect(r.halves).toEqual([]);
  });
});

describe("nothing is said about a rule that was tried in full", () => {
  it.each([
    ["the owner, or staff", "isAdmin() || resource.data.owner == request.auth.uid"],
    ["a public one, or staff", "isAdmin() || resource.data.status == 'open'"],
    ["a list, or staff", "isAdmin() || request.auth.uid in resource.data.editors"],
    ["a member of its team, or staff", `isAdmin() || exists(${DOC}/teams/$(resource.data.team)/members/$(request.auth.uid))`],
    ["what may change, or staff", "isAdmin() || (resource.data.owner == request.auth.uid && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['title']))"],
    ["a kind of user", "isAdmin() || request.auth.token.moderator == true"],
    ["a half that's never true", "isAdmin() || false"],
  ])("%s", async (_, update) => {
    expect((await tryRules(items(update))).halves).toEqual([]);
  });

  it("nor twice, when nobody got through at all: that's said already", async () => {
    const r = await tryRules(items("request.auth != null && resource.data.a * 2 + resource.data.b == 41"));
    expect(r.partly.map((p) => p.action)).toContain("PATCH /items/{id}");
    expect(r.halves).toEqual([]);
  });
});
