// The draft: what it says, how it hides what nobody should see, and steps that are the run's own.
// e2e/contribute-checks.mjs drafts follows the steps on real apps.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { draftBoxes, draftText, isHarmless, makeDraft, whatsWrong } from "../src/contribute/draft.js";
import type { Finding } from "../src/contribute/prove.js";
import { installFor, placesIn, sayMark } from "../src/contribute/report.js";
import { apiSteps, idPath, jobSteps, readable, ruleSteps, shownAnswer, stepsToText } from "../src/contribute/steps.js";
import type { Shown } from "../src/firebase/backend.js";
import type { LockEntry } from "../src/lock/entries.js";
import type { RunResult } from "../src/run/engine.js";
import type { Try } from "../src/run/results.js";
import { entry } from "./clone.js";
import { tempDir } from "./helpers.js";

const finding = (...over: Array<Partial<LockEntry>>): Finding => {
  const entries = over.map(entry);
  return { n: 1, sentence: "", hint: "Check the owner. Set can_access_others in sentinly.yml.", action: entries[0]!.action, entries };
};
const config = {
  version: 1,
  app: { url: "http://localhost:3000/api" },
  start: { command: "npm start", folder: "server" },
  roles: ["user"],
  resources: { teams: { create: "POST /teams", body: { name: "{marker}" }, id_field: "id", routes: ["GET /teams/{id}"] }, notes: { create: "POST /teams/{team_id}/notes", parent: "teams", body: { text: "{marker}" }, id_field: "id", routes: ["GET /teams/{team_id}/notes/{id}", "DELETE /teams/{team_id}/notes/{id}"] } },
  auth: { type: "token", login: "POST /login", body: { email: "{email}", password: "{password}" }, encoding: "json", token_field: "data.access-token", header: "Authorization", scheme: "Bearer" },
  accounts: { method: "signup", signup: "POST /signup", signup_body: { email: "{email}", password: "{password}", name: "it's me" }, user_id_field: "id", role_bodies: {} },
};
const action = "DELETE /teams/{team_id}/notes/{id}";
const found: Try = { action, pass: "main", role: "user", caller: "user 1", target: "other", targetOwner: "user 2", request: { method: "DELETE", path: "/teams/41/notes/7" }, status: 200, result: "allowed", fields: [], leaks: [], answer: '{"ok":true}', readBack: "gone" };
const result = {
  accounts: [{ label: "user 1", role: "user", tenant: 1, userId: 11 }, { label: "user 2", role: "user", tenant: 1, userId: 12 }],
  actions: [action, "GET /teams/{team_id}/notes/{id}"],
  records: [{ resource: "teams", id: 41, owner: "user 2", parentIds: [], copy: false }, { resource: "notes", id: 7, owner: "user 2", parentIds: [41], copy: false }],
  tries: [{ ...found, action: "POST /teams/{team_id}/notes", request: { method: "POST", path: "/teams/41/notes" }, answer: '{"note":{"id":7}}' }],
} as unknown as RunResult;
const stepsFor = (over: { config?: object; found?: Try | undefined; entry?: Partial<LockEntry>; result?: Partial<RunResult> } = {}) =>
  apiSteps({ config: stringify({ ...config, ...over.config }), result: { ...result, ...over.result }, entry: entry({ action, ...over.entry }), found: "found" in over ? over.found : found, install: ["npm ci"] });
const code = (s: ReturnType<typeof stepsFor>) => s.lines.map((l) => l.code ?? "").join("\n");

describe("the steps", () => {
  it("make what a record is under first, as its owner, and read it back after a write", () => {
    const steps = stepsFor();
    expect(steps.whole).toBe(true);
    const all = code(steps);
    expect(all).toContain("npm ci\ncd server\nnpm start");
    expect(steps.lines[0]!.say).toBe("Start the app, with an empty database. Here it's at http://localhost:3000/api. Installing the packages and starting the app runs the project's own code on your computer, outside Docker. Only do that if you trust it.");
    expect(stepsToText(steps).match(/outside Docker/g)).toHaveLength(1);
    const order = ["TEAM_OF_USER_2=$(curl", 'NOTE_OF_USER_2=$(curl -s -X POST "$APP/teams/$TEAM_OF_USER_2/notes" -H "$USER_2"', '-X DELETE "$APP/teams/$TEAM_OF_USER_2/notes/$NOTE_OF_USER_2" -H "$USER_1"', '"$APP/teams/$TEAM_OF_USER_2/notes/$NOTE_OF_USER_2" -H "$USER_2"'].map((c) => all.indexOf(c));
    expect(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1]!))).toBe(true);
    // Where the answer has its id, and the token, however deep.
    expect(all).toContain('JSON.parse(require("fs").readFileSync(0)).note.id');
    expect(all).toContain('.data["access-token"]');
    expect(all).toContain("it'\\''s me");
  });

  it("work a day out when they're followed, as one that's written down goes by", () => {
    const resources = { trips: { create: "POST /trips", body: { date: "{in_25_days}", at: "{in_25_days}T10:00:00Z", note: "it's {marker}" }, id_field: "id", routes: ["PATCH /trips/{id}"] } };
    const edit = { ...found, action: "PATCH /trips/{id}", request: { method: "PATCH", path: "/trips/7", body: { date: "2027-03-26", note: "x" } } };
    const steps = stepsFor({ config: { resources }, entry: { action: "PATCH /trips/{id}" }, found: edit, result: { startedAt: "2027-03-01T09:00:00.000Z", actions: [], records: [{ resource: "trips", id: 7, owner: "user 2", parentIds: [], copy: false }], tries: [{ ...edit, action: "POST /trips", answer: '{"id":7}' }] } });
    const all = code(steps);
    expect(all.match(/IN_25_DAYS=\$\(node/g)).toHaveLength(1);
    expect(all).not.toMatch(/in_25_days|2027-03/);
    // The shell makes JSON of it, with the day it is then.
    const sent = [...all.matchAll(/ -d ('(?:[^']|'"[^"]*"'|'\\'')*')/g)].map((m) => m[1]!).filter((d) => d.includes("IN_25_DAYS"));
    const day = all.split("\n").find((l) => l.startsWith("IN_25_DAYS="))!;
    const said = sent.map((d) => JSON.parse(spawnSync("sh", ["-c", `${day}\nprintf %s ${d}`], { encoding: "utf8" }).stdout));
    const then = new Date(Date.now() + 25 * 864e5).toISOString().slice(0, 10);
    expect(said).toEqual([{ date: then, at: `${then}T10:00:00Z`, note: expect.stringContaining("it's hello") }, { date: then, note: "x" }]);
  });

  it("warn where they run the project's code: for an app and for functions, and not for rules alone", () => {
    const warned = (s: ReturnType<typeof apiSteps>) => s.lines.map((l) => /runs the project's own code on your computer, outside Docker\. Only do that if you trust it\.$/.test(l.say));
    expect(warned(stepsFor())).toEqual([true, false, false, false, false, false]);
    expect(warned(stepsFor({ found: undefined }))[0]).toBe(true);
    const doc = { path: "notes/u-1", fields: {}, write: {} };
    const job = (install: string[]) => jobSteps({ run: "tidy", bad: doc, needs: [], good: doc, error: "x" } as unknown as Shown, "firestore.rules", install);
    expect(warned(job(["npm ci"]))[0]).toBe(true);
    expect([job(["npm ci"]).lines[0]!.say, job([]).lines[0]!.say]).toEqual([expect.stringContaining("Installing the packages, and running a function further down, runs"), expect.stringMatching(/8080\. Running a function further down runs/)]);
    // The emulator is Firebase's own, and rules are only read.
    expect(warned(ruleSteps({ entry: entry({ action: "GET /notes/{id}", op: "get" }), found: undefined }, "firestore.rules"))).toEqual([false, false]);
  });

  it("use a cookie jar when that's how the app signs people in, and an account's own id", () => {
    const auth = { type: "cookie", login: "POST /login", body: { email: "{email}" }, encoding: "form" };
    const steps = stepsFor({ config: { auth }, entry: { action: "GET /users/{id}" }, found: { ...found, action: "GET /users/{id}", request: { method: "GET", path: "/users/12" } }, result: { records: [] } });
    expect(steps.whole).toBe(true);
    expect(code(steps)).toMatch(/--data-urlencode 'email=user1@example.com'/);
    expect(code(steps)).toMatch(/USER_2_ID=\$\(curl .*signup/);
    expect(code(steps)).toMatch(/"\$APP\/users\/\$USER_2_ID" -b user-1\.txt/);
  });

  it("are in words where commands can't do it, and say so", () => {
    const admin = stepsFor({ entry: { role: "admin" }, found: { ...found, role: "admin", caller: "admin 1" }, result: { accounts: [...result.accounts, { label: "admin 1", role: "admin", tenant: 1 }] } });
    expect(admin.whole).toBe(false);
    expect(stepsToText(admin)).toMatch(/admin 1 can't come from the sign-up form, so set the role in the database/);
    const token = stepsFor({ entry: { role: "broken_token", pass: "broken_token:expired" }, found: { ...found, role: "broken_token", caller: "user 1 (expired)" } });
    expect(stepsToText(token)).toMatch(/with a sign-in token that was changed \(expired\)/);
    expect(stepsFor({ found: undefined }).whole).toBe(false);
    expect(stepsFor({ result: { records: [] } }).whole).toBe(false);
  });

  it("say who the first admin is and that it makes the accounts, when nobody can sign up alone", () => {
    const said = (first_admin: object) => {
      const steps = stepsFor({ config: { accounts: { ...config.accounts, first_admin } } });
      expect(steps.whole).toBe(false);
      return stepsToText(steps);
    };
    const made = said({ create: "POST /setup", body: { email: "{email}", password: "{password}" } });
    expect(made).toMatch(/Make the app's first account with POST \/setup\. It's the admin\./);
    expect(made).toMatch(/As that admin, make these accounts with POST \/signup, and sign in as each: user 2, user 1|As that admin, make these accounts with POST \/signup, and sign in as each: user 1, user 2/);
    expect(said({ settings: { ADMIN_NAME: "{username}", ADMIN_PASSWORD: "{password}" } })).toMatch(/Start the app with ADMIN_NAME and ADMIN_PASSWORD set\. It makes its first admin from those\./);
    const builtIn = said({ built_in: { name: "boss", password: "builtin-pass" } });
    expect(builtIn).toMatch(/Sign in as the admin the app comes with\./);
    expect(builtIn).not.toContain("builtin-pass");
  });

  it("say how to get a sign-in link, for an app with no passwords", () => {
    const auth = { type: "cookie", login: "POST /verify", body: { token: "{link_token}" }, encoding: "json", link: { send: "POST /magic", body: { email: "{email}" } } };
    const steps = stepsFor({ config: { auth } });
    expect(steps.whole).toBe(false);
    expect(stepsToText(steps)).toMatch(/Ask for one with POST \/magic, then open the link the app prints\. Opening it sends POST \/verify\./);
  });

  it("send only what everybody sends, and the field that stuck", () => {
    const me = { ...found, action: "PATCH /me", target: "own", caller: "user 1", pass: "extra_fields", request: { method: "PATCH", path: "/me", body: { name: "sn-mark-ab12cd-user-1", role: "admin", plan: "pro" } }, stuck: ["role"] };
    delete (me as Partial<Try>).targetOwner;
    const steps = stepsFor({ entry: { action: "PATCH /me", target: "own", pass: "extra_fields", stuck: ["role"] }, found: me, result: { actions: ["PATCH /me", "GET /me"], tries: [{ ...me, pass: "main", request: { ...me.request, body: { name: "x" } } }] } });
    expect(code(steps)).toContain(`-d '{"name":"hello from user 1","role":"admin"}'`);
    // Before, and after.
    expect(code(steps).match(/"\$APP\/me" -H "\$USER_1"$/gm)).toHaveLength(2);
  });

  it("can't be made to run something by what's in the app", () => {
    const evil = "x'; touch /tmp/no; '$(touch /tmp/no)`touch /tmp/no`";
    const steps = stepsFor({ found: { ...found, request: { method: "PUT", path: "/teams/41/notes/7?q=%24(touch)%60a%60", body: { text: evil } } } });
    expect(code(steps)).toContain(`-d '{"text":"x'\\''; touch /tmp/no; '\\''$(touch /tmp/no)\`touch /tmp/no\`"}'`);
    expect(code(steps)).toContain(`'?q=$(touch)%60a%60'`);
  });

  // In a real shell, with a curl that only writes down what it was asked.
  it.each([
    ["$( )", "$(touch$IFS.pwned)"],
    ["backticks", "`touch\t.pwned`"],
    [";", ";touch .pwned;"],
    ["a double quote", '";touch .pwned;"'],
    ["a single quote", "';touch .pwned;'"],
    ["a line break", "\ntouch .pwned\n"],
    ["a backslash", "\\\";touch .pwned;\\"],
  ])("run nothing of the app's own, wherever it has %s", (_, evil) => {
    const auth = { ...config.auth, login: `POST /api/${evil}/login`, header: `X-${evil}`, scheme: evil, token_field: `data.${evil}` };
    const accounts = { ...config.accounts, signup: `POST /api/${evil}/signup`, user_id_field: evil };
    const app = { url: `http://localhost:3000/${evil}` };
    const resources = { ...config.resources, teams: { ...config.resources.teams, create: `POST /${evil}/teams` } };
    const attack = { ...found, request: { method: "DELETE", path: `/teams/41/notes/7/${encodeURIComponent(evil).replace(/%24|%28|%29|%3B/g, decodeURIComponent)}?q=${encodeURIComponent(evil)}`, headers: { [evil]: evil }, body: { [evil]: evil } } };
    const steps = stepsFor({ config: { auth, accounts, app, resources, start: { command: "npm start", folder: evil } }, found: attack });
    expect(steps.whole).toBe(true);
    const dir = tempDir({ "bin/curl": '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "$a" >> "$OUT"; done\necho \'{"id":1,"note":{"id":7}}\'\n' });
    chmodSync(join(dir, "bin/curl"), 0o755);
    const env = { ...process.env, PATH: `${dir}/bin:${process.env.PATH}`, OUT: join(dir, "asked") };
    const commands = steps.lines.map((l) => (l.start ? `npm() { :; }\nmkdir -p sub\n${l.code}` : l.code)).join("\n");
    for (const shell of ["bash", "sh"]) spawnSync(shell, ["-c", commands], { cwd: dir, env, encoding: "utf8" });
    expect(existsSync(join(dir, ".pwned"))).toBe(false);
    // It went out as text instead.
    const asked = readFileSync(join(dir, "asked"), "utf8");
    expect(asked).toContain("/login");
    if (evil.startsWith("$")) expect(asked).toContain(`http://localhost:3000/${evil}/api/${evil}/login`);
  });
});

describe("the steps for security rules", () => {
  it("run nothing that's in the name of a collection or document", () => {
    const sent = { method: "GET", path: "/v1/projects/demo/databases/(default)/documents/notes/$(touch .pwned)`touch .pwned`", docs: [], as: { uid: "u-1", claims: {} } };
    const steps = ruleSteps({ entry: entry({ action: "GET /notes/{id}", op: "get" }), found: { ...found, sent } }, "firestore.rules");
    expect(code(steps)).toContain(`"$DB"'/notes/$(touch .pwned)\`touch .pwned\`' -H "Authorization: Bearer $USER_TOKEN"`);
  });
});

describe("what a draft shows of an answer", () => {
  it("has no passwords, tokens or marks of Sentinly's in it", () => {
    const jwt = ["eyJhbGciOiJub25lIn0", "eyJzdWIiOiJtYWRlLXVwIn0", "x"].join(".");
    const kept = (name: string) => ({ [name]: "made-up" });
    const text = shownAnswer(JSON.stringify({ id: 1, ...kept("password"), user: { ...kept("token"), email: "sentinly-user-2-ab12cd@example.com" }, link: `/x?t=${jwt}`, text: "sn-mark-ab12cd-user-2-w3" }));
    expect(text).not.toMatch(/made-up|eyJ|sn-mark|sentinly/);
    expect(text).toContain('"text": "hello from user 2"');
    expect(shownAnswer('{"password_hash":"cut-off-made-up')).not.toContain("made-up");
    expect(shownAnswer("y".repeat(5000)).length).toBeLessThan(1300);
    expect(readable("sn-mark-ab12cd-anonymous")).toBe("hello");
  });
  it("finds the id where a run does", () => {
    expect(idPath('{"id":1}', "id", ["notes"])).toEqual(["id"]);
    expect(idPath('{"note":{"id":1}}', "id", ["notes"])).toEqual(["note", "id"]);
    expect(idPath("not json", "data.id", [])).toEqual(["data", "id"]);
  });
});

describe("a draft", () => {
  const draft = (f: Finding, over: Partial<Parameters<typeof makeDraft>[0]> = {}) => makeDraft({ finding: f, found, steps: stepsFor(), place: { file: "server/notes.js", line: 12 }, commit: "a".repeat(40), changed: false, version: "9.9.9", roles: ["user"], sure: "hole", ...over });

  it("has five parts and the credit line", () => {
    const text = draftText(draft(finding({ action })));
    expect(text.startsWith("Any signed-in user can delete another user's note, with DELETE /teams/{team_id}/notes/{id}.")).toBe(true);
    expect([...text.matchAll(/^## (.*)$/gm)].map((m) => m[1])).toEqual(["Steps to see it", "The request and the answer", "Why it matters", "Suggested fix"]);
    expect(text).toContain("Reading it again as its owner, it's gone.");
    expect(text).toContain("The ids are numbers that count up");
    expect(text).toContain("The route is in `server/notes.js` line 12.");
    // What's for somebody's own settings file is no use to a maintainer.
    expect(text).not.toMatch(/sentinly\.yml/);
    expect(text.trimEnd().endsWith("Found with Sentinly 9.9.9, on commit aaaaaaaaaaaa.")).toBe(true);
  });

  it("says so when there was no answer, and what became of the record", () => {
    const { status: _s, answer: _a, ...silent } = found;
    const { status: _t, ...e } = entry({ action });
    const { proof } = draft({ ...finding({ action }), entries: [e] }, { found: silent });
    expect(proof).toContain("There was no answer. Reading it again as its owner, it's gone.");
    expect(proof).not.toContain("The answer was");
  });

  it("fits GitHub's four boxes, with nothing left out", () => {
    const d = draft(finding({ action }));
    const boxes = draftBoxes(d);
    expect(boxes.map((b) => b.box)).toEqual(["Summary", "Details", "Proof of concept", "Impact"]);
    const all = boxes.map((b) => b.text).join("\n");
    for (const part of [d.wrong, d.fix, d.matters, d.credit, d.proof]) expect(all).toContain(part);
  });

  it("says what's wrong in one sentence, whatever it is", () => {
    const say = (f: Finding, roles = ["user"]) => whatsWrong(f, roles);
    expect(say(finding({ role: "anonymous" }))).toBe("Anyone, without signing in, can read another user's note, with GET /notes/{id}.");
    expect(say(finding({ role: "guest", target: "other:admin" }), ["guest", "admin"])).toBe("Any guest can read an admin's note, with GET /notes/{id}.");
    expect(say(finding({ action: "PATCH /me", target: "own", stuck: ["role"] }))).toBe("Any signed-in user can set `role` by adding it to PATCH /me.");
    expect(say(finding({ action: "POST /notes/{id}/archive" }))).toBe('Any signed-in user can use "archive" on another user\'s note, with POST /notes/{id}/archive.');
    expect(say(finding({ action: "GET /users", target: "none", leaks: ["user 2"], theirs: [{ of: "user 2", field: "items.email" }] }))).toBe("Any signed-in user gets other users' email from GET /users.");
    expect(say(finding({ role: "broken_token", pass: "broken_token:expired" }))).toMatch(/accepts a sign-in token that was changed \(expired\)/);
  });

  it("only calls the smaller things harmless when it knows them", () => {
    const yellow = (why: string) => [entry({ colour: "yellow", why })];
    expect(isHarmless(yellow("cacheable; guessable ids"))).toBe(true);
    expect(isHarmless(yellow("cacheable; private field: password_hash"))).toBe(false);
    expect(isHarmless(yellow("unsure: the rule accepts fields nobody named"))).toBe(false);
  });
});

describe("around the draft", () => {
  it("finds the line a route is on, and not when it's written twice", () => {
    const place = placesIn(tempDir({ "server/package.json": "{}", "server/app.js": 'const express = require("express");\nconst app = express();\napp.get("/notes/:id", h);\napp.get("/twice", h);\n', "server/more.js": 'const app = require("express")();\napp.get("/twice", h);\n' }), "server");
    expect(place("GET /notes/{note_id}")).toEqual({ file: "server/app.js", line: 3 });
    expect(place("GET /twice")).toBeUndefined();
    expect(place("GET /none")).toBeUndefined();
  });
  it("says how to install the way a person would", () => {
    expect(installFor([{ folder: ".", what: "packages", tries: ["npm ci --no-audit --no-fund"] }, { folder: "apps/web", what: "build", tries: ["npm run build"] }])).toEqual(["npm ci", "(cd apps/web && npm run build)"]);
  });
  it("puts the mark in a few words", () => {
    const r = { number: 98, title: "", url: "", pull: false, open: true };
    expect(sayMark({ state: "reported", reports: [r] })).toEqual(["already in #98", "skipped"]);
    expect(sayMark({ state: "reported", reports: [{ ...r, open: false }] })[0]).toBe("already in #98 (closed)");
    expect(sayMark({ state: "related", reports: [r] })).toEqual(["related to #98", "read it before you report"]);
    expect(sayMark({ state: "none", reports: [] })).toEqual(["no match found", "draft ready"]);
    expect(sayMark({ state: "unchecked", reports: [] })[0]).toBe("duplicates not checked");
  });
});
