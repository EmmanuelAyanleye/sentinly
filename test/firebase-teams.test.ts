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
  it("having bought something to review it, once a comment says they're for everyone", async () => {
    const { config, found } = await run(`match /reviews/{r} {\n// Any signed-in user can read these.\nallow read: if request.auth != null; allow create: if exists(${DOC}/users/$(request.auth.uid)/purchases/$(request.resource.data.productId)); }`, app("reviews", "productId, text: name"));
    expect(config.assumptions!.shared!["GET /reviews"]).toMatchObject({ shared: true, confidence: "high" });
    expect(found).toEqual([]);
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
    const { found, fixes } = await run(`match /comments/{c} { allow read: if request.auth != null && !exists(${DOC}/teams/$(${OLD})/banned/$(request.auth.uid)); }`, app("comments"));
    expect(found).toEqual(["A user can read any comment."]);
    expect(fixes[0]).toMatch(/^This rule goes by teamId, and still lets in everybody who passes the rest of it\./);
    expect(firstFix(fixes[0]!)).toBe("allow read: if false;");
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

// However the rules get from a record to who's asking: it isn't nobody's, and a person is asked.
describe("records tied to the caller in a way Sentinly doesn't work out", () => {
  const code = (name: string, fields: string) => ({ "app.js": `import { addDoc, collection } from "firebase/firestore";\nexport const add = (db, teamId, projectId, name) => addDoc(collection(db, "${name}"), { ${fields} });\n` });
  const PROJECTS = `match /teams/{t}/members/{m} { allow read: if request.auth.uid == m; }\nmatch /projects/{p} { allow read: if ${member(OLD)}; }\n`;
  const far = (data: string) => `exists(${DOC}/teams/$(get(${DOC}/projects/$(${data}.projectId)).data.teamId)/members/$(request.auth.uid))`;
  const pair = (data: string) => `exists(${DOC}/memberships/$(request.auth.uid + '_' + ${data}.teamId))`;
  const MEMBERSHIPS = "match /memberships/{m} { allow read: if resource.data.userId == request.auth.uid; }\n";
  const IN = "request.auth != null";
  const [SENT, THERE] = ["request.resource.data", "resource.data"];
  const TASKS = code("tasks", "projectId, name");
  const line = (fix: string) => fix.split("Instead of this line, write: ")[1];

  it.each([
    ["the task names a project, and that names the team", PROJECTS, "tasks", "projectId", far],
    ["a membership named after the user and the team", MEMBERSHIPS, "projects", "teamId", pair],
    ["the same, in a collection with another name", MEMBERSHIPS, "widgets", "teamId", pair],
    ["a list under the user", "", "widgets", "teamId", (d: string) => `exists(${DOC}/users/$(request.auth.uid)/teams/$(${d}.teamId))`],
    ["teams in the sign-in token", "", "widgets", "teamId", (d: string) => `request.auth.token.teams[${d}.teamId] == true`],
    ["a level", "", "widgets", "level", (d: string) => `get(${DOC}/users/$(request.auth.uid)).data.level >= ${d}.level`],
  ])("%s: open to everyone signed in is red and asked, and the fix is the other rule's", async (_, rest, name, field, test) => {
    const { found, fixes, config } = await run(`${rest}match /${name}/{k} { allow read: if ${IN}; allow create: if ${test(SENT)}; }`, code(name, field === "level" ? "level: 3, name" : `${field}, name`));
    expect(found).toEqual([`A user can read any ${name.slice(0, -1)}.`]);
    expect(line(fixes[0]!)).toBe(`allow read: if ${test(THERE)};`);
    expect(fixes[0]).not.toContain("says whose it is");
    for (const action of [`GET /${name}`, `GET /${name}/{k}`]) {
      const guess = config.assumptions!.shared![action]!;
      expect(guess).toMatchObject({ shared: false, confidence: "low" });
      expect(guess.reason).toContain(`your rules go by the ${field} in each one`);
      expect(guess.reason).not.toMatch(/belong to nobody|only staff/);
    }
  });

  it.each([
    ["through a project", PROJECTS, "tasks", far],
    ["through a membership", MEMBERSHIPS, "projects", pair],
    ["through a membership, by another name", MEMBERSHIPS, "invoices", pair],
  ])("safe rules %s are clean, and guess nothing", async (_, rest, name, test) => {
    const { found, config, entries } = await run(`${rest}match /${name}/{k} { allow read, delete: if ${test(THERE)}; allow create: if ${test(SENT)}; }`, code(name, name === "tasks" ? "projectId, name" : "teamId, name"));
    expect(found).toEqual([]);
    expect(config.assumptions?.shared ?? {}).toEqual({});
    expect(entries.filter((e) => e.target.startsWith("other") && e.action.startsWith(`GET /${name}/`)).map((e) => e.result)).toEqual(["denied", "denied"]);
  });

  const number = (d: string) => `exists(${DOC}/memberships/$(request.auth.uid + '_' + string(${d}.teamNo)))`;
  it.each([
    ["a membership", MEMBERSHIPS, "projects", "teamId, name", pair],
    ["a project", PROJECTS, "tasks", "projectId, name", far],
    ["a team with a number", MEMBERSHIPS, "projects", "teamNo: 7, name", number],
  ])("both test users get to their own through %s, and not to each other's", async (_, rest, name, fields, test) => {
    const { entries, found } = await run(`${rest}match /${name}/{k} { allow read: if ${test(THERE)}; allow create: if ${test(SENT)}; }`, code(name, fields));
    const got = (target: string) => entries.find((e) => e.action === `GET /${name}/{k}` && e.target === target && e.role === "user")!.result;
    expect([got("own"), got("other")]).toEqual(["allowed", "denied"]);
    expect(found).toEqual([]);
  });

  it("only makes up an id for what leads somewhere", async () => {
    const { entries } = await run(`match /widgets/{k} { allow create: if request.resource.data.level is int && get(${DOC}/users/$(request.auth.uid)).data.level >= request.resource.data.level; }`, code("widgets", "name"));
    expect(entries.find((e) => e.action === "POST /widgets" && e.role === "user")!.result).toBe("allowed");
  });

  it("one document for everybody isn't tied to who changed it last", async () => {
    const { config } = await run(`match /news/today { allow read: if ${IN}; allow write: if get(${DOC}/users/$(request.auth.uid)).data.role == 'admin' && request.resource.data.updatedBy == request.auth.uid; }`, {});
    expect(config.assumptions!.shared!["GET /news/today"]).toMatchObject({ shared: true, confidence: "high" });
  });

  it("signed out too, whatever they're called", async () => {
    const { found, config } = await run(`${PROJECTS}match /posts/{k} { allow read: if true; allow create: if ${far(SENT)}; }`, code("posts", "projectId, name"));
    expect(found).toEqual(["Anyone, even signed out, can read any post."]);
    expect(config.assumptions!.public!["GET /posts"]).toMatchObject({ public: false, confidence: "low" });
  });

  it("a plain comment still settles it", async () => {
    const { found } = await run(`${PROJECTS}match /tasks/{k} {\n// Any signed-in user can read these.\nallow read: if ${IN};\nallow create: if ${far(SENT)}; }`, TASKS);
    expect(found).toEqual([]);
  });

  it("what's under such a record isn't nobody's either", async () => {
    const { found, fixes, config } = await run(`${PROJECTS}match /tasks/{k} { allow read: if ${far(THERE)}; match /notes/{n} { allow read: if ${IN}; } }`, TASKS);
    expect(found).toEqual(["A user can read any note."]);
    // That rule is about the task, so it can't be repeated for a note.
    expect(line(fixes[0]!)).toBe("allow read: if false;");
    expect(config.assumptions!.shared!["GET /tasks/{k}/notes"]!.reason).toContain("projectId");
  });

  it("writes the fix with the rules' own function, when it takes the record", async () => {
    const taking = await run(`${PROJECTS}match /tasks/{k} { function inTeam(d) { return ${far("d")}; } allow read: if ${IN}; allow create: if inTeam(${SENT}); }`, TASKS);
    expect(line(taking.fixes[0]!)).toBe("allow read: if inTeam(resource.data);");
    // This one always looks at what's sent, and nothing is when reading.
    const fixed = await run(`${PROJECTS}match /tasks/{k} { function inTeam() { let p = get(${DOC}/projects/$(${SENT}.projectId)); return exists(${DOC}/teams/$(p.data.teamId)/members/$(request.auth.uid)); } allow read: if ${IN}; allow create: if inTeam(); }`, TASKS);
    expect(line(fixed.fixes[0]!)).toBe("allow read: if false;");
    expect(fixed.config.assumptions!.shared!["GET /tasks"]!.reason).toContain("projectId");
    // Of two rules, the one that can be said again here.
    const two = await run(`${PROJECTS}match /tasks/{k} { function inTeam() { return ${far(SENT)}; } allow read: if ${IN}; allow create: if inTeam(); allow delete: if ${far(THERE)}; }`, TASKS);
    expect(line(two.fixes[0]!)).toBe(`allow read: if ${far(THERE)};`);
    const inside = await run(`function role(id) { return get(${DOC}/memberships/$(request.auth.uid + '_' + id)).data.role; }\nmatch /widgets/{k} { allow read: if ${IN}; allow create: if role(${SENT}.teamId) in ['editor', 'admin']; }`, code("widgets", "teamId, name"));
    expect(line(inside.fixes[0]!)).toBe("allow read: if role(resource.data.teamId) in ['editor', 'admin'];");
  });

  it("doesn't repeat what's asked about a change", async () => {
    const { fixes } = await run(`${MEMBERSHIPS}match /widgets/{k} { allow read: if ${IN}; allow update: if exists(${DOC}/memberships/$(request.auth.uid + '_' + resource.data.teamId + '_' + request.resource.data.teamId)); }`, code("widgets", "teamId, name"));
    expect(line(fixes[0]!)).toBe("allow read: if false;");
  });

  it("covers the whole line, keeps what else it checks, and keeps the record where it is", async () => {
    const { found, fixes } = await run(`${PROJECTS}match /tasks/{k} { allow read, update, delete: if ${IN}; allow create: if ${far(SENT)}; }`, TASKS);
    expect(found).toEqual(["A user can read, change and delete any task."]);
    expect(line(fixes[0]!)).toBe(`allow read, delete: if ${far(THERE)}; allow update: if ${far(THERE)} && request.resource.data.projectId == resource.data.projectId;`);
    const more = await run(`${PROJECTS}match /tasks/{k} { allow update: if ${IN} && request.resource.data.name is string; allow create: if ${far(SENT)}; }`, TASKS);
    expect(line(more.fixes[0]!)).toBe(`allow update: if ${IN} && request.resource.data.name is string && ${far(THERE)} && request.resource.data.projectId == resource.data.projectId;`);
  });

  it("points at the part of the same rule that lets in more", async () => {
    const { fixes } = await run(`${PROJECTS}match /tasks/{k} { allow read: if ${IN} || ${far(THERE)}; }`, TASKS);
    expect(fixes[0]).toBe(`Some part of this rule lets in more people than its projectId does. If that isn't meant, take that part out. Instead of this line, write: allow read: if ${far(THERE)};`);
  });

  it("points at another rule first, when there is one", async () => {
    const { fixes } = await run(`${PROJECTS}match /tasks/{k} { allow read: if ${IN} || ${far(THERE)}; allow delete: if ${far(THERE)}; }`, TASKS);
    expect(fixes[0]).toMatch(/^Line \d+ goes by projectId/);
  });

  it("doesn't call it staff's when somebody may write it and Sentinly didn't get there", async () => {
    const { config, found } = await run(`match /widgets/{k} { allow read: if ${IN}; allow create: if ${IN} && hashing.sha256(request.resource.data.code).toHexString() == 'abc'; }`, code("widgets", "code: 1, name"));
    expect(found).toEqual(["A user can read any widget."]);
    expect(config.assumptions!.shared!["GET /widgets"]!.reason).not.toContain("only staff");
  });

  it("a rule that names no field or caller leaves things as they were", async () => {
    const { config } = await run(`match /news/{k} { allow read: if ${IN}; allow write: if get(${DOC}/users/$(request.auth.uid)).data.role == 'admin' && request.resource.data.title is string; }`, code("news", "title: name"));
    expect(config.assumptions!.shared!["GET /news"]).toMatchObject({ shared: true, confidence: "high" });
    expect(config.assumptions!.shared!["GET /news"]!.reason).toContain("only staff can write these, they belong to nobody");
  });
});
