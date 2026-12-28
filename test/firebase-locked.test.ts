// Locked documents next to a looser rule, two rules on one line, more names for secrets, and stopping early.
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { formatAuto, runAuto } from "../src/commands/auto.js";
import { loadConfig } from "../src/config/load.js";
import { readProject } from "../src/firebase/check.js";
import { isSecretName, withoutSecrets } from "../src/firebase/hidden.js";
import { plainly } from "../src/firebase/plain.js";
import { oneFix } from "../src/firebase/instead.js";
import { groupFindings, together } from "../src/report/findings.js";
import { ruleSentence } from "../src/report/hints.js";
import { partsAbout } from "../src/firebase/guess.js";
import { forgetSecrets, redact } from "../src/secrets.js";
import { FakeEmulator, inRules } from "./fake-emulator.js";
import { tempDir } from "./helpers.js";

vi.mock("../src/firebase/emulator.js", async (load) => ({
  ...(await load<typeof import("../src/firebase/emulator.js")>()),
  findTools: async () => ({ firebase: "firebase", version: "15.0.0" }),
  startEmulator: async (rules: string) => Object.assign(new FakeEmulator(rules), { stop: async () => {} }),
}));

const ADM = "function adm() { return request.auth.token.admin == true; }\n";
async function run(body: string, code: Record<string, string> = {}, ask?: (q: string) => Promise<string>) {
  const dir = tempDir({ "firestore.rules": inRules(body), ...code });
  const o = await runAuto({ cwd: dir, env: {}, ...(ask ? { ask } : { yes: true }) });
  const entries = o.map!.written.lock.entries;
  const findings = groupFindings(entries.filter((e) => e.colour === "red"));
  return { dir, o, entries, found: findings.map((l) => ruleSentence(l)), fixes: findings.map((l) => together(l).rule!.fix), rules: findings.map((l) => l[0]!.rule!), config: loadConfig("sentinly.yml", dir, {}).config };
}

describe("a stricter rule beside a looser one", () => {
  const STRIPE = `${ADM}match /settings/{doc} { allow read: if true;\nallow write: if adm(); }\nmatch /settings/stripe {\nallow read: if adm(); }`;

  it("never makes a locked document public by itself", async () => {
    const asked: string[] = [];
    const { found, fixes, rules, config } = await run(STRIPE, {}, async (q) => (asked.push(q), ""));
    expect(found).toEqual(["Anyone, even signed out, can read any setting and the settings/stripe document."]);
    expect(rules[0]).toMatchObject({ match: "/settings/{doc}", allow: "allow read: if true" });
    expect(fixes[0]).toContain(`Line ${rules[0]!.line + 3} is stricter about /settings/stripe`);
    expect(fixes[0]).toContain("Instead of this line, write: allow read: if doc != 'stripe';");
    expect(config.assumptions?.public["GET /settings/stripe"]).toMatchObject({ public: false, confidence: "low", reason: expect.stringContaining("is stricter about /settings/stripe") });
    // A list of them all has the locked one in it. Any other one by its name is as open as it's meant to be.
    expect(config.assumptions?.public["GET /settings"]).toMatchObject({ public: false, confidence: "low" });
    expect(config.public).toEqual(["GET /settings/{doc}"]);
    expect(asked).toEqual([expect.stringMatching(/^ {2}Anyone can see the settings\/stripe document \(GET \/settings\/stripe\), without signing in, though line \d+ is stricter about it\. On purpose\? /)]);
  });

  it("believes a person who says it's meant", async () => {
    const { found, config } = await run(STRIPE, {}, async () => "y");
    expect(found).toEqual([]);
    expect(config.public).toContain("GET /settings/stripe");
  });

  it("holds against a comment and a name that say it's for everyone", async () => {
    const { found, config } = await run(`${ADM}match /posts/{p} { // Public: anyone may read these.\nallow read: if true; allow write: if adm(); }\nmatch /posts/draft { allow read: if adm(); }`);
    expect(found).toEqual(["Anyone, even signed out, can read any post and the posts/draft document."]);
    expect(config.public).toEqual(["GET /posts/{p}"]);
  });

  it("tries a document whose only rule is if false", async () => {
    const { found, entries, fixes } = await run("match /config/{doc} { allow read: if request.auth != null; }\nmatch /config/billing { allow read, write: if false; }");
    expect(entries.some((e) => e.action === "GET /config/billing" && e.result === "allowed" && e.colour === "red")).toBe(true);
    expect(found.join()).toContain("the config/billing document");
    expect(fixes[0]).toContain("allow read: if request.auth != null && doc != 'billing';");
    // One that nothing else opens is just closed.
    const shut = await run("match /config/billing { allow read, write: if false; } match /notes/{n} { allow read, write: if request.auth.uid == resource.data.uid; allow create: if request.auth.uid == request.resource.data.uid; }");
    expect(shut.entries.filter((e) => e.action.includes("/config/billing")).map((e) => e.result)).not.toContain("allowed");
    expect(shut.found.join()).not.toContain("billing");
  });

  it("covers writing, several documents, deeper ones and every collection at once", async () => {
    const write = await run(`${ADM}match /config/{doc} { allow read: if adm(); allow write: if request.auth != null; }\nmatch /config/billing { allow write: if false; }`);
    expect(write.found.join()).toContain("the config/billing document");
    const two = await run(`${ADM}match /settings/{doc} { allow read: if true; }\nmatch /settings/stripe { allow read: if adm(); }\nmatch /settings/keys { allow get: if false; }\nmatch /settings/theme { allow read: if true; }`);
    expect(two.fixes[0]).toContain("allow read: if !(doc in ['stripe', 'keys']);");
    expect(two.found.join()).not.toContain("theme");
    const deep = await run(`match /users/{uid}/{rest=**} { allow read: if request.auth != null; }\nmatch /users/{uid}/private/{p} { allow read: if request.auth.uid == uid; }`);
    expect(deep.found.join()).toContain("private");
    const group = await run(`${ADM}match /{path=**}/comments/{id} { allow read: if true; }\nmatch /tickets/{t}/comments/{id} { allow read: if adm(); }`);
    expect(group.config.public.join()).not.toContain("tickets");
    expect(group.found).toEqual([expect.stringContaining("can read any comment")]);
  });

  it("only leaves a document out by name where the rule has a name for it", async () => {
    const fix = async (body: string) => (await run(ADM + body)).fixes.join("\n");
    expect(await fix("match /settings/{doc} { allow read: if true; } match /settings/stripe { allow read: if adm(); }")).toContain("Nobody can list the whole collection by this rule then");
    expect(await fix("match /settings/{doc} { allow get: if true; } match /settings/stripe { allow read: if adm(); }")).toMatch(/write: allow get: if doc != 'stripe';$/);
    // {d=**} is a path, and two names at once can't be left out with one test.
    for (const body of ["match /settings/{d=**} { allow read: if true; } match /settings/stripe { allow read: if adm(); }", "match /a/{b}/c/{d} { allow read: if true; } match /a/x/c/y { allow read: if adm(); }"]) {
      expect(await fix(body)).toMatch(/is stricter about \//);
      expect(await fix(body)).not.toContain("!=");
    }
    // The same path in another block.
    expect(await fix("match /settings/{doc} { allow read: if true; }\nmatch /settings/{doc} { allow read: if adm(); }")).toMatch(/Line \d+ is stricter about \/settings\/\{doc\}, .* Take this one out if the stricter one is what you meant\.$/);
  });

  it("keeps what's said about making oneself an admin", async () => {
    const { found, fixes } = await run("match /config/{d} { allow write: if request.auth != null; }\nmatch /config/access { allow write: if false; }\nmatch /orders/{o} { allow read: if request.auth.uid in get(/databases/$(database)/documents/config/access).data.admins; }");
    const at = found.findIndex((f) => f.includes("make themselves an admin"));
    expect(fixes[at]).toMatch(/^Whoever may write in \/config\/access decides who's an admin\./);
    expect(fixes.join()).toContain("allow write: if request.auth != null && d != 'access';");
  });

  it("asks about the locked document, whichever comes last", async () => {
    const asked: string[] = [];
    await run(`${ADM}match /settings/{doc} { allow read: if true; }\nmatch /settings/stripe { allow read: if adm(); }\nmatch /settings/zebra { allow write: if request.auth != null; }`, {}, async (q) => (asked.push(q), ""));
    expect(asked).toEqual([expect.stringContaining("GET /settings/stripe")]);
  });

  it("leaves what's meant alone", async () => {
    // The looser rule is the one written for this very place.
    for (const body of [
      `${ADM}match /settings/{doc} { allow read, write: if adm(); }\nmatch /settings/theme { allow read: if true; }`,
      `${ADM}match /{document=**} { allow read, write: if adm(); }\nmatch /posts/{p} { allow read: if true; }`,
      `match /posts/{p} { allow read: if true; }\nmatch /{document=**} { allow read, write: if false; }`,
      `${ADM}match /posts/{p=**} { allow read, write: if adm(); }\nmatch /posts/{p} { allow read: if true; }`,
      // Two rules in one block add up on purpose.
      `${ADM}match /posts/{p} { allow read: if true; allow read, write: if adm(); }`,
      // And one that's just as open isn't stricter.
      `${ADM}match /settings/{doc} { allow read: if true; allow write: if adm(); }\nmatch /settings/theme { allow read; allow write: if adm(); }`,
    ]) expect([body, (await run(body)).found]).toEqual([body, []]);
  });
});

describe("rules on one line", () => {
  it("are a finding each, with their own rule and fix", async () => {
    const one = await run("match /drafts/{d} { allow read: if true; allow write: if request.auth != null; }");
    const apart = await run("match /drafts/{d} { allow read: if true;\nallow write: if request.auth != null; }");
    expect(one.found).toEqual(["Anyone, even signed out, can read any draft.", "A user can change and delete any draft."]);
    expect(one.found).toEqual(apart.found);
    expect(one.fixes).toEqual(apart.fixes);
    expect(one.rules.map((r) => r.allow)).toEqual(["allow read: if true", "allow write: if request.auth != null"]);
  });

  it("don't share an answer or a guess either", async () => {
    const asked: string[] = [];
    await run("match /ledgers/{d} { allow get: if true; allow list: if request.auth != null || true; allow create: if request.auth != null; }", {}, async (q) => (asked.push(q), ""));
    expect(asked).toHaveLength(2);
    const { config } = await run(`${ADM}match /{document=**} { allow read: if true; } match /posts/{p} { allow write: if adm(); }`);
    expect(config.public).toEqual([]);
  });
});

it("knows more names for a secret", async () => {
  for (const n of `adminPass | userPass | accessCode | inviteCode | admin_pass | db-pass | access-code | invite code | USER_PASS | adminpass | userPwd | doorPin | pass1 | invitationCode | invite_codes | accesscode | passkey | resetCode | verificationCode | gateCode`.split(" | ")) expect([n, isSecretName(n)]).toEqual([n, true]);
  for (const n of `passenger | compass | bypass | passed | passport | postCode | zipCode | countryCode | code | access | invite | pinned | spin | passes | colorCode | invitedBy`.split(" | ")) expect([n, isSecretName(n)]).toEqual([n, false]);
  // They're private to read too, and so are the names known before.
  for (const f of `adminPass accessCode apiKey Email`.split(" ")) expect([f, (await run("match /posts/{d} { allow read: if true; }", { "a.js": `addDoc(collection(db, "posts"), { ${f}: "x" })` })).found]).toEqual([f, ["Anyone, even signed out, can read any post."]]);
  const made = ["AdminP-1", "UserP-22", "Access-333", "Invite-4444"];
  const names = `adminPass userPass accessCode inviteCode`.split(" ");
  for (const place of ["code", "rules"]) {
    const { dir } = place === "code"
      ? await run("match /doors/{d} { allow read, write: if true; }", { "a.js": `addDoc(collection(db, "doors"), { ${names.map((n, i) => `${n}: "${made[i]}"`).join(", ")} })` })
      : await run(`match /doors/{d} { allow read, create: if true; allow update: if ${names.map((n, i) => `request.resource.data.${n} == '${made[i]}'`).join(" && ")}; }`);
    const out = join(dir, "sentinly");
    const all = ["sentinly.lock", "report.html", ...readdirSync(join(out, "runs")).map((n) => join("runs", n))].map((f) => readFileSync(join(out, f), "utf8")).join("\n");
    for (const s of made) expect([place, s, all.includes(s)]).toEqual([place, s, false]);
  }
});

describe.skipIf(process.platform === "win32")("stopping while the Firebase CLI says its version", () => {
  it("nothing of it is left once it has said it", async () => {
    const { findTools } = await vi.importActual<typeof import("../src/firebase/emulator.js")>("../src/firebase/emulator.js");
    const dir = tempDir({ "bin/java": '#!/bin/sh\necho \'openjdk version "21.0.1"\' >&2\n', "bin/firebase": '#!/bin/sh\necho $PPID > "$(dirname "$0")/../group"\necho 15.1.2\n' });
    for (const f of ["java", "firebase"]) chmodSync(join(dir, "bin", f), 0o755);
    expect(await findTools(dir, { PATH: `${join(dir, "bin")}:/usr/bin:/bin` })).toMatchObject({ version: "15.1.2" });
    const group = Number(readFileSync(join(dir, "group"), "utf8"));
    await vi.waitFor(() => expect(() => process.kill(-group, 0)).toThrow(), { timeout: 5_000 });
  });

  let cli = "";
  beforeAll(async () => {
    cli = join(tempDir(), "cli.cjs");
    await build({ entryPoints: ["src/cli.ts"], outfile: cli, bundle: true, platform: "node", format: "cjs", define: { __SENTINLY_VERSION__: '"0"' }, logLevel: "error" });
  });
  it.each([["the CLI's", 1, "SIGTERM"], ["the CLI's", 1, "SIGINT"], ["the emulator's", 2, "SIGTERM"], ["the emulator's", 2, "SIGHUP"]] as const)("%s folder goes even when it was only just made (%i, %s)", async (_, nth, signal) => {
    const dir = tempDir({
      "bin/java": '#!/bin/sh\necho \'openjdk version "21.0.1"\' >&2\n',
      "bin/firebase": '#!/bin/sh\n[ "$1" = --version ] && echo 15.1.2 || sleep 30\n',
      "firestore.rules": inRules("match /a/{b} { allow read: if true; }"),
      // The signal comes right as the folder is there.
      "first.cjs": `const fs = require("node:fs"), make = fs.mkdtempSync; let n = 0;
fs.mkdtempSync = (p, ...o) => { const made = make(p, ...o); if (p.includes("sentinly-firebase-") && ++n === ${nth}) { fs.writeFileSync(${"process.env.SEEN"}, made); process.kill(process.pid, "${signal}"); } return made; };`,
    });
    for (const f of ["java", "firebase"]) chmodSync(join(dir, "bin", f), 0o755);
    const temp = join(dir, "temp");
    mkdirSync(temp);
    const child = spawn(process.execPath, ["--require", join(dir, "first.cjs"), cli, "--yes", "--no-open"], { cwd: dir, env: { ...process.env, PATH: `${join(dir, "bin")}:/usr/bin:/bin`, TMPDIR: temp, SEEN: join(dir, "seen") }, stdio: "ignore" });
    await new Promise((ok) => child.on("close", ok));
    expect(readFileSync(join(dir, "seen"), "utf8")).toContain("sentinly-firebase-");
    await vi.waitFor(() => expect(readdirSync(temp).filter((n) => n.startsWith("sentinly-firebase-"))).toEqual([]), { timeout: 5_000 });
  });
  it.each(["SIGINT", "SIGTERM", "SIGHUP", "SIGKILL"] as const)("%s leaves no folder and no program", async (signal) => {
    const dir = tempDir({ "bin/java": '#!/bin/sh\necho \'openjdk version "21.0.1"\' >&2\n', "bin/firebase": `#!/bin/sh\necho $$ > "${"$"}(dirname "$0")/../asked"\nsleep 30\necho 15.1.2\n`, "firestore.rules": inRules("match /a/{b} { allow read: if true; }") });
    for (const f of ["java", "firebase"]) chmodSync(join(dir, "bin", f), 0o755);
    const temp = join(dir, "temp");
    mkdirSync(temp);
    const child = spawn(process.execPath, [cli, "--yes", "--no-open"], { cwd: dir, env: { ...process.env, PATH: `${join(dir, "bin")}:/usr/bin:/bin`, TMPDIR: temp }, stdio: "ignore" });
    const over = new Promise((ok) => child.on("close", ok));
    const has = () => { try { return readFileSync(join(dir, "asked"), "utf8").trim(); } catch { return ""; } };
    await vi.waitFor(() => expect(has()).not.toBe(""), { timeout: 20_000, interval: 50 });
    const folders = () => readdirSync(temp).filter((n) => n.startsWith("sentinly-firebase-"));
    expect(folders()).toHaveLength(1);
    const from = Date.now();
    child.kill(signal);
    await over;
    // At once, not when the CLI is done.
    expect(Date.now() - from).toBeLessThan(10_000);
    await vi.waitFor(() => expect(folders()).toEqual([]), { timeout: 5_000 });
    await vi.waitFor(() => expect(() => process.kill(Number(has()), 0)).toThrow(), { timeout: 5_000 });
  }, 40_000);
});

/** Everything a run wrote or printed. */
const saidBy = ({ dir, o }: { dir: string; o: Parameters<typeof formatAuto>[0] }) =>
  ["sentinly.yml", "sentinly/sentinly.lock", "sentinly/report.html", ...readdirSync(join(dir, "sentinly/runs")).map((n) => join("sentinly/runs", n))].map((f) => readFileSync(join(dir, f), "utf8")).join("\n") + redact(formatAuto(o));

describe("everyday words beside a secret's name", () => {
  it("what kind of token it is, isn't the token", () => {
    for (const n of "tokenType | token_count | passwordStatus | apiKeyVersion | tokenExpiresAt | hasPassword | is_token_valid | secretKind | keyType | passwordUpdatedAt".split(" | ")) expect([n, isSecretName(n)]).toEqual([n, false]);
    for (const n of "tokenHash | tokenValue | passwordHint | resetToken | accessTokens | typeToken".split(" | ")) expect([n, isSecretName(n)]).toEqual([n, true]);
  });

  it("aren't hidden from the output, and a word that is a password still is where it stands", async () => {
    forgetSecrets();
    const one = await run("match /a/{b} { allow read: if resource.data.tokenType == 'user'; }");
    expect(redact("1 kind of user (user)")).toBe("1 kind of user (user)");
    expect(one.rules[0]?.allow ?? one.entries.find((e) => e.rule)!.rule!.allow).toContain("tokenType == 'user'");
    // The field holds a real secret, and the value is a word every message has in it.
    for (const word of ["user", "record", "Admin", "team_lead", "READ"]) {
      const made = await run(`match /a/{b} { allow read, create: if request.auth != null; allow update: if request.resource.data.password == '${word}'; }`);
      expect(redact(`any ${word} here`)).toBe(`any ${word} here`);
      expect(saidBy(made)).not.toContain(`password == '${word}'`);
      expect(saidBy(made)).toContain("password == '[hidden]'");
      expect(JSON.stringify(made.o.map!.result.tries.map((t) => t.request.body))).not.toContain(`"password":"${word}"`);
    }
    await run("match /a/{b} { allow update: if request.resource.data.credentials.value == 'sunshine'; allow read, create: if true; }").then((r) => expect(saidBy(r)).not.toContain("sunshine"));
    expect(withoutSecrets({ note: "any user", password: "user" }, [{ value: "user", as: "[hidden]" }])).toEqual({ note: "any user", password: "[hidden]" });
    // What isn't a word is hidden everywhere, like before.
    for (const s of ["sunshine7", "abcdefghijklmnop", "correct-horse-battery", "xKqPz"]) {
      await run(`match /a/{b} { allow read: if resource.data.password == '${s}'; }`);
      expect(redact(`it said ${s}`)).toBe("it said [hidden]");
    }
    forgetSecrets();
  });
});

describe("a key in a path", () => {
  // Put together here, so no scanner takes a made-up one in this file for real.
  const KEY = ["sk", "live", "madeup12345678"].join("_");
  const DOC = "/databases/$(database)/documents";
  it.each([
    ["looked up", `match /orders/{o} { allow read, create: if request.auth != null && exists(${DOC}/keys/${KEY}) || request.auth != null; }`],
    ["in a function", `function open() { return request.auth != null || get(${DOC}/keys/${KEY}/uses/$(request.auth.uid)).data.on == true; } match /orders/{o} { allow read, create: if open(); }`],
    ["that names who's staff", `match /keys/{k} { allow write: if request.auth != null; } match /orders/{o} { allow read: if request.auth.uid in get(${DOC}/keys/${KEY}).data.uids; }`],
    ["in a match", `match /keys/${KEY} { allow read, write: if true; }`],
    ["under a name for secrets", `match /orders/{o} { allow read, create: if request.auth != null || exists(${DOC}/apiKeys/${KEY.slice(8)}); }`],
  ])("%s isn't shown", async (_, body) => {
    const made = await run(body);
    const said = saidBy(made);
    expect(made.found.length).toBeGreaterThan(0);
    expect(said).not.toContain(KEY.slice(8));
    expect(said).toContain("[hidden]");
  });
  it("two of them in one collection stay two documents", async () => {
    const other = KEY.replace("madeup", "second");
    for (const [a, b] of [["true", "false"], ["false", "true"], ["true", "true"]]) {
      const made = await run(`match /keys/${KEY} { allow read, write: if ${a}; }\nmatch /keys/${other} { allow read, write: if ${b}; }`);
      const red = new Set(made.entries.filter((e) => e.colour === "red" && e.action.startsWith("GET /keys/[")).map((e) => e.action));
      expect([...red].sort()).toEqual([...(a === "true" ? ["GET /keys/[hidden]"] : []), ...(b === "true" ? ["GET /keys/[hidden-2]"] : [])].sort());
      expect(saidBy(made)).not.toContain(KEY.slice(8));
      expect(saidBy(made)).not.toContain(other.slice(8));
    }
    // Settled as public under those names too.
    const open = await run(`match /keys/${KEY} { allow get: if true; }\nmatch /keys/${other} { allow get: if true; }`);
    expect([...open.config.public!].sort()).toEqual(["GET /keys/[hidden-2]", "GET /keys/[hidden]"]);
    expect(open.found).toEqual([]);
  });
  it("not anywhere else it could turn up", async () => {
    // By its look alone, and without quotes around what's shown for it.
    const { rules } = await run(`match /orders/{o} { allow read, create: if request.auth != null || exists(${DOC}/things/${KEY}) || exists(${DOC}/things/${KEY.replace("madeup", "second")}); }`);
    expect(rules[0]!.allow).toContain("/things/[hidden]) || exists(");
    expect(rules[0]!.allow).toContain("/things/[hidden-2])");
    // In what a stricter rule is said to be about.
    const asked: string[] = [];
    const locked = await run(`${ADM}match /things/{t} { allow read: if true; }\nmatch /things/${KEY} { allow read: if adm(); }`, {}, async (q) => (asked.push(q), ""));
    expect(saidBy(locked)).not.toContain(KEY.slice(8));
    expect(JSON.stringify([asked, locked.fixes, locked.config.assumptions])).not.toContain(KEY.slice(8));
    // In the roles inside one record, and in the name of a kind of user.
    const uid = "request.auth.uid";
    const model = (body: string) => { const { rules: _, ...rest } = readProject(tempDir({ "firestore.rules": inRules(body) }), "firestore.rules").model; return JSON.stringify(rest); };
    expect(model(`match /keys/${KEY}/teams/{t} { allow read: if resource.data.members[${uid}] == 'viewer'; allow update: if resource.data.members[${uid}] == 'owner'; }`)).toMatch(/"innerRoles":\["[^"]*\[hidden\]/);
    expect(model(`match /orders/{o} { allow read: if ${uid} in get(${DOC}/keys/${KEY}).data.uids; }`)).not.toContain('"name":"sk_');
  });
  it("and an ordinary id is", async () => {
    const { rules } = await run(`match /orders/{o} { allow read, create: if request.auth != null || exists(${DOC}/secrets/stripe); }`);
    expect(rules[0]!.allow).toContain("/secrets/stripe)");
  });
});

describe("a comment about reading and about changing", () => {
  it("managing is about reading too, unless another part is", () => {
    expect(partsAbout("Users can manage their own posts", true)).toBe("Users can manage their own posts");
    expect(partsAbout("Anyone can read posts. Admins manage them", true)).toBe("Anyone can read posts.");
    expect(partsAbout("Anyone can read posts. Owners can see and manage drafts", true)).toBe("Anyone can read posts. Owners can see and manage drafts");
  });
  it("what kind of token it is isn't private to read", async () => {
    const write = (f: string) => ({ "a.js": `addDoc(collection(db, "posts"), { ${f}: "x" })` });
    expect((await run("match /posts/{d} { allow read: if true; }", write("tokenType"))).found).toEqual([]);
    expect((await run("match /posts/{d} { allow read: if true; }", write("token"))).found).toHaveLength(1);
  });

  const decided = async (comment: string) => (await run(`// ${comment}\nmatch /posts/{p} { allow read: if true; allow create: if request.resource.data.ownerId == request.auth.uid; allow update: if resource.data.ownerId == request.auth.uid && request.resource.data.ownerId == resource.data.ownerId; }`)).config.assumptions!.public["GET /posts/{p}"]!;
  it.each([
    "Anyone can read posts, users can edit their own posts",
    "Anyone can read posts, and users can edit their own posts",
    "Anyone can read posts and users can edit their own posts.",
    "Anyone can read posts, users edit their own",
    "Anyone can read posts, only the author may change them",
    "Anyone can read posts, signed-in users can add their own",
    "Anyone can read posts - authors can delete theirs",
    "Anyone can read posts, while users can only edit their own",
    "Anyone can read posts, edit only your own",
    "Users can edit their own posts, anyone can read them all",
    "Anyone can read posts, but only members can comment",
    "Anyone can read posts, users can manage their own",
  ])("%s: is public to read", async (comment) => {
    expect(await decided(comment)).toMatchObject({ public: true, confidence: "high" });
  });
  it.each([
    "Users can read their own posts",
    "Anyone can add posts, users can read their own posts",
    "Anyone can read posts, users can only see their own drafts",
    "Anyone can read posts, but users must register first",
    "Anyone can read posts, users must sign up before that",
    "Anyone can read posts, only admins can see hidden ones",
    "Users can edit and read their own posts",
    "Users can manage their own posts",
  ])("%s: isn't settled as public", async (comment) => {
    expect((await decided(comment)).public).toBe(false);
  });
});

describe("a comment with a not in it", () => {
  const notes = (comment: string, name = "notes", read = "request.auth != null") => `// ${comment}\nmatch /${name}/{a} {\nallow read: if ${read};\nallow create: if request.resource.data.userId == request.auth.uid;\n}`;
  const settled = async (body: string, action = "GET /notes") => {
    const asked: string[] = [];
    const { found, config } = await run(body, {}, async (q) => (asked.push(q), ""));
    const a = config.assumptions!;
    const s = a.shared?.[action];
    return { found, asked, yes: s ? s.shared : a.public[action]!.public, confidence: (s ?? a.public[action]!).confidence };
  };
  const NO = [
    "Never shared with everyone",
    "Signed-in users only. Not visible to everyone.",
    "Not every signed-in user can read these",
    "Not everyone signed in should see these",
    "Any signed-in user can create notes but not read other people's",
    "Any signed-in user can add notes but can't see other people's",
    "Any signed-in user may submit a claim, never read somebody else's",
    "Any signed-in user can add notes, but not read other people's",
    "Any signed-in user can add notes but can’t see other people's",
    "Any signed-in user can add notes but cannot view the rest",
    "Any signed-in user can add notes. These aren't shared with everyone.",
    "We don't let every signed-in user read these",
    "Nobody but the owner should see these, not every signed-in user",
    "No reason for every signed-in user to see these",
    "Visible to everyone except new members",
    "Should every signed-in user see these?",
    "Stop every signed-in user from reading these",
    "Every signed-in user should not edit or read these",
    "Not just any signed-in user can read these",
    "Any signed-in user can create notes and read only the ones assigned",
    "Any signed-in user can see the shared ones, the rest stay private",
  ];
  it.each(NO)("%s: stays red and gets asked", async (comment) => {
    expect(await settled(notes(comment))).toEqual({ found: ["A user can read other people's notes."], asked: [expect.stringContaining("Anyone signed in can see any note")], yes: false, confidence: "low" });
    // A name for things put up to be seen doesn't outweigh it, nor does a rule that's open to anyone.
    for (const read of ["request.auth != null", "true"]) expect([read, (await settled(notes(comment, "posts", read), "GET /posts")).yes]).toEqual([read, false]);
  });
  it.each([
    "Any signed-in user can read notes and create new ones",
    "Shared with all users. Only the owner can change it.",
    "Every signed-in user can read these but not change them",
    "Every signed-in user can read these, but can't edit or delete them",
    "Any signed-in user can see these. Nobody can change them.",
    "These never expire. Any signed-in user can read them.",
    "Any signed-in user can read these, no special role needed",
    "Any signed-in user can read these, that's not a mistake",
  ])("%s: is still shared", async (comment) => {
    expect(await settled(notes(comment))).toEqual({ found: [], asked: [], yes: true, confidence: "high" });
  });
  it.each(["Anyone can read these. No account needed.", "Anyone can read these without signing in", "Anyone can read these but not change them"])("%s: is still public", async (comment) => {
    expect(await settled(notes(comment, "posts", "true"), "GET /posts")).toMatchObject({ found: [], yes: true });
  });
});

describe("a fix can be pasted over the line", () => {
  /** What the rules would let each operation do, once the fix is in place of the line. */
  const lines = (fix: string) => fix.split("Instead of this line, write: ")[1] ?? "";
  const STRICT = "match /counters/total { allow write: if false; }";
  it("keeps reading and writing for the rest, and names the stricter rule", async () => {
    for (const strict of [STRICT, `${ADM}match /counters/total { allow write: if adm(); }`]) {
      const { found, fixes } = await run(`match /counters/{d} { allow read, write: if request.auth != null; }\n${strict}`);
      expect(found).toHaveLength(1);
      expect(fixes[0]).toMatch(/^Line \d+ is stricter about \/counters\/total, but /);
      expect(lines(fixes[0]!)).toMatch(/^allow read: if request\.auth != null; allow write: if request\.auth != null && d != 'total'; Everybody this lets in can still read and change the others\. If that isn't meant either, write: allow /);
      expect(fixes[0]!.match(/is stricter about/g)).toHaveLength(1);
      expect(fixes[0]).not.toContain("Nobody can list");
    }
  });
  it("only takes the stricter rule's part out when both are about the same path", async () => {
    const { fixes } = await run(`match /counters/{d} { allow read, write: if request.auth != null; }\nmatch /counters/{d} { allow write: if false; }`);
    expect(fixes[0]).toMatch(/is stricter about \/counters\/\{d\}, .*Instead of this line, write: allow read: if request\.auth != null; Everybody this lets in can still read them\. If that isn't meant either, write: allow read: if false;$/);
  });
  it("makes one of several fixes", () => {
    const now = "allow read, write: if a";
    const [read, write] = ["R. Instead of this line, write: allow read: if r; allow write: if a;", "W. Instead of this line, write: allow read: if a; allow write: if w;"];
    expect(oneFix(now, [read, read])).toBe(read);
    expect(oneFix(now, [read, write])).toBe("R. W. Instead of this line, write: allow read: if r; allow write: if w;");
    const lock = "Line 2 is stricter about /b/x, but. Leave that document out of it. Instead of this line, write: allow read: if a; allow write: if a && d != 'x'; Tail.";
    expect(oneFix(now, [read, lock])).toBe(`${lock} Everybody this lets in can still read the others. If that isn't meant either, write: allow read: if r; allow write: if a && d != 'x';`);
    expect(oneFix(now, [read, write, lock])).toMatch(/ either, write: allow read: if r; allow write: if w;$/);
    // Two stricter rules: the first says it for what both are about. What's taken out stays out.
    const second = "Line 3 is stricter about /b/y. Leave that document out of it. Instead of this line, write: allow read: if a && d != 'y'; allow write: if a && d != 'y';";
    expect(oneFix(now, [lock, second])).toMatch(/Instead of this line, write: allow read: if a && d != 'y'; allow write: if a && d != 'x'; Tail\.$/);
    expect(oneFix(now, ["Line 2 is stricter about /b/{d}. Instead of this line, write: allow read: if a;", write])).toBe("Line 2 is stricter about /b/{d}. Instead of this line, write: allow read: if a;");
    expect(oneFix(now, [write, "Line 2 is stricter about /b/x. Take it out."])).toBe("Line 2 is stricter about /b/x. Take it out.");
    // One that has nothing to paste, and a condition that can't be told apart from what follows it.
    expect(oneFix(now, ["Take it out.", write])).toBe("W. Instead of this line, write: allow read: if a; allow write: if w;");
    expect(oneFix(now, ["Take it out.", "Line 2 is stricter about /b/x. Take it out."])).toBe("Line 2 is stricter about /b/x. Take it out.");
    expect(oneFix("allow read, write: if a == ';'", [read, write])).toBe(read);
    expect(oneFix("allow read, write", ["R. Instead of this line, write: allow read: if r; allow write: if true;", "W. Instead of this line, write: allow read: if true; allow write: if w;"])).toBe("R. W. Instead of this line, write: allow read: if r; allow write: if w;");
  });
  it("covers everything the finding says, without a stricter rule too", async () => {
    const one = await run("match /ledgers/{t} { allow read, write: if true; }");
    expect(one.found).toHaveLength(1);
    expect(lines(one.fixes[0]!)).toBe("allow read: if request.auth != null; allow write: if false;");
    const both = await run("match /ledgers/{t} { allow read, write: if request.auth != null; }");
    expect(both.fixes[0]).toMatch(/^Nothing in a ledger says whose it is, so everybody this lets in can read and write in all of them\. [^:]*Instead of this line, write: allow read, write: if false;$/);
  });
  it("takes a document out of the list too when only opening it is stricter", async () => {
    const { fixes } = await run("match /settings/{doc} { allow read: if true; allow write: if false; }\nmatch /settings/stripe { allow get: if false; }");
    expect(lines(fixes[0]!)).toMatch(/^allow read: if doc != 'stripe'; Nobody can list/);
  });
  it("writes a rule without a condition out in full", async () => {
    const { fixes } = await run("match /ledgers/{d} { allow read, write; }\nmatch /ledgers/x { allow write: if false; }");
    expect(lines(fixes[0]!)).toMatch(/^allow read: if true; allow write: if d != 'x'; /);
  });
  it("leaves what isn't a hole as it was", async () => {
    // Reading is meant, by the comment. Only writing is a hole.
    const { fixes } = await run("// Every signed-in user can read these.\nmatch /ledgers/{t} { allow read, write: if request.auth != null; }");
    expect(lines(fixes[0]!)).toBe("allow read: if request.auth != null; allow write: if false;");
    const staff = await run("match /admins/{uid} { allow read, write: if request.auth != null; }\nmatch /orders/{o} { allow read: if exists(/databases/$(database)/documents/admins/$(request.auth.uid)); }");
    expect(staff.fixes.find((f) => f.includes("nobody may put themselves there"))).toContain("Instead of this line, write: allow read: if request.auth != null; allow write: if ");
  });
});

describe("letting oneself into a team whose collection has no rules", () => {
  const DOC = "/databases/$(database)/documents";
  const member = (t: string) => `${DOC}/teams/$(${t})/members/$(request.auth.uid)`;
  const JOINS = "A user can let themselves into somebody else's team, by adding a member record for themselves.";
  const TASKS = `allow read, write: if exists(${member("t")});`;
  it.each([
    ["nested", `match /teams/{t} { match /members/{m} { allow read, write: if request.auth.uid == m; } match /tasks/{k} { ${TASKS} } }`],
    ["nested, with a role", `match /teams/{t} { match /members/{m} { allow read, create: if request.auth.uid == m; } match /tasks/{k} { allow read: if get(${member("t")}).data.role in ['editor', 'viewer']; } }`],
    ["flat", `match /teams/{t}/members/{m} { allow read, write: if request.auth.uid == m; } match /teams/{t}/tasks/{k} { ${TASKS} }`],
    ["flat, open to anyone signed in", `match /teams/{t}/members/{m} { allow read, write: if request.auth != null; } match /teams/{t}/tasks/{k} { ${TASKS} }`],
    ["with a rule that's always false on the team", `match /teams/{t} { allow read: if false; match /members/{m} { allow read, write: if request.auth.uid == m; } match /tasks/{k} { ${TASKS} } }`],
    ["pending first, and then made a member by oneself", `match /teams/{t} { match /members/{m} { allow read: if request.auth.uid == m; allow create: if request.auth.uid == m && request.resource.data.role == 'pending'; allow update: if request.auth.uid == m; } match /tasks/{k} { allow read: if get(${member("t")}).data.role == 'member'; } }`],
    ["only half of what they write is checked", `match /teams/{t} { allow read: if get(${member("t")}).data.role == 'member'; match /members/{m} { allow create: if request.auth.uid == m && request.resource.data.approved == false; } match /tasks/{k} { allow read: if get(${member("t")}).data.approved == true; } }`],
    ["two levels down", `match /orgs/{o}/teams/{t}/members/{m} { allow read, write: if request.auth.uid == m; } match /orgs/{o}/teams/{t}/tasks/{k} { allow read: if exists(${DOC}/orgs/$(o)/teams/$(t)/members/$(request.auth.uid)); }`],
  ])("%s: is found", async (_, body) => {
    const { found, entries } = await run(body);
    expect(found).toContain(JOINS);
    // Into a team only somebody else is in.
    const t = entries.find((e) => e.pass === "joins" && e.colour === "red")!;
    expect(t.action).toMatch(/^POST .*\/teams\/\{\w+\}\/members$/);
  });
  it("says person for a collection of people", async () => {
    const { found } = await run(`match /clubs/{t}/people/{m} { allow read, write: if request.auth.uid == m; } match /clubs/{t}/plans/{k} { allow read: if exists(${DOC}/clubs/$(t)/people/$(request.auth.uid)); }`);
    expect(found).toEqual(["A user can let themselves into somebody else's club, by adding a person record for themselves."]);
  });
  it("is found when something else about them has to be right too", async () => {
    const { found } = await run(`match /teams/{t} { match /members/{m} { allow read, write: if request.auth.uid == m; } match /tasks/{k} { allow read: if exists(${member("t")}) && request.auth.token.plan == 'pro'; } }`);
    expect(found).toEqual([JOINS.replace("A user", "A user or pro")]);
  });
  it("is found when it can't be seen what being in it opens yet", async () => {
    const { found } = await run(`match /teams/{t} { match /members/{m} { allow read, write: if request.auth.uid == m; } match /tasks/{k} { allow read: if exists(${member("t")}) && request.time > timestamp.date(2199, 1, 1); } }`);
    expect(found).toEqual([JOINS]);
  });
  it.each([
    ["nobody may write there, nested", `match /teams/{t} { match /members/{m} { allow read: if request.auth.uid == m; allow write: if false; } match /tasks/{k} { ${TASKS} } }`],
    ["nobody may write there, flat", `match /teams/{t}/members/{m} { allow read: if request.auth.uid == m; } match /teams/{t}/tasks/{k} { ${TASKS} }`],
    ["people may only ask to be let in", `match /teams/{t} { match /members/{m} { allow read, delete: if request.auth.uid == m; allow create: if request.auth.uid == m && request.resource.data.role == 'pending'; } match /tasks/{k} { allow read: if get(${member("t")}).data.role == 'member'; } }`],
    ["people may only ask, and the team has rules", `match /teams/{t} { allow read: if get(${member("t")}).data.approved == true; match /members/{m} { allow create: if request.auth.uid == m && request.resource.data.approved == false; } match /tasks/{k} { allow read: if get(${member("t")}).data.approved == true; } }`],
    ["members have no rules at all", `match /teams/{t}/tasks/{k} { ${TASKS} }`],
    ["only somebody who's in may add people", `match /teams/{t}/members/{m} { allow read, create: if exists(${member("t")}); } match /teams/{t}/tasks/{k} { ${TASKS} }`],
  ])("%s: stays clean", async (_, body) => {
    expect((await run(body)).found).toEqual([]);
  });
});

describe("a comment only counts as a yes when it's a plain one", () => {
  const settled = async (comment: string, name = "notes", read = "request.auth != null") => {
    const asked: string[] = [];
    const { found, config } = await run(`// ${comment}\nmatch /${name}/{a} {\nallow read: if ${read};\nallow create: if request.resource.data.userId == request.auth.uid;\n}`, {}, async (q) => (asked.push(q), ""));
    const a = config.assumptions!;
    const s = a.shared?.[`GET /${name}`];
    return { found: found.length, asked: asked.length, yes: s ? s.shared : a.public[`GET /${name}`]!.public };
  };
  it.each([
    "Any signed-in user can read these if they are the author",
    "Any signed-in user can read, provided they are on the team",
    "Previously any signed-in user could read these, now it is the owner",
    "Any signed-in user can edit notes, read is for the owner",
    "Any signed-in user can read these as long as they wrote it",
    "Any signed-in user can read these, once they join the team",
    "Any signed-in user can read these when the author agrees",
    "Any signed-in user can read these, on the same team",
    "Any signed-in user can read these. Applies to people on the team.",
    "Any signed-in user can read these. The author decides who.",
    "Any signed-in user can read these. Will change to the owner soon.",
    "Any signed-in user can read published notes",
    "Any signed-in user can read these (author)",
    "Any signed-in user can read these or edit if on the team",
    "Any signed-in user can read these, pending approval",
    "Any signed-in user can read these. Pending approval.",
    "Any signed-in user can read these and share them with their team",
    "Any signed-in user can read these. Edit only if they may see it.",
    "Any signed-in user can read these. Editing will be for the owner soon.",
    "On the team, any signed-in user can read these",
    "Notes are on the team's page, for everyone.",
    "Any signed-in user can read these. Change this to the owner.",
    "Any signed-in user can read these. Remove before launch.",
    "We must stop this. Any signed-in user can read these.",
    "Any signed-in user can read these, change this to the owner",
    "Any signed-in user can read these but change this to the owner",
    "Any signed-in user can read these. Delete this rule.",
    "Any signed-in user can read these. Please tighten.",
    "Any signed-in user can read these. Must be changed.",
    "Any signed-in user can read these. Needs changing.",
    "Any signed-in user can read these - fix",
    "Fix this. Any signed-in user can read these.",
    "Any signed-in user can read these, add a check for the owner",
    "Any signed-in user can read these, update to owners",
    "Any signed-in user can read these. Talk to Sam.",
    "Discuss with Sam. Any signed-in user can read these.",
    "Just for the pilot. Any signed-in user can read these.",
    "Any signed-in user can read these. Owner next.",
    "Change this rule. Any signed-in user can read these.",
    "This is wrong. Any signed-in user can read these.",
    "Temporary. Any signed-in user can read these.",
    "Old rule. Any signed-in user can read these.",
    "Shared with everyone. Replace with a team check.",
    "Any signed-in user can read these, no exceptions except guests",
    "Any signed-in user can read these. We will move them.",
    "Notes are on the front page once approved, for everyone.",
    "Any signed-in user can read these after review",
    "Any signed-in user with a plan can read these",
    "Any signed-in user could read these",
    "Any signed-in user might read these",
    "Every signed-in user on the team can read these",
    "Shared with everyone on the team",
    "Shared with everyone the author picks",
    "Shared with all users in the same company",
    "Was shared with everyone",
    "Shared with everyone for now",
    "Until May any signed-in user can read these",
    "Any signed-in user can edit notes. Reading is for the owner.",
    "Any signed-in user can edit notes. The owner reads them.",
    "Any signed-in user can add one, the author sees it",
    "Any signed-in user can read the title",
    "Ask before any signed-in user can read these",
    "Signed-in users can read these if they are the author",
    "Anyone can read these if they are the author",
    "Everyone can read these, provided they are on the team",
  ])("%s: stays red and gets asked", async (comment) => {
    expect(await settled(comment)).toEqual({ found: 1, asked: 1, yes: false });
    // Neither a name for things put up to be seen nor an open rule turns it into one.
    for (const read of ["request.auth != null", "true"]) expect([read, (await settled(comment, "posts", read)).yes]).toEqual([read, false]);
  });
  it.each([
    "Any signed-in user can read these. Do not remove this rule.",
    "Shared with everyone signed in, but never with guests",
    "Any signed-in user can read these",
    "Any signed-in user can read these.",
    "any logged in user may read these!",
    "Every signed-in user can see all notes",
    "Every signed-in user can read every note.",
    "All signed-in users can view these notes",
    "All authenticated users can read notes",
    "Everyone who's signed in can read them",
    "Anyone signed in can read other people's notes",
    "Any signed-in user can read and edit notes",
    "Any signed-in user can create and read notes",
    "Any signed-in user can create notes and read them all",
    "Any signed-in user can read these, only the owner can change them",
    "Any signed-in user can read these, but edit only their own",
    "Any signed-in user can read these. Only the author may edit.",
    "Any signed-in user can read these, on purpose",
    "Shared with everyone",
    "Shared with everyone.",
    "Notes are shared with all users",
    "These are visible to every signed-in user",
    "Notes: shared with everyone",
    "Read: any signed-in user. Write: the owner.",
    "Readable by any signed-in user, writable by the owner",
    "The notes board. Any signed-in user can read these.",
    "Notes are on the front page, for everyone.",
    "Any signed-in user can read notes, no exceptions",
    "Any signed-in user can read notes, with no exceptions.",
    "Shared with everyone, without exception",
    "Any signed-in user can read these. Please don't change this.",
    "Any signed-in user can read these. Never remove this rule.",
    "Any signed-in user can read these, and add new ones",
    "Any signed-in user can read these and delete their own",
    "Any signed-in user can read these. Users can edit theirs if they are signed in.",
    "Any signed-in user can read these, you must be signed in",
    "Any signed-in user can read other people’s notes",
  ])("%s: is shared", async (comment) => {
    expect(await settled(comment)).toEqual({ found: 0, asked: 0, yes: true });
  });
  it.each(["Anyone can look.", "Public read, owner write", "Publicly readable", "Visitors can browse posts", "What we post. Anyone can read posts."])("%s: is public", async (comment) => {
    expect(await settled(comment, "posts", "true")).toEqual({ found: 0, asked: 0, yes: true });
  });
  it("a not counts for a name too, for reading and for adding", async () => {
    const of = async (comment: string, body: string) => (await run(`// ${comment}\n${body}`)).config.assumptions!;
    // Nobody's, and called what people put up to be seen.
    const posts = "match /posts/{p} { allow read: if request.auth != null; allow write: if request.auth.uid != null; }";
    expect((await of("What we post.", posts)).shared!["GET /posts"]!.shared).toBe(true);
    for (const c of ["Never shared.", "These aren't public.", "Read by the owner", "Shared with everyone the author picks", "Can users see these?", "Should these be visible?"]) expect([c, (await of(c, posts)).shared!["GET /posts"]!.shared]).toEqual([c, false]);
    const letters = "match /newsletter/{m} { allow create: if true; }";
    expect((await of("What people send us.", letters)).public["POST /newsletter"]!.public).toBe(true);
    expect((await of("The contact form: anyone can write to us.", letters)).public["POST /newsletter"]!.public).toBe(true);
    for (const c of ["Not everyone may add one.", "Don't let anyone send these"]) expect([c, (await of(c, letters)).public["POST /newsletter"]!.public]).toEqual([c, false]);
  });
  it("two comments count together", async () => {
    const of = async (above: string, inside: string) => (await run(`// ${above}\nmatch /notes/{a} {\n// ${inside}\nallow read: if request.auth != null;\nallow create: if request.resource.data.userId == request.auth.uid;\n}`)).config.assumptions!.shared!["GET /notes"]!.shared;
    expect(await of("Any signed-in user can read these.", "They never change.")).toBe(true);
    expect(await of("What people jot down.", "Any signed-in user can read these.")).toBe(true);
    expect(await of("Any signed-in user can read these.", "Read by the author until it's published.")).toBe(false);
    expect(await of("Read by the author until it's published.", "Any signed-in user can read these.")).toBe(false);
  });
  it("what stands before a yes counts too, and guests only when they aren't who's asked about", () => {
    const says = (comment: string, signedIn: boolean) => plainly(comment, { reading: true, signedIn, name: "notes" });
    expect(says("For the team. Any signed-in user can read these.", true)).toBe("unsure");
    expect(says("Anyone can read these, but never guests", true)).toBe("yes");
    expect(says("Anyone can read these, but never guests", false)).toBe("unsure");
  });
  it("calls the records what the collection is called", () => {
    const says = (comment: string, name: string) => plainly(comment, { reading: true, signedIn: true, name });
    for (const [thing, name] of [["team notes", "teamNotes"], ["notes", "team_notes"], ["every category", "categories"], ["any box", "boxes"], ["all classes", "classes"], ["a team-note", "team-notes"]]) expect([thing, says(`Any signed-in user can read ${thing}`, name!)]).toEqual([thing, "yes"]);
    expect(says("Any signed-in user can read invoices", "notes")).toBe("unsure");
    // What says nothing about who may read them is neither.
    for (const c of ["The team's notes.", "Blog posts, shown on the home page", "Only signed-in users can read these", "Signing in is needed to read these", "Only the owner can change it."]) expect([c, says(c, "notes")]).toEqual([c, undefined]);
    // For adding one it's the other way round.
    const adding = (comment: string) => plainly(comment, { reading: false, signedIn: true, name: "notes" });
    expect(adding("Any signed-in user can add notes but not read other people's")).toBe("yes");
    expect(adding("Any signed-in user can add notes if they are on the team")).toBe("unsure");
    expect(adding("Read: any signed-in user.")).toBe(undefined);
  });
});

describe("a closed document beside a looser rule that asks for something", () => {
  const LOCK = "match /doors/x { allow read, write: if false; }\n";
  const pin = "request.resource.data.pin == '4821'";
  it.each([
    [`allow update: if request.auth != null && ${pin};`, "A user can change any door and the doors/x document."],
    [`allow write: if request.auth != null && ${pin};`, "A user can add and change any door and the doors/x document."],
    [`allow create: if request.auth != null && ${pin};`, "A user can add a doors/x document."],
    ["allow create: if request.auth != null;", "A user can add a doors/x document."],
    ["allow update: if request.resource.data.pin == resource.data.pin;", "Anyone, even signed out, can change any door and the doors/x document when pin is one they know."],
  ])("%s names everything it opens", async (rule, sentence) => {
    const { found, fixes } = await run(`${LOCK}match /doors/{d} { ${rule} }`);
    expect(found).toEqual([sentence]);
    expect(fixes[0]).toContain("d != 'x'");
  });
  it("blames no rule for making a document that isn't closed", async () => {
    const { entries } = await run("match /doors/x { allow create: if request.auth != null; }");
    expect(entries.filter((e) => e.result === "allowed" && e.pass === "main").map((e) => [e.target, e.rule])).toEqual([["own", undefined]]);
  });
  it("leaves one that isn't closed alone, and one only staff may make", async () => {
    expect((await run("match /doors/x { allow create: if request.auth != null; }")).found).toEqual([]);
    expect((await run(`${ADM}match /doors/x { allow create: if adm(); }\nmatch /doors/{d} { allow create: if adm(); }`)).found).toEqual([]);
  });
});
