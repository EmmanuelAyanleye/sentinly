// `sentinly`, and nothing else, on Firestore rules, with Firebase's real emulator: the planted holes
// are found and named with their rule, safe rules come back clean, and nothing is left running.
// Needs Java 21 or newer and the Firebase CLI. The unit tests do the rest with a stand-in.
// Usage: node e2e/firebase-checks.mjs (after npm run build)
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "dist", "cli.js");
const work = realpathSync(mkdtempSync(join(tmpdir(), "sentinly-fb-checks-")));
const temp = join(work, "temp");
mkdirSync(temp);
process.on("exit", () => rmSync(work, { recursive: true, force: true, maxRetries: 5 }));

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "✓" : "✗"} ${name}${ok || !detail ? "" : `\n    ${String(detail).trim().split("\n").slice(-25).join("\n    ")}`}`);
};
const run = (cwd, args = [], { env = {}, until, signal: how = "SIGINT" } = {}) =>
  new Promise((done) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd, env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp, ...env } });
    let out = "";
    const hear = (c) => {
      out += c;
      if (until?.test(out)) {
        until = undefined;
        // A moment into it, the way a person would.
        setTimeout(() => child.kill(how), 3_000);
      }
    };
    child.stdout.on("data", hear);
    child.stderr.on("data", hear);
    child.on("close", (code, signal) => done({ code: code ?? signal, out }));
  });
const project = (name, files) => {
  const dir = join(work, name);
  mkdirSync(dir);
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  return dir;
};
const demo = (name, as = name) => {
  const dir = join(work, as);
  cpSync(join(root, "demos", name), dir, { recursive: true, filter: (p) => !/^(sentinly.*|HOLES\.md|README\.md)$/.test(basename(p)) });
  return dir;
};
const risky = (out) => [...out.matchAll(/^ {2}✗ (.*) \(firestore\.rules line \d+\)$/gm)].map((m) => m[1]).sort();
const same = (a, b) => JSON.stringify(a) === JSON.stringify([...b].sort());
const rules = (body) => `rules_version = '2';\nservice cloud.firestore {\n  match /databases/{database}/documents {\n    ${body}\n  }\n}\n`;

const freePort = () => new Promise((ok) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); }); });
/** What three people get from these rules when they change a file of the first one's team: whoever changed it last, a teammate, and somebody in another team. */
const changing = async (name, text, field) => {
  const [port, hub, logging] = [await freePort(), await freePort(), await freePort()];
  const dir = project(name, {
    "firestore.rules": text,
    "firebase.json": JSON.stringify({ firestore: { rules: "firestore.rules" }, emulators: { firestore: { port, host: "127.0.0.1" }, hub: { port: hub }, logging: { port: logging }, ui: { enabled: false } } }),
    "change.mjs": `const at = "http://127.0.0.1:${port}/v1/projects/demo-editor/databases/(default)/documents/";
const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const as = (uid, team) => b({ alg: "none", typ: "JWT" }) + "." + b({ iss: "https://securetoken.google.com/demo-editor", aud: "demo-editor", iat: now, exp: now + 3600, auth_time: now, sub: uid, user_id: uid, teamIds: [team], firebase: { sign_in_provider: "password", identities: {} } }) + ".";
const put = async (path, data, who) => (await fetch(at + path, { method: "PATCH", headers: { authorization: "Bearer " + who, "content-type": "application/json" }, body: JSON.stringify({ fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, { stringValue: v }])) }) })).status;
const people = { ann: "t1", ben: "t1", cat: "t2" };
for (const [uid, team] of Object.entries(people)) for (const [path, data] of [["memberships/" + uid + "_" + team, { x: "1" }], ["teams/" + team + "/members/" + uid, { x: "1" }], ["projects/p-" + team, { teamId: team }]]) await put(path, data, "owner");
const got = [];
for (const [uid, team] of Object.entries(people)) {
  await put("files/f", { ${field}: ${field === "teamId" ? '"t1"' : '"p-t1"'}, name: "a", updatedBy: "ann" }, "owner");
  got.push(await put("files/f", { ${field}: ${field === "teamId" ? "team" : '"p-" + team'}, name: "b", updatedBy: uid }, as(uid, team)));
}
console.log("GOT " + got.join(" "));
`,
  });
  return new Promise((done) => {
    const child = spawn("firebase", ["emulators:exec", "--only", "firestore", "--project", "demo-editor", "node change.mjs"], { cwd: dir, env: process.env, shell: process.platform === "win32" });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("error", (e) => done({ out: String(e) }));
    child.on("close", () => done({ out }));
  });
};

const HOLES = [
  "A customer can make themselves an admin: they may write role in their own user record.",
  "A customer can read other people's orders.",
  "A customer can give their own order to somebody else, by changing userId.",
  "A customer can add addresses in other people's names.",
  "A customer can change and delete other people's reviews.",
  "Anyone, even signed out, can read any message.",
  "A customer can change and delete any setting.",
];
const MEMBER = "function member(p) { return exists(/databases/$(database)/documents/teams/$(p)/members/$(request.auth.uid)); }";
const DOC = "/databases/$(database)/documents";
const SHAPES = {
  "test mode": ["match /{document=**} { allow read, write: if request.time < timestamp.date(2100, 1, 1); }", ["Anyone, even signed out, can read, add, change and delete anything, in any collection."]],
  "an organisation in the sign-in": ["match /orgs/{org}/files/{f} { allow read, write: if request.auth.token.orgId == org; }", []],
  "members who add themselves": [`${MEMBER} match /teams/{p} { allow read: if member(p); match /members/{uid} { allow read: if member(p); allow write: if request.auth.uid == uid; } }`, ["A user can let themselves into somebody else's team, by adding a member record for themselves."]],
  "strict checks on what's sent": [
    `match /todos/{id} { allow read, delete: if request.auth.uid == resource.data.ownerId;
      allow create: if request.resource.data.keys().hasOnly(['ownerId', 'title', 'createdAt', 'rank']) && request.resource.data.title.matches('^[A-Z].*') && request.resource.data.rank is int && request.resource.data.rank in [1, 2, 3] && request.resource.data.ownerId == request.auth.uid && request.resource.data.createdAt == request.time;
      allow update: if resource.data.ownerId == request.auth.uid && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['title', 'rank']); }`,
    [],
  ],
  "holes that are easy to miss": [
    `match /projects/{id} { allow read: if request.auth != null; allow create: if request.resource.data.ownerId == request.auth.uid; }
    match /listings/{id} { allow create: if request.resource.data.sellerId == request.auth.uid; allow update: if resource.data.status == 'active' && request.auth != null; }
    match /settings/global { allow read: if request.auth.token.admin == true; allow write: if request.auth != null; }`,
    ["A user can read other people's projects.", "A user can change other people's listings when status is active.", "A user can change and delete the settings/global document."],
  ],
  // Firestore goes by whichever rule lets somebody in, so the stricter ones here do nothing.
  "locked documents beside a looser rule": [
    `function adm() { return request.auth.token.admin == true; }
    match /settings/{doc} { allow read: if true; allow write: if adm(); }
    match /settings/stripe { allow read: if adm(); }
    match /config/{doc} { allow read: if request.auth != null; }
    match /config/billing { allow read, write: if false; }`,
    ["Anyone, even signed out, can read any setting and the settings/stripe document.", "A user can read any config and the config/billing document."],
  ],
  "two rules on one line": ["match /drafts/{d} { allow read: if true; allow write: if request.auth != null; }", ["Anyone, even signed out, can read any draft.", "A user can change and delete any draft."]],
  "an everyday word beside a secret's name": ["match /passes/{p} { allow create: if request.resource.data.uid == request.auth.uid; allow read: if request.auth != null && resource.data.tokenType == 'user'; }", []],
  "a comment about reading and about changing": [
    `// Anyone can read posts, users can edit their own posts
    match /posts/{p} { allow read: if true; allow create: if request.auth.uid == request.resource.data.uid; allow update: if request.auth.uid == resource.data.uid && request.resource.data.uid == resource.data.uid; }`,
    [],
  ],
  "a comment that says it isn't for everyone": [
    `// Any signed-in user can add notes but can't see other people's
    match /notes/{a} { allow read: if request.auth != null; allow create: if request.resource.data.userId == request.auth.uid; }`,
    ["A user can read other people's notes."],
  ],
  "a stricter rule for writing alone": [
    `match /counters/{d} { allow read, write: if request.auth != null; }
    match /counters/total { allow write: if false; }`,
    ["A user can read, add, change and delete any counter and the counters/total document."],
  ],
  "letting oneself into a team that has no rules of its own": [
    `match /teams/{t} {
      match /members/{m} { allow read, write: if request.auth.uid == m; }
      match /tasks/{k} { allow read, write: if exists(${DOC}/teams/$(t)/members/$(request.auth.uid)); }
    }
    match /clubs/{t}/people/{m} { allow read, create: if request.auth.uid == m; }
    match /clubs/{t}/plans/{k} { allow read: if get(${DOC}/clubs/$(t)/people/$(request.auth.uid)).data.role in ['editor', 'viewer']; }`,
    ["A user can let themselves into somebody else's team, by adding a member record for themselves.", "A user can let themselves into somebody else's club, by adding a person record for themselves."],
  ],
  "a team nobody can let themselves into": [
    `match /teams/{t} {
      match /members/{m} { allow read: if request.auth.uid == m; allow write: if false; }
      match /tasks/{k} { allow read, write: if exists(${DOC}/teams/$(t)/members/$(request.auth.uid)); }
    }
    match /clubs/{t}/people/{m} { allow read: if request.auth.uid == m; }
    match /clubs/{t}/plans/{k} { allow read, write: if exists(${DOC}/clubs/$(t)/people/$(request.auth.uid)); }`,
    [],
  ],
  "records that name their team in a field, open to everyone": [
    `match /teams/{t} {
      match /members/{m} { allow read: if request.auth.uid == m; }
    }
    match /projects/{p} {
      allow read: if request.auth != null;
      allow create: if exists(${DOC}/teams/$(request.resource.data.teamId)/members/$(request.auth.uid));
    }`,
    ["A user can read other people's projects."],
  ],
  "records that name their team in a field, only for the team": [
    `match /teams/{t} {
      match /members/{m} { allow read: if request.auth.uid == m; }
    }
    match /projects/{p} {
      allow read: if exists(${DOC}/teams/$(resource.data.teamId)/members/$(request.auth.uid));
      allow create: if exists(${DOC}/teams/$(request.resource.data.teamId)/members/$(request.auth.uid)) && request.resource.data.createdBy == request.auth.uid;
    }
    match /clubs/{c} { allow read: if request.auth.uid in resource.data.members; }
    match /invoices/{i} {
      allow read: if request.auth.uid in get(${DOC}/clubs/$(resource.data.clubId)).data.members;
      allow create: if request.auth.uid in get(${DOC}/clubs/$(request.resource.data.clubId)).data.members;
    }`,
    [],
  ],
  "records tied to a team in a roundabout way, open to everyone": [
    `match /teams/{t}/members/{m} { allow read: if request.auth.uid == m; }
    match /projects/{p} { allow read: if exists(${DOC}/teams/$(resource.data.teamId)/members/$(request.auth.uid)); }
    match /tasks/{k} {
      allow read: if request.auth != null;
      allow create: if exists(${DOC}/teams/$(get(${DOC}/projects/$(request.resource.data.projectId)).data.teamId)/members/$(request.auth.uid));
    }
    match /memberships/{m} { allow read: if resource.data.userId == request.auth.uid; }
    match /boards/{b} {
      allow read: if request.auth != null;
      allow create: if exists(${DOC}/memberships/$(request.auth.uid + '_' + request.resource.data.teamId));
    }`,
    ["A user can read any task.", "A user can read any board."],
  ],
  "the same, only for the team": [
    `match /memberships/{m} { allow read: if resource.data.userId == request.auth.uid; }
    match /boards/{b} {
      allow read: if exists(${DOC}/memberships/$(request.auth.uid + '_' + resource.data.teamId));
      allow create: if exists(${DOC}/memberships/$(request.auth.uid + '_' + request.resource.data.teamId));
    }`,
    [],
  ],
  "taking over another team's records, by a rule that only looks at the new team": [
    `match /teams/{t}/members/{m} { allow read: if request.auth.uid == m; }
    match /projects/{p} { allow read: if exists(${DOC}/teams/$(resource.data.teamId)/members/$(request.auth.uid)); }
    match /tasks/{k} {
      allow read, delete: if exists(${DOC}/teams/$(get(${DOC}/projects/$(resource.data.projectId)).data.teamId)/members/$(request.auth.uid));
      allow create: if exists(${DOC}/teams/$(get(${DOC}/projects/$(request.resource.data.projectId)).data.teamId)/members/$(request.auth.uid));
      allow update: if exists(${DOC}/teams/$(get(${DOC}/projects/$(request.resource.data.projectId)).data.teamId)/members/$(request.auth.uid));
    }
    match /boards/{b} {
      allow read, delete: if exists(${DOC}/memberships/$(request.auth.uid + '_' + resource.data.teamId));
      allow create: if exists(${DOC}/memberships/$(request.auth.uid + '_' + request.resource.data.teamId));
      allow update: if exists(${DOC}/memberships/$(request.auth.uid + '_' + request.resource.data.teamId));
    }`,
    ["A user can make somebody else's task their own, by putting themselves in projectId.", "A user can make somebody else's board their own, by putting themselves in teamId."],
  ],
  "the same, looking at the old team too": [
    `match /teams/{t}/members/{m} { allow read: if request.auth.uid == m; }
    match /projects/{p} { allow read: if exists(${DOC}/teams/$(resource.data.teamId)/members/$(request.auth.uid)); }
    match /tasks/{k} {
      allow read, delete: if exists(${DOC}/teams/$(get(${DOC}/projects/$(resource.data.projectId)).data.teamId)/members/$(request.auth.uid));
      allow create: if exists(${DOC}/teams/$(get(${DOC}/projects/$(request.resource.data.projectId)).data.teamId)/members/$(request.auth.uid));
      allow update: if exists(${DOC}/teams/$(get(${DOC}/projects/$(resource.data.projectId)).data.teamId)/members/$(request.auth.uid)) && request.resource.data.projectId == resource.data.projectId;
    }
    match /boards/{b} {
      allow read, delete: if exists(${DOC}/memberships/$(request.auth.uid + '_' + resource.data.teamId));
      allow create: if exists(${DOC}/memberships/$(request.auth.uid + '_' + request.resource.data.teamId)) && request.resource.data.createdBy == request.auth.uid;
      allow update: if exists(${DOC}/memberships/$(request.auth.uid + '_' + resource.data.teamId)) && request.resource.data.createdBy == request.auth.uid && request.resource.data.teamId == resource.data.teamId;
    }`,
    [],
  ],
  "letting oneself into a team that records name": [
    `match /teams/{t} {
      match /members/{m} { allow read, write: if request.auth.uid == m; }
    }
    match /projects/{p} { allow read: if exists(${DOC}/teams/$(resource.data.teamId)/members/$(request.auth.uid)); }`,
    ["A user can let themselves into somebody else's team, by adding a member record for themselves."],
  ],
  "a closed document beside a rule for everyone signed in": [
    `match /doors/x { allow read, write: if false; }
    match /doors/{d} { allow create, update: if request.auth != null && request.resource.data.pin == '4821'; }`,
    ["A user can add and change any door and the doors/x document."],
  ],
  "a comment that sets a condition": [
    `// Any signed-in user can read these if they are the author
    match /notes/{a} { allow read: if request.auth != null; allow create: if request.resource.data.userId == request.auth.uid; }
    // Any signed-in user can read these. Do not remove this rule.
    match /posts/{a} { allow read: if request.auth != null; allow create: if request.resource.data.userId == request.auth.uid; }`,
    ["A user can read other people's notes."],
  ],
  // Under {document=**}, in a document of their own, and added while they have none.
  "ways to make oneself an admin": [
    `function role(path) { return get(path).data.role == 'admin'; }
    match /users/{uid}/{document=**} { allow read, write: if request.auth.uid == uid; }
    match /profiles/{uid}/private/{d} { allow read, write: if request.auth.uid == uid; }
    match /accounts/{uid} { allow read: if request.auth.uid == uid; allow create: if request.auth.uid == uid && !('role' in request.resource.data);
      allow update: if request.auth.uid == uid && !request.resource.data.diff(resource.data).changedKeys().hasAny(['role']); }
    match /orders/{o} { allow read: if role(${DOC}/users/$(request.auth.uid)) || role(${DOC}/profiles/$(request.auth.uid)/private/access) || role(${DOC}/accounts/$(request.auth.uid)); }`,
    ["user", "private", "account"].map((n) => `A user can make themselves an admin: they may write role in their own ${n} record.`),
  ],
  "safe ways to keep a list of admins": [
    [
      `request.auth.uid in get(${DOC}/config/access).data.admins`,
      `get(${DOC}/roles/admins).data.uids.hasAny([request.auth.uid])`,
      `get(${DOC}/config/more).data.admins[request.auth.uid] == true`,
      `exists(${DOC}/admins/$(request.auth.token.email))`,
      `get(${DOC}/users/$(request.auth.uid)/private/access).data.admin == true`,
    ].map((test, i) => `match /orders${i}/{o} { allow read, write: if ${test}; }`).join("\n    "),
    [],
  ],
};

const jobs = [
  async () => {
    const dir = demo("firebase");
    const r = await run(dir, ["--yes", "--no-open"]);
    check("finds exactly the planted holes, each with its rule", r.code === 0 && same(risky(r.out), HOLES), r.out);
    const html = existsSync(join(dir, "sentinly/report.html")) ? readFileSync(join(dir, "sentinly/report.html"), "utf8") : "";
    check("the report has the rule and a fix", html.includes("The rule that lets it through, in match /orders/{orderId}") && html.includes("allow read: if resource.data.userId == request.auth.uid || isAdmin();"));
    check("only sentinly.yml and sentinly/ are new", readdirSync(dir).sort().join() === "firebase.json,firestore.rules,sentinly,sentinly.yml,src", readdirSync(dir).join());
  },
  async () => {
    const dir = demo("firebase-safe");
    const first = await run(dir, ["--yes", "--no-open"]);
    check("safe rules come back clean", first.code === 0 && first.out.includes("Nothing looks risky"), first.out);
    check("nothing the rules allow was left untried", !first.out.includes("Nobody got through"), first.out);
    const second = await run(dir, ["--yes", "--no-open"]);
    check("a second run shows nothing changed", second.code === 0, second.out);
    const file = join(dir, "firestore.rules");
    writeFileSync(file, readFileSync(file, "utf8").replace("allow read, delete: if signedIn() && (resource.data.userId == request.auth.uid || isAdmin());", "allow read, delete: if signedIn();"));
    const third = await run(dir, ["check"]);
    check("check fails when a rule is loosened, and says how", third.code === 1 && /orders?/.test(third.out), third.out);
    const doctor = await run(dir, ["doctor"]);
    check("doctor is happy", doctor.code === 0 && doctor.out.includes("Firebase's emulator runs them"), doctor.out);
  },
  ...Object.entries(SHAPES).map(([name, [body, sentences]], i) => async () => {
    const r = await run(project(`shape-${i}`, { "firestore.rules": rules(body) }), ["--yes", "--no-open"]);
    check(name, r.code === 0 && same(risky(r.out), sentences) && !r.out.includes("[hidden]") && !r.out.includes("Nobody got through") && !r.out.includes("Not tested: part of"), r.out);
  }),
  // The other half of a rule staff get through by: one the emulator can answer for, and one nobody could be put in.
  ...[
    ["a half only the emulator can work out", "resource.data.kind == 'open' && hashing.md5(resource.data.code.toUtf8()).toHexString() != 'x'", (out) => risky(out).length === 1 && /^A member can change other people's items when .*kind is open\.$/.test(risky(out)[0]) && !out.includes("Not tested: part of")],
    ...[["an email", "request.auth.token.email.matches('.*@corp[.]com')"], ["a level", "request.auth.token.level > 3"], ["one person", "request.auth.token.email == 'boss@corp.com'"]].map(([what, half]) => [
      `a half that asks for ${what}, which only staff had`, half, (out) => !risky(out).length && out.includes("Not tested: part of the rule on line") && out.includes(half)]),
    ["a half Sentinly can't work out", "resource.data.a * 2 + resource.data.b == 41", (out) => !risky(out).length && /Not tested: part of the rule on line \d+ of firestore\.rules.*resource\.data\.a \* 2 \+ resource\.data\.b == 41/.test(out)],
  ].map(([name, half, right], i) => async () => {
    const body = `function isAdmin() { return get(${DOC}/users/$(request.auth.uid)).data.role == 'admin'; }
    match /users/{uid} { allow read: if request.auth.uid == uid; allow create: if request.auth.uid == uid && request.resource.data.role == 'member'; }
    match /items/{id} {
      allow read: if resource.data.owner == request.auth.uid;
      allow create: if request.resource.data.owner == request.auth.uid;
      allow update: if isAdmin() || (request.auth != null && ${half});
    }`;
    const r = await run(project(`half-${i}`, { "firestore.rules": rules(body) }), ["--yes", "--no-open"]);
    check(name, r.code === 0 && right(r.out), r.out);
  }),
  // The fix, pasted in, on the emulator itself: whoever is in the team can still change it, whoever changed it last.
  ...[
    ["a membership for each team", "teamId", (d) => `exists(${DOC}/memberships/$(request.auth.uid + '_' + ${d}.teamId))`],
    ["a list of teams in the sign-in", "teamId", (d) => `${d}.teamId in request.auth.token.teamIds`],
    ["the project it names", "projectId", (d) => `exists(${DOC}/teams/$(get(${DOC}/projects/$(${d}.projectId)).data.teamId)/members/$(request.auth.uid))`],
  ].map(([name, field, test], i) => async () => {
    const files = (writes) => rules(`match /teams/{t}/members/{m} { allow read: if request.auth.uid == m; }
    match /projects/{p} { allow read: if exists(${DOC}/teams/$(resource.data.teamId)/members/$(request.auth.uid)); }
    match /files/{f} {
      allow read, delete: if ${test("resource.data")};
      ${writes}
    }`);
    const app = { "app.js": `import { addDoc, collection } from "firebase/firestore";\nexport const add = (db, user, ${field}, name) => addDoc(collection(db, "files"), { ${field}, name, updatedBy: user.uid });\n` };
    const hole = files(`allow create, update: if ${test("request.resource.data")} && request.resource.data.updatedBy == request.auth.uid;`);
    const dir = project(`editor-${i}`, { "firestore.rules": hole, ...app });
    const r = await run(dir, ["--yes", "--no-open"]);
    const lock = join(dir, "sentinly/sentinly.lock");
    const found = existsSync(lock) ? JSON.parse(readFileSync(lock, "utf8")).entries : [];
    const line = (e) => /Instead of this line, write: (.*)/.exec(e?.rule?.fix ?? "")?.[1];
    const fix = line(found.find((e) => e.colour === "red"));
    const strict = line(found.find((e) => e.pass === "extras"));
    check(`${name}: finds the takeover beside who changed it last`, risky(r.out).length === 1 && risky(r.out)[0].startsWith("A user can make somebody else's file their own") && Boolean(fix), r.out);
    if (!fix) return;
    const fixed = files(fix);
    const again = await run(project(`editor-${i}-fixed`, { "firestore.rules": fixed, ...app }), ["--yes", "--no-open"]);
    check(`${name}: clean with the fix in it`, again.code === 0 && again.out.includes("Nothing looks risky"), again.out);
    for (const [what, text, want] of [["without it", hole, "200 200 200"], ["with it", fixed, "200 200 403"], ...(strict ? [["with only the app's fields", files(strict), "200 200 403"]] : [])]) {
      const said = await changing(`editor-${i}-${what.replace(/\W+/g, "-")}`, text, field);
      check(`${name}: the last editor, a teammate and another team, ${what}`, said.out.includes(`GOT ${want}`), said.out);
    }
  }),
  async () => {
    // What the app adds has all of these fields. Older records may not.
    const gone = { notes: ["!resource.data.keys().hasAny(['pk'])", "pk=none"], files: ["!resource.data.keys().hasAny(['pk', 'code'])", "code=none,pk=none"], tasks: ["!resource.data.keys().hasAll(['pk', 'code'])", "pk=none"], cards: ["!resource.data.meta.keys().hasAny(['pk'])", "meta.pk=none"], lists: ["!('pk' in resource.data)", "pk=none"] };
    const has = (more) => `allow create: if request.resource.data.owner == request.auth.uid && ${more};`;
    const body = [
      ...Object.entries(gone).map(([name, [test]]) => `match /${name}/{id} { allow get: if resource.data.owner == request.auth.uid || (request.auth != null && ${test});
      ${has("request.resource.data.pk is string && request.resource.data.code is string && request.resource.data.meta.pk is string")} }`),
      `match /safe/{id} { allow get: if (resource.data.keys().hasAny(['pk']) && resource.data.pk == request.auth.uid) || (!resource.data.keys().hasAny(['pk']) && resource.data.owner == request.auth.uid);
      ${has("request.resource.data.pk == request.auth.uid")} }`,
    ].join("\n    ");
    const dir = project("missing", { "firestore.rules": rules(body) });
    const r = await run(dir, ["--yes", "--no-open"]);
    const lock = join(dir, "sentinly/sentinly.lock");
    const open = existsSync(lock) ? JSON.parse(readFileSync(lock, "utf8")).entries.filter((e) => e.op === "get" && e.target === "other" && e.result === "allowed").map((e) => `${e.action} ${e.pass}`) : [];
    check("records without a field a rule asks about are open, and only those", r.code === 0 && same(open.sort(), Object.entries(gone).map(([name, [, when]]) => `GET /${name}/{id} when:${when}`)), `${open.join("\n")}\n${r.out}`);
  },
  async () => {
    const passes = (dir) => {
      const lock = join(dir, "sentinly/sentinly.lock");
      return existsSync(lock) ? JSON.parse(readFileSync(lock, "utf8")).entries.filter((e) => ["removes", "sets", "extras", "half"].includes(e.pass)).map((e) => `${e.colour} ${e.action} ${e.pass} ${e.stuck ?? ""}`.trim()).sort().join("; ") : "no lock file";
    };
    const jobs = demo("firebase-jobs");
    const r = await run(jobs, ["--yes", "--no-open"]);
    check("a protected field its owner can delete is red, and only that", r.code === 0 && same(risky(r.out), ["A user can delete suspended from their own job, though your rules won't let them change it."]), r.out);
    check("fields nobody named and half-empty records are unsure", passes(jobs) === "red PATCH /jobs/{jobId} removes suspended; yellow POST /questions extras; yellow POST /questions half jobId,text", passes(jobs));
    const safe = demo("firebase-jobs-safe");
    const clean = await run(safe, ["--yes", "--no-open"]);
    check("the safe job board has nothing to look at", clean.code === 0 && clean.out.includes("Nothing looks risky") && !clean.out.includes("worth a look") && !clean.out.includes("Not tested: part of") && passes(safe) === "", clean.out);
  },
  async () => {
    // Following somebody's post doesn't make it one's own. Taking others off the list is another matter.
    const [set, was] = ["request.resource.data.followers.toSet()", "resource.data.followers.toSet()"];
    const body = (who) => `match /posts/{p} {
      allow read, delete: if resource.data.owner == request.auth.uid;
      allow create: if request.resource.data.owner == request.auth.uid;
      allow update: if request.resource.data.diff(resource.data).affectedKeys().hasOnly(['followers'])${who};
    }`;
    const app = { "app.js": 'import { addDoc, collection } from "firebase/firestore";\nexport const add = (db, user, title) => addDoc(collection(db, "posts"), { title, owner: user.uid, followers: [] });\n' };
    const me = ` && ${set}.difference(${was}).hasOnly([request.auth.uid]) && ${was}.difference(${set}).hasOnly([request.auth.uid])`;
    const own = await run(project("followers", { "firestore.rules": rules(body(me)), ...app }), ["--yes", "--no-open"]);
    check("adding or removing only oneself isn't taking a record over", own.code === 0 && !risky(own.out).length, own.out);
    const all = await run(project("followers-open", { "firestore.rules": rules(body(` && request.auth != null && ${was}.hasAll(${set})`)), ...app }), ["--yes", "--no-open"]);
    check("taking others off a list is still red", risky(all.out).length === 1 && /change (other people's|another user's) post/.test(risky(all.out)[0]), all.out);
  },
  async () => {
    // A delete sends nothing, so a rule that looks at what's sent never allows one.
    const at = (ask) => rules(`match /items/{id} { allow read, write: if resource.data.owner == request.auth.uid || (request.auth != null && ${ask}); allow create: if request.resource.data.owner == request.auth.uid; }`);
    const sent = await run(project("no-delete", { "firestore.rules": at("request.resource.data.a * 2 + request.resource.data.b == 41") }), ["--yes", "--no-open"]);
    check("a delete Firestore always refuses isn't called untested", sent.out.includes("Not tested: part of the rule") && !/lets somebody [^.]*delete/.test(sent.out), sent.out);
    const long = `(${Array.from({ length: 9 }, (_, i) => `(resource.data.field${i} + ${i})`).join(" * ")}) == (resource.data.c - (resource.data.d + 41))`;
    const there = await run(project("a-delete", { "firestore.rules": at(long) }), ["--yes", "--no-open"]);
    check("one that wasn't tried still is, with the whole condition", /lets somebody [^.]*delete/.test(there.out) && there.out.includes(long), there.out);
  },
  async () => {
    // Sentinly can read these. Firebase can't: there's no such type.
    const dir = project("refused", { "firestore.rules": rules("match /a/{b} { allow read: if resource.data.x is strin; }") });
    const r = await run(dir, ["--yes", "--no-open"]);
    check("passes on what Firebase says is wrong, and leaves nothing", r.code !== 0 && r.out.includes("firestore.rules") | r.out.includes("your rules") && !existsSync(join(dir, "sentinly.yml")), r.out);
  },
  async () => {
    const dir = project("bare", { "firestore.rules": rules("match /a/{b} { allow read: if true; }") });
    const r = await run(dir, ["--yes", "--no-open"], { env: { PATH: temp, Path: temp, JAVA_HOME: "" } });
    check("says to install the Firebase CLI, and starts nothing", r.code !== 0 && r.out.includes("npm install -g firebase-tools") && !existsSync(join(dir, "sentinly.yml")), r.out);
  },
  async () => {
    if (process.platform === "win32") return;
    const r = await run(demo("firebase", "stopped"), ["--yes", "--no-open", "--verbose"], { until: /Starting Firebase's/ });
    check("Ctrl+C stops it", r.code !== 0, r.out);
  },
  async () => {
    if (process.platform === "win32") return;
    // Before the emulator: while the real CLI is asked for its version.
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      const own = join(work, `early-temp-${signal}`);
      mkdirSync(own);
      const child = spawn(process.execPath, [cli, "--yes", "--no-open"], { cwd: demo("firebase", `early-${signal}`), env: { ...process.env, TMPDIR: own }, stdio: "ignore" });
      const over = new Promise((ok) => child.on("close", ok));
      for (let i = 0; i < 400 && !readdirSync(own).some((n) => n.startsWith("sentinly-firebase-")); i++) await new Promise((ok) => setTimeout(ok, 25));
      const made = readdirSync(own).length;
      child.kill(signal);
      await over;
      check(`${signal} in the first seconds leaves no folder`, made > 0 && readdirSync(own).length === 0, readdirSync(own).join());
    }
  },
  async () => {
    if (process.platform === "win32") return;
    const own = join(work, "killed-temp");
    mkdirSync(own);
    const r = await run(demo("firebase", "killed"), ["--yes", "--no-open", "--verbose"], { until: /Starting Firebase's/, signal: "SIGKILL", env: { TMPDIR: own } });
    check("a killed Sentinly ends too", r.code === "SIGKILL", r.out);
  },
];
// The emulators are heavy: three at a time.
let next = 0;
await Promise.all([1, 2, 3].map(async () => { while (next < jobs.length) await jobs[next++](); }));

// What stops the emulator after Ctrl+C or a kill takes its time over it.
await new Promise((ok) => setTimeout(ok, 12_000));
check("no temporary folder is left", ![...readdirSync(temp), ...(existsSync(join(work, "killed-temp")) ? readdirSync(join(work, "killed-temp")) : [])].some((n) => n.startsWith("sentinly-firebase-")), readdirSync(temp).join("\n"));
if (process.platform === "linux") {
  const running = () => readdirSync("/proc").filter((p) => /^\d+$/.test(p)).filter((p) => {
    try {
      return readFileSync(`/proc/${p}/environ`, "utf8").includes(work);
    } catch {
      return false;
    }
  });
  // A busy machine takes longer to clear up. What's really left is there until the end.
  let alive = running();
  for (let i = 0; i < 20 && alive.length; i++) {
    await new Promise((ok) => setTimeout(ok, 1_000));
    alive = running();
  }
  check("no emulator is left running", alive.length === 0, alive.map((p) => readFileSync(`/proc/${p}/cmdline`, "utf8").replaceAll("\0", " ").slice(0, 200)).join("\n"));
}
console.log(failed ? `\n${failed} failed` : "\nAll passed");
process.exitCode = failed ? 1 : 0;
