// Records that say in a field which team they're in: they belong to the people in that team.
import { describe, expect, it, vi } from "vitest";
import { runAuto } from "../src/commands/auto.js";
import { loadConfig } from "../src/config/load.js";
import { groupFindings, together } from "../src/report/findings.js";
import { ruleSentence } from "../src/report/hints.js";
import { FakeEmulator, inRules } from "./fake-emulator.js";
import { tempDir } from "./helpers.js";

vi.mock("../src/firebase/emulator.js", async (load) => ({
  ...(await load<typeof import("../src/firebase/emulator.js")>()),
  findTools: async () => ({ firebase: "firebase", version: "15.0.0" }),
  startEmulator: async (rules: string) => Object.assign(new FakeEmulator(rules), { stop: async () => {} }),
}));

const DOC = "/databases/$(database)/documents";
const OLD = "resource.data.teamId";
const NEW = "request.resource.data.teamId";
const member = (id: string) => `exists(${DOC}/teams/$(${id})/members/$(request.auth.uid))`;
const TEAMS = `match /teams/{t} {
  allow read: if resource.data.ownerId == request.auth.uid;
  match /members/{m} {
    allow read: if request.auth.uid == m;
    allow write: if get(${DOC}/teams/$(t)).data.ownerId == request.auth.uid;
  }
}
`;
const OPEN_TEAMS = "match /teams/{t} { match /members/{m} { allow read, write: if request.auth.uid == m; } }\n";
const JOINS = "A user can let themselves into somebody else's team, by adding a member record for themselves.";

/** An app that keeps these in a collection of this name, with these fields. */
const app = (name: string, fields = "teamId, name") => ({ "app.js": `import { addDoc, collection } from "firebase/firestore";\nexport const add = (db, user, teamId, name) => addDoc(collection(db, "${name}"), { ${fields} });\n` });
const BY = "teamId, name, createdBy: user.uid";

async function run(body: string, code: Record<string, string>) {
  const dir = tempDir({ "firestore.rules": inRules(body), ...code });
  const o = await runAuto({ cwd: dir, env: {}, yes: true });
  const entries = o.map!.written.lock.entries;
  const findings = groupFindings(entries.filter((e) => e.colour === "red"));
  return { entries, found: findings.map((l) => ruleSentence(l)), fixes: findings.map((l) => together(l).rule!.fix), config: loadConfig("sentinly.yml", dir, {}).config };
}

describe("records that name their team in a field", () => {
  it.each(["projects", "invoices", "widgets"])("%s everybody can read are a hole, whatever they're called", async (name) => {
    const { found, fixes, config } = await run(`${TEAMS}match /${name}/{p} { allow read: if request.auth != null; allow create: if ${member(NEW)}; }`, app(name));
    expect(found).toEqual([`A user can read other people's ${name}.`]);
    expect(fixes[0]).toContain(`allow read: if ${member(OLD)};`);
    expect(config.assumptions!.shared![`GET /${name}`]!.shared).toBe(false);
    expect(JSON.stringify(config)).not.toContain("belong to nobody");
  });

  const CREATE = `allow create: if ${member(NEW)}`;
  it.each([
    ["projects", "teamId, name"],
    ["projects", BY],
    ["invoices", "teamId, name"],
    ["invoices", BY],
  ])("%s with { %s } only the team can read are safe", async (name, fields) => {
    const by = fields === BY ? " && request.resource.data.createdBy == request.auth.uid" : "";
    const { found, entries } = await run(`${TEAMS}match /${name}/{p} { allow read: if ${member(OLD)}; ${CREATE}${by}; }`, app(name, fields));
    expect(found).toEqual([]);
    // Each still gets to their own.
    expect(entries.find((e) => e.action === `GET /${name}/{p}` && e.target === "own" && e.role === "user")!.result).toBe("allowed");
    expect(entries.find((e) => e.action === `GET /${name}/{p}` && e.target === "other" && e.role === "user")!.result).toBe("denied");
  });

  it("still says so when the creator isn't checked", async () => {
    const { found, fixes } = await run(`${TEAMS}match /projects/{p} { allow read: if ${member(OLD)}; ${CREATE}; }`, app("projects", BY));
    expect(found).toEqual(["A user can add a project in another user's name."]);
    expect(fixes[0]).toContain("request.resource.data.createdBy == request.auth.uid");
    expect(fixes[0]).toContain(member(NEW));
  });

  it("doesn't lock the rest of the team out with its fix", async () => {
    const { fixes } = await run(`${TEAMS}match /projects/{p} { allow read: if request.auth != null; ${CREATE} && request.resource.data.createdBy == request.auth.uid; }`, app("projects", BY));
    expect(fixes[0]).toContain(`allow read: if ${member(OLD)};`);
    expect(fixes[0]).not.toContain("resource.data.createdBy == request.auth.uid;\n");
  });

  it.each([
    ["", ""],
    [`${CREATE};`, "teamId, name"],
  ])("finds people adding themselves to the team %s", async (create) => {
    const { found, entries } = await run(`${OPEN_TEAMS}match /projects/{p} { allow read: if ${member(OLD)}; ${create} }`, app("projects"));
    expect(found).toEqual([JOINS]);
    expect(entries.find((e) => e.pass === "joins")).toMatchObject({ result: "allowed", colour: "red" });
  });

  it("finds it with a role in the member's record, and through a function", async () => {
    const fn = `function role(id) { return get(${DOC}/teams/$(id)/members/$(request.auth.uid)).data.role; }\nfunction mine() { return resource.data; }\n`;
    const { found } = await run(`${fn}match /teams/{t}/members/{m} { allow read, create: if request.auth.uid == m; }\nmatch /projects/{p} { allow read: if role(mine().teamId) in ['editor', 'viewer']; }`, app("projects"));
    expect(found).toEqual([JOINS]);
  });

  it("is clean when nobody may write the members", async () => {
    const { found } = await run(`match /teams/{t}/members/{m} { allow read: if request.auth.uid == m; }\nmatch /projects/{p} { allow read: if ${member(OLD)}; }`, app("projects"));
    expect(found).toEqual([]);
  });
});

describe("changing records in a team", () => {
  const rules = (update: string) => `${TEAMS}match /tasks/{p} { allow read: if ${member(OLD)}; allow create: if ${member(NEW)}; ${update} }`;
  it("is clean when they have to stay in it", async () => {
    expect((await run(rules(`allow update: if ${member(OLD)} && ${NEW} == ${OLD}; allow delete: if ${member(OLD)};`), app("tasks"))).found).toEqual([]);
  });
  it("only the team can, so nobody else can take one over", async () => {
    const { found, fixes } = await run(rules(`allow update: if ${member(OLD)};`), app("tasks"));
    expect(found).toEqual(["A user can give their own task to somebody else, by changing teamId."]);
    expect(fixes[0]).toContain(`${NEW} == ${OLD}`);
  });
  it("says so when anybody can", async () => {
    const { found, fixes } = await run(rules("allow update: if request.auth != null;"), app("tasks"));
    expect(found).toEqual(["A user can change another user's task."]);
    expect(fixes[0]).toContain(`allow update: if ${member(OLD)} && ${NEW} == ${OLD};`);
  });
});

describe("teams that keep who's in them in a field", () => {
  const team = (id: string) => `get(${DOC}/teams/$(${id})).data`;
  const LISTED = "match /teams/{t} { allow read: if request.auth.uid in resource.data.members; }\n";
  it.each([
    ["a list", (id: string) => `request.auth.uid in ${team(id)}.members`],
    ["a list, asked with hasAny", (id: string) => `${team(id)}.members.hasAny([request.auth.uid])`],
    ["a map of roles", (id: string) => `${team(id)}.roles[request.auth.uid] in ['admin', 'member']`],
    ["the keys of a map", (id: string) => `request.auth.uid in ${team(id)}.roles.keys()`],
    ["one owner", (id: string) => `${team(id)}.ownerId == request.auth.uid`],
  ])("%s: safe rules are clean, and open ones aren't", async (_, test) => {
    for (const name of ["projects", "invoices"]) {
      for (const fields of ["teamId, name", BY]) {
        const by = fields === BY ? " && request.resource.data.createdBy == request.auth.uid" : "";
        const create = `allow create: if ${test(NEW)}${by};`;
        expect([name, fields, (await run(`${LISTED}match /${name}/{p} { allow read: if ${test(OLD)}; ${create} }`, app(name, fields))).found]).toEqual([name, fields, []]);
        const open = await run(`${LISTED}match /${name}/{p} { allow read: if request.auth != null; ${create} }`, app(name, fields));
        expect([name, fields, open.found]).toEqual([name, fields, [`A user can read other people's ${name}.`]]);
      }
    }
  });

  it("finds a change that only looks at the new team", async () => {
    const { found } = await run(`${LISTED}match /projects/{p} { allow read: if request.auth.uid in ${team(OLD)}.members; allow update: if request.auth.uid in ${team(NEW)}.members; }`, app("projects"));
    expect(found).toContain("A user can make somebody else's project their own, by putting themselves in teamId.");
  });
});

describe("records named after a team", () => {
  it("belong to the team too", async () => {
    const safe = `${TEAMS}match /billing/{teamId} { allow read: if ${member("teamId")}; }`;
    expect((await run(safe, app("billing", "plan"))).found).toEqual([]);
    const open = await run(`${TEAMS}match /boards/{teamId}/cards/{c} { allow read: if request.auth != null; allow create: if ${member("teamId")}; }`, {});
    expect(open.found).toEqual(["A user can read other people's cards."]);
    expect(open.fixes[0]).toContain(`allow read: if ${member("teamId")};`);
    expect((await run(`${OPEN_TEAMS}match /boards/{teamId}/cards/{c} { allow read: if ${member("teamId")}; }`, {})).found).toEqual([JOINS]);
  });
  it("aren't mixed up when two are named after each other", async () => {
    const { found } = await run(`match /a/{x} { allow read: if exists(${DOC}/b/$(x)/members/$(request.auth.uid)); }\nmatch /b/{x} { allow read: if exists(${DOC}/a/$(x)/members/$(request.auth.uid)); }`, {});
    expect(found).toEqual([]);
  });
});

describe("a field that leads somewhere else isn't a team", () => {
  it("a post a comment is on, that only has to be there", async () => {
    const { config } = await run(`match /comments/{c} { allow read: if request.auth != null; allow create: if exists(${DOC}/posts/$(request.resource.data.postId)); }`, app("comments", "postId, text: name"));
    expect(config.assumptions!.shared!["GET /comments"]!.reason).toContain("belong to nobody");
  });
  it("having bought something to review it", async () => {
    const { config } = await run(`match /reviews/{r} { allow read: if request.auth != null; allow create: if exists(${DOC}/users/$(request.auth.uid)/purchases/$(request.resource.data.productId)); }`, app("reviews", "productId, text: name"));
    expect(config.assumptions!.shared!["GET /reviews"]!.shared).toBe(true);
  });
  it("the writer, in a list of who one follows", async () => {
    const { found } = await run(`match /stories/{s} { allow read: if exists(${DOC}/users/$(request.auth.uid)/following/$(resource.data.authorId)); allow create: if request.resource.data.authorId == request.auth.uid; }`, app("stories", "authorId: user.uid, name"));
    expect(found).toEqual([]);
  });
});

describe("the finer points of whose a record is", () => {
  const one = (text: string, part: string) => text.split(part).length - 1;
  const firstFix = (fix: string) => /Instead of this line, write: ([^;]*;)/.exec(fix)![1]!;
  it("being banned from a team isn't being in it", async () => {
    const { config } = await run(`match /comments/{c} { allow read: if request.auth != null && !exists(${DOC}/teams/$(${OLD})/banned/$(request.auth.uid)); }`, app("comments"));
    expect(config.assumptions!.shared!["GET /comments"]!.reason).toContain("belong to nobody");
  });
  it("reads a team named deeper in the record", async () => {
    const deep = "resource.data.team.id";
    const { found, fixes } = await run(`${TEAMS}match /invoices/{p} { allow read: if ${member(deep)}; allow delete: if request.auth != null; }`, app("invoices", "team: { id: teamId }, name"));
    expect(found).toEqual(["A user can delete another user's invoice."]);
    expect(firstFix(fixes[0]!)).toBe(`allow delete: if ${member(deep)};`);
  });
  it("a writer is the owner, whoever else the rules look up there", async () => {
    const { found, fixes } = await run(`match /stories/{s} { allow read: if exists(${DOC}/people/$(resource.data.authorId)/fans/$(request.auth.uid)); allow delete: if request.auth != null; }`, app("stories", "authorId, name"));
    expect(found).toEqual(["A user can delete another user's story."]);
    expect(firstFix(fixes[0]!)).toBe("allow delete: if resource.data.authorId == request.auth.uid;");
  });
  it("whoever made it comes before a team only its owner gets into", async () => {
    const owner = (id: string) => `get(${DOC}/teams/$(${id})).data.ownerId == request.auth.uid`;
    const { fixes } = await run(`match /invoices/{p} { allow read: if resource.data.createdBy == request.auth.uid || ${owner(OLD)}; allow create: if request.resource.data.createdBy == request.auth.uid; allow delete: if request.auth != null; }`, app("invoices", BY));
    expect(firstFix(fixes[0]!)).toBe("allow delete: if resource.data.createdBy == request.auth.uid;");
  });
  it("doesn't ask the same thing twice in a fix", async () => {
    const { fixes } = await run(`${TEAMS}match /projects/{p} { allow read: if ${member(OLD)}; allow create: if ${member(NEW)}; }`, app("projects", BY));
    expect(one(firstFix(fixes[0]!), member(NEW))).toBe(1);
  });
  it("asks again when what's there already is only one side of an or", async () => {
    const { fixes } = await run(`${TEAMS}match /projects/{p} { allow read: if ${member(OLD)}; allow create: if request.resource.data.open == true || request.auth != null && ${member(NEW)}; }`, app("projects", BY));
    expect(one(firstFix(fixes[0]!), member(NEW))).toBe(2);
  });
});
