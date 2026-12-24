// Locked documents next to a looser rule, two rules on one line, more names for secrets, and stopping early.
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { runAuto } from "../src/commands/auto.js";
import { loadConfig } from "../src/config/load.js";
import { isSecretName } from "../src/firebase/hidden.js";
import { groupFindings, together } from "../src/report/findings.js";
import { ruleSentence } from "../src/report/hints.js";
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
  for (const n of ["adminPass", "userPass", "accessCode", "inviteCode", "admin_pass", "db-pass", "access-code", "invite code", "USER_PASS", "adminpass", "userPwd", "doorPin", "pass1", "invitationCode", "invite_codes", "accesscode", "passkey", "resetCode", "verificationCode", "gateCode"]) expect([n, isSecretName(n)]).toEqual([n, true]);
  for (const n of ["passenger", "compass", "bypass", "passed", "passport", "postCode", "zipCode", "countryCode", "code", "access", "invite", "pinned", "spin", "passes", "colorCode", "invitedBy"]) expect([n, isSecretName(n)]).toEqual([n, false]);
  // They're private to read too, and so are the names known before.
  for (const f of ["adminPass", "accessCode", "apiKey", "Email"]) expect([f, (await run("match /posts/{d} { allow read: if true; }", { "a.js": `addDoc(collection(db, "posts"), { ${f}: "x" })` })).found]).toEqual([f, ["Anyone, even signed out, can read any post."]]);
  const made = ["AdminP-1", "UserP-22", "Access-333", "Invite-4444"];
  const names = ["adminPass", "userPass", "accessCode", "inviteCode"];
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
