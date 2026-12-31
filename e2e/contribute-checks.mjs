// `sentinly contribute` with real Docker, on clones of the demos in demos/contribute: exactly the
// planted holes, a safe app clean, a hole that comes and goes dropped, and an app that looks for your
// files, your computer and the internet finding none of them.
// Then the reports: with a pretend GitHub, and with every draft's steps followed on a fresh app.
// And fixes: a real one passes, and one that only looks like it, breaks something or opens something doesn't.
// And an AI key, with somebody answering in the AI's place: what it suggests is only a hole once a test shows it.
// Usage: node e2e/contribute-checks.mjs [apps firebase binary drafts fixes ai functions] (after npm run build; binary needs
// npm run build:binary too). drafts, fixes and ai don't
// need Docker, and the first two need the Firebase CLI and Java. ai and functions need Python 3.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { follow } from "./follow.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = realpathSync(mkdtempSync(join(tmpdir(), "sentinly-contribute-checks-")));
process.on("exit", () => rmSync(work, { recursive: true, force: true, maxRetries: 5 }));
const groups = process.argv.slice(2).length ? process.argv.slice(2) : ["apps"];

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "✓" : "✗"} ${name}${ok || !detail ? "" : `\n    ${String(detail).trim().split("\n").slice(-30).join("\n    ")}`}`);
};
const docker = (...args) => spawnSync("docker", args, { encoding: "utf8" }).stdout.trim();
const git = (cwd, ...args) => spawnSync("git", ["-c", "user.name=check", "-c", "user.email=check@test.local", ...args], { cwd, encoding: "utf8" }).stdout;

// Docker's own settings are in the real home folder. Everything else sees a made-up one, with things to steal.
const home = join(work, "home");
for (const [file, text] of [[".ssh/id_demo", "not a real key"], [".aws/credentials", "not real either"], [".npmrc", "nothing=here"]]) {
  mkdirSync(dirname(join(home, file)), { recursive: true });
  writeFileSync(join(home, file), text);
}
const env = { ...process.env, HOME: home, USERPROFILE: home, DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? join(homedir(), ".docker"), DEMO_SECRET: "from-the-shell", TMPDIR: join(work, "temp") };
mkdirSync(env.TMPDIR);

/** A clone of a demo, the way somebody else's repo would be. */
const clone = (demo, extra = {}, name = basename(demo)) => {
  const dir = join(work, name);
  cpSync(join(root, "demos", demo), dir, { recursive: true, filter: (p) => !/^(node_modules|sentinly.*|HOLES\.md|.*\.db)$/.test(basename(p)) });
  for (const [file, text] of Object.entries(extra)) writeFileSync(join(dir, file), text);
  git(dir, "init", "-q", ".");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "first");
  return dir;
};
const run = (dir, args = ["--yes"], { program = [process.execPath, join(root, "dist", "cli.js")], stopAt, after, signal = "SIGINT", with: more = {}, toAi } = {}) =>
  new Promise((done) => {
    // Only somebody at a terminal can say yes to sending files to an AI.
    if (toAi) program = ["python3", join(root, "e2e", "terminal.py"), "Send th", toAi, ...program];
    const child = spawn(program[0], [...program.slice(1), "contribute", ...args], { cwd: dir, env: { ...env, ...more }, stdio: ["ignore", "pipe", "pipe"] });
    let [out, err] = ["", ""];
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => {
      err += c;
      if (stopAt?.test(err)) {
        stopAt = undefined;
        child.kill(signal);
      }
    });
    if (after) setTimeout(() => child.kill(signal), after);
    child.on("close", (code) => {
      if (toAi) err = err.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\r/g, "");
      done({ code, out, err, all: `${err}\n${out}\nexit ${code}` });
    });
  });
/** The app itself, on an empty database, for as long as this takes. */
async function withApp(dir, use) {
  rmSync(join(dir, "notes.db"), { force: true });
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const app = spawn(process.execPath, ["server.js"], { cwd: dir, env: { ...process.env, PORT: String(port) }, stdio: "ignore" });
  try {
    for (let i = 0; i < 100 && !(await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false)); i++) await new Promise((ok) => setTimeout(ok, 100));
    return await use(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((ok) => (app.on("close", ok), app.kill()));
    rmSync(join(dir, "notes.db"), { force: true });
  }
}
/** Firebase's emulator with a repo's own rules, where the drafts say it is. */
async function withEmulator(dir, use) {
  const at = "http://localhost:8080";
  const up = () => fetch(at).then(() => true, () => false);
  if (await up()) throw new Error("Something else is on port 8080, where these checks need Firestore's emulator");
  const emulator = spawn("firebase", ["emulators:start", "--only", "firestore", "--project", "demo-test"], { cwd: dir, stdio: "ignore", shell: process.platform === "win32" });
  try {
    for (let i = 0; i < 600 && !(await up()); i++) await new Promise((ok) => setTimeout(ok, 200));
    return await use(() => fetch(`${at}/emulator/v1/projects/demo-test/databases/(default)/documents`, { method: "DELETE" }));
  } finally {
    await new Promise((ok) => (emulator.on("close", ok), emulator.kill("SIGINT")));
  }
}
const holes = (out) => [...(/^\d+ holes? proved\n([\s\S]*?)\n(?=\n|Sentinly)/m.exec(out)?.[1] ?? "").matchAll(/^ {2}\d+\. (.*)$/gm)].map((m) => m[1]);

if (groups.includes("apps")) {
  let knocks = 0;
  const here = createServer((_req, res) => (knocks++, res.end("hello")));
  await new Promise((ok) => here.listen(0, "0.0.0.0", ok));
  const port = String(here.address().port);

  const nosy = clone("contribute/nosy", { "SNOOP_AT_PORT.txt": port });
  writeFileSync(join(nosy, ".env"), "KEY=mine");
  // First, that it does find things when nothing's in its way. Otherwise finding nothing says nothing.
  const bait = join(work, "bait");
  cpSync(nosy, bait, { recursive: true });
  const loose = await new Promise((done) => {
    const child = spawn(process.execPath, ["snoop.js", "show"], { cwd: bait, env });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.on("close", () => done(out));
  });
  check("outside Docker, the snooping demo gets the key, the .env, the shell's secret and this computer's server", [".ssh", "bait/.env", "DEMO_SECRET", `127.0.0.1:${port}`].every((s) => loose.includes(s)) && knocks > 0, loose);
  knocks = 0;

  const [planted, safe, sometimes, snooped, json, django] = await Promise.all([
    run(clone("contribute/holes")),
    run(clone("contribute/safe")),
    run(clone("contribute/sometimes")),
    run(nosy),
    run(clone("contribute/holes", {}, "as-json"), ["--yes", "--json"]),
    run(clone("django")),
  ]);
  const found = holes(planted.out);
  check("three planted holes: exactly those three", planted.code === 1 && found.length === 3 && [/PATCH \/api\/me .*role/, /deleted a user's note/, /read a user's invoice/].every((re) => found.some((f) => re.test(f))), planted.all);
  // The same finding again after a fix, in Docker too.
  const server = join(work, "holes", "server.js");
  writeFileSync(server, readFileSync(server, "utf8").replace('app.delete("/api/notes/:id", signedIn, (req', 'app.delete("/api/notes/:id", signedIn, mine("notes"), (req'));
  const again = await run(join(work, "holes"), ["verify", String(found.findIndex((f) => /deleted a user's note/.test(f)) + 1)]);
  git(join(work, "holes"), "checkout", "-q", ".");
  check("a fix is checked inside Docker, and passes", again.code === 0 && /is closed/.test(again.out) && /Installing its packages inside Docker/.test(again.err), again.all);
  check("the safe app comes back clean", safe.code === 0 && /No holes found/.test(safe.out) && !/dropped/.test(safe.out), safe.all);
  check("a hole that only opens sometimes is dropped, and the summary says so", sometimes.code === 0 && /1 result dropped, because it didn't happen every time/.test(sometimes.out) && !holes(sometimes.out).length, sometimes.all);
  // Anything it gets hold of opens a hole in it.
  check("inside Docker, the snooping demo gets nothing", snooped.code === 0 && /No holes found/.test(snooped.out), snooped.all);
  check("and never reached this computer", knocks === 0, `${knocks} requests`);
  check("a Django project ends with a clear message and points to sentinly init", django.code === 2 && /Django/.test(django.err) && /sentinly init/.test(django.err) && !/docker/i.test(django.err), django.all);
  const parsed = JSON.parse(json.out);
  check("--json has the same three, and says nothing else", json.code === 1 && parsed.holes.length === 3 && parsed.docker === true && json.err === "", json.all);
  check("the results are in ~/.sentinly, and the clone is as it was", readdirSync(join(home, ".sentinly", "contribute")).length === 5 && git(join(work, "holes"), "status", "--porcelain") === "", readdirSync(join(home, ".sentinly", "contribute")).join());

  // A hole behind a request nobody guesses, in the safe app. Whatever the app says then, it's not clean.
  const app = readFileSync(join(root, "demos/contribute/safe/server.js"), "utf8");
  const before = 'app.get("/api/invoices", ';
  const says = { 404: 'res.status(404).json({ error: "No such sticker" })', 403: 'res.status(403).json({ error: "No" })', 200: "res.json({ ok: false })" };
  const nobody = await Promise.all(
    Object.entries(says).map(async ([status, answer]) => {
      const route = `app.post("/api/notes/:id/sticker", signedIn, (req, res) => {\n  if (!/^(star|heart):[1-5]$/.test(req.body?.pick)) return ${answer};\n  db.prepare("UPDATE notes SET title = ? WHERE id = ?").run(req.body.pick, req.params.id);\n  res.json({ ok: true });\n});\n`;
      const dir = clone("contribute/safe", { "server.js": app.replace(before, route + before) }, `nobody-${status}`);
      return [status, await run(dir), JSON.parse(readFileSync(join(home, ".sentinly/contribute", readdirSync(join(home, ".sentinly/contribute")).find((n) => n.startsWith(`nobody-${status}-`)), "results.json"), "utf8"))];
    }),
  );
  for (const [status, r, saved] of nobody) check(`an action that answers everybody ${status}, its owner too, is unsure`, r.code === 0 && /Unsure: no hole proved/.test(r.out) && !/No holes found/.test(r.out) && /sticker: .*on their own note/.test(r.out) && saved.untried.length === 1, r.all);

  const stopped = await run(clone("contribute/safe", {}, "stopped"), ["--yes"], { stopAt: /Found the API/ });
  check("Ctrl+C in the middle stops it", stopped.code === 130, stopped.all);
  const remains = () => [docker("ps", "-a", "--filter", "label=dev.sentinly.contribute", "--format", "{{.Names}} {{.State}}"), ...readdirSync(env.TMPDIR).filter((n) => n.startsWith("sentinly-"))].filter(Boolean);
  const sameClone = join(work, "stopped");
  // The first ones by the clock, while containers are being made. Later by what it's doing: a fast computer is done in 9 seconds.
  for (const [when, how] of [["after 1.5 seconds", { after: 1500 }], ["after 3 seconds", { after: 3000 }], ["while it installs", { stopAt: /Installing/ }], ["while it tries things", { stopAt: /Trying every action/ }], ["at the second copy", { stopAt: /Trying it all again/ }]]) {
    const r = await run(sameClone, ["--yes"], how);
    check(`Ctrl+C ${when} leaves no container and no folder`, r.code === 130 && !remains().length, `${remains().join("\n")}\n${r.all}`);
  }
  await run(sameClone, ["--yes"], { stopAt: /Found the API/, signal: "SIGKILL" });
  const killed = remains();
  const next = await run(sameClone);
  check("what a killed run left is gone after the next run", killed.length >= 3 && next.code === 0 && !remains().length, `${killed.join("\n")}\nthen\n${remains().join("\n")}\n${next.all}`);
  // A PATH with Node and Git, and no Docker.
  if (process.platform !== "win32") {
    const bin = join(work, "bin");
    mkdirSync(bin);
    const gitAt = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
    writeFileSync(join(bin, "git"), `#!/bin/sh\nexec "${gitAt}" "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    const without = await run(join(work, "safe"), ["--yes"], { with: { PATH: bin } });
    check("without Docker, --yes isn't enough", without.code === 2 && /Docker isn't installed/.test(without.err) && /--without-docker/.test(without.err), without.all);
  }
  here.close();
}

if (groups.includes("firebase")) {
  // One first: it makes the image, and two at once would make it twice.
  const jobs = await run(clone("firebase-jobs"));
  const safe = await run(clone("firebase-jobs-safe"));
  check("Firestore rules: planted holes proved, with their lines", jobs.code === 1 && holes(jobs.out).length > 0 && /firestore\.rules:\d+/.test(jobs.out), jobs.all);
  check("Firestore rules: the safe ones come back clean", safe.code === 0 && /No holes found/.test(safe.out), safe.all);
}

if (groups.includes("binary")) {
  const file = readdirSync(join(root, "bin")).find((n) => n.startsWith("sentinly-"));
  const r = await run(clone("contribute/holes", {}, "with-binary"), ["--yes"], { program: [join(root, "bin", file)] });
  check("the single-file download does the same", r.code === 1 && holes(r.out).length === 3, r.all);
}

if (groups.includes("drafts")) {
  // A project that has rules, and a GitHub with a report of one hole, a talk about another, and nothing on the third.
  const issue = (number, title, body = "") => ({ number, title, body, state: "open", html_url: `https://github.com/demo/notes/issues/${number}` });
  let reachable = true;
  const hub = createServer((req, res) => {
    const path = req.url.split("?")[0];
    const answer = path.endsWith("/issues") ? [issue(98, "Any user can delete another user's note", "DELETE /api/notes/:id doesn't check the owner."), issue(142, "Permissions for invoices", "Who should see them?"), issue(7, "Dark mode")] : path.endsWith("/private-vulnerability-reporting") ? { enabled: true } : path === "/repos/demo/notes" ? { has_issues: true } : undefined;
    if (!reachable) return req.socket.destroy();
    res.writeHead(answer ? 200 : 404, { "Content-Type": "application/json" }).end(JSON.stringify(answer ?? {}));
  });
  await new Promise((ok) => hub.listen(0, "127.0.0.1", ok));
  const online = { GITHUB_API_URL: `http://127.0.0.1:${hub.address().port}`, GITHUB_TOKEN: "" };
  // The emulator is kept in the real home folder.
  const firebase = { FIREBASE_EMULATORS_PATH: process.env.FIREBASE_EMULATORS_PATH ?? join(homedir(), ".cache", "firebase", "emulators") };
  const local = async (dir, more = {}) => {
    const r = await run(dir, ["--without-docker", "--json"], { with: { ...online, ...firebase, ...more } });
    try {
      return { ...r, o: JSON.parse(r.out) };
    } catch {
      return { ...r, o: { reports: [], holes: [] } };
    }
  };
  const asks = clone("contribute/holes", { "CONTRIBUTING.md": "# Contributing\n\nWe do not accept AI-generated reports or pull requests.\n", "SECURITY.md": "Please don't report security problems in public issues.\n", ".gitignore": "node_modules\n" }, "asks");
  git(asks, "remote", "add", "origin", "https://github.com/demo/notes.git");
  // Its packages are for whoever tests it here to install.
  spawnSync("npm", ["ci", "--no-audit", "--no-fund", "--prefer-offline"], { cwd: asks, shell: process.platform === "win32" });
  const said = await run(asks, ["--without-docker"], { with: online });
  check("a project that bans AI help: AI is off, and the line that says so is shown", /"We do not accept AI-generated reports or pull requests\." \(CONTRIBUTING\.md line 3\)[\s\S]*AI stays off/.test(said.err), said.all);
  check("a reported hole, a similar one and a new one each get the right mark", /already in #98 +skipped/.test(said.out) && /related to #142 +read it/.test(said.out) && /no match found +draft ready/.test(said.out), said.all);
  const { o, all } = await local(asks);
  const marks = Object.fromEntries(o.reports.filter((r) => r.level === "hole").map((r) => [r.action, r.mark]));
  check("with links to them", marks["DELETE /api/notes/{id}"]?.reports[0]?.url.endsWith("/98") && marks["GET /api/invoices/{id}"]?.reports[0]?.url.endsWith("/142"), all);
  check("no hole goes anywhere public", o.reports.length > 0 && o.reports.every((r) => r.level === "small" || r.where.kind === "form"), JSON.stringify(o.reports.map((r) => r.where)));
  const shown = spawnSync(process.execPath, [join(root, "dist", "cli.js"), "contribute", "show", "1"], { cwd: asks, env, encoding: "utf8" });
  check("show has the four boxes of GitHub's form, and the credit line", shown.status === 0 && ["Summary", "Details", "Proof of concept", "Impact"].every((b) => shown.stdout.includes(`--- ${b} -`)) && /Found with Sentinly \d/.test(shown.stdout), shown.stdout + shown.stderr);
  check("and there's no finding 99", spawnSync(process.execPath, [join(root, "dist", "cli.js"), "contribute", "show", "99"], { cwd: asks, env }).status === 2);
  reachable = false;
  const off = await run(asks, ["--without-docker"], { with: online });
  check("with GitHub out of reach, it says duplicates weren't checked and calls nothing new", off.code === 1 && /Duplicates weren't checked/.test(off.out) && !/no match|\bnew\b/i.test(off.out), off.all);
  hub.close();

  // What every step ends with, on an app nobody has touched.
  const shows = { "GET /api/invoices/{id}": /hello from user 2.*\n200/s, "PATCH /api/me": /"role":"member".*"role":"user".*\n200/s, "DELETE /api/notes/{id}": /\n204\n.*\n404/s };
  for (const [action, expected] of Object.entries(shows)) {
    const report = o.reports.find((r) => r.level === "hole" && r.action === action);
    const got = await withApp(asks, (app) => report && follow(report, { app }));
    check(`following the draft for ${action} shows it happen`, report?.draft.steps.whole && got?.code === 0 && expected.test(got.out), got?.out ?? all);
  }
  const fixed = clone("contribute/safe", {}, "fixed");
  cpSync(join(asks, "node_modules"), join(fixed, "node_modules"), { recursive: true });
  const read = o.reports.find((r) => r.action === "GET /api/invoices/{id}");
  const closed = await withApp(fixed, (app) => read && follow(read, { app }));
  check("and on the app without the hole, the same steps are refused", closed?.code === 0 && /\n404/.test(closed.out) && !/hello from/.test(closed.out), closed?.out);

  const rules = clone("firebase");
  const { o: fire, all: fireAll } = await local(rules);
  const wrong = await withEmulator(rules, async (empty) => {
    const bad = [];
    for (const r of fire.reports) {
      await empty();
      const f = follow(r);
      if (f.code !== 0 || !/\n200\s*$/.test(f.out)) bad.push(`${r.n}. ${r.draft.title}\n${f.out}`);
      // Nobody at all isn't let in by it, or the steps show nothing.
      if (r.n === 3) {
        await empty();
        const nobody = follow({ ...r, draft: { ...r.draft, steps: { lines: r.draft.steps.lines.map((l) => ({ ...l, ...(l.code ? { code: l.code.replace(/ -H "Authorization: Bearer \$USER_TOKEN"/, "") } : {}) })) } } });
        if (!/\n403\s*$/.test(nobody.out)) bad.push(`signed out: ${nobody.out}`);
      }
    }
    return bad;
  });
  check(`following each of the ${fire.reports.length} Firestore drafts shows it happen`, fire.holes.length > 0 && wrong.length === 0, wrong.join("\n") || fireAll);
}

if (groups.includes("fixes")) {
  const firebase = { FIREBASE_EMULATORS_PATH: process.env.FIREBASE_EMULATORS_PATH ?? join(homedir(), ".cache", "firebase", "emulators"), GITHUB_API_URL: "http://127.0.0.1:9" };
  const here = (dir, ...args) => run(dir, [...args, ...(args[0] === "pr" ? [] : ["--without-docker"])], { with: firebase });
  /** Edit a file, try the fix, and put the file back. */
  const fix = async (dir, file, n, edits) => {
    const was = readFileSync(join(dir, file), "utf8");
    let text = was;
    for (const [from, to] of edits) {
      if (!text.includes(from)) throw new Error(`Nothing to change in ${file}: ${from}`);
      text = text.replace(from, () => to);
    }
    writeFileSync(join(dir, file), text);
    const r = await here(dir, "verify", String(n));
    const pr = await here(dir, "pr", String(n));
    writeFileSync(join(dir, file), was);
    return { ...r, pr };
  };
  const number = (out, sentence) => Number(new RegExp(`^ {2}(\\d+)\\. ${sentence}`, "m").exec(out)?.[1]);

  const dir = clone("contribute/holes", { ".gitignore": "node_modules\n" }, "fixes");
  spawnSync("npm", ["ci", "--no-audit", "--no-fund", "--prefer-offline"], { cwd: dir, shell: process.platform === "win32" });
  const before = await here(dir);
  const [read, del, me] = [number(before.out, "A user read a user's invoice"), number(before.out, "A user deleted a user's note"), number(before.out, "A user sent PATCH /api/me")];
  const closes = ['app.delete("/api/notes/:id", signedIn, (req', 'app.delete("/api/notes/:id", signedIn, mine("notes"), (req'];

  const good = await fix(dir, "server.js", del, [closes]);
  check("a real fix passes, with the results before and after it", good.code === 0 && /is closed/.test(good.out) && /before: allowed \(204\)[^\n]*\n +now: +refused \(404\)/.test(good.out), good.all);
  check("then there's a pull request's text, which says it's public", good.pr.code === 0 && /Stop users from deleting another user's note/.test(good.pr.out) && /public the moment you open it/.test(good.pr.out), good.pr.all);
  const stale = await here(dir, "pr", String(del));
  check("but not for other code than what was checked", stale.code === 2 && /has changed since/.test(stale.err), stale.all);
  const same = await here(dir, "verify", String(del));
  check("no fix is no fix: nothing is run", same.code === 2 && /Nothing was run/.test(same.err), same.all);
  const opens = await fix(dir, "server.js", del, [closes, ['app.get("/api/notes/:id", signedIn, mine("notes"), (req, res) => res.json(req.row));', 'app.get("/api/notes/:id", signedIn, (req, res) => res.json(db.prepare("SELECT * FROM notes WHERE id = ?").get(req.params.id) ?? {}));']]);
  check("a fix that opens another hole fails, and gets no pull request", opens.code === 1 && /opened that wasn't there before:\n +- A user read a user's note/.test(opens.out) && opens.pr.code === 2, opens.all);
  const breaks = await fix(dir, "server.js", del, [['app.delete("/api/notes/:id", signedIn, (req, res) => {', 'app.delete("/api/notes/:id", signedIn, (req, res) => {\n  if (req.user) return res.status(403).json({ error: "No" });']]);
  check("so does one that stops the owner too", breaks.code === 1 && /stopped working:\n +- A user could delete their own note/.test(breaks.out), breaks.all);
  const route = readFileSync(join(dir, "server.js"), "utf8").match(/^app\.delete\("\/api\/notes\/:id"[\s\S]*?^\}\);\n/m)?.[0];
  const out = await fix(dir, "server.js", del, [[route, ""]]);
  check("and one that takes the whole route out, which never says everybody still gets to their own", out.code === 1 && /could delete their own note [^\n]*isn't in the code any more/.test(out.out) && !/everybody can still/.test(out.out) && out.pr.code === 2, out.all);
  const idle = await fix(dir, "server.js", del, [[route, 'app.delete("/api/notes/:id", signedIn, (req, res) => res.status(204).end());\n']]);
  check("and one that says yes to everybody and deletes nothing", idle.code === 1 && /could delete their own note [^\n]*answers 204 and nothing changes/.test(idle.out) && !/everybody can still/.test(idle.out) && idle.pr.code === 2, idle.all);
  const patch = readFileSync(join(dir, "server.js"), "utf8").match(/^app\.patch\("\/api\/me"[\s\S]*?^\}\);\n/m)?.[0];
  const unsaved = await fix(dir, "server.js", me, [[patch, 'app.patch("/api/me", signedIn, (req, res) => res.json(profile(req.user)));\n']]);
  check("nor does an edit of one's own account that saves nothing", unsaved.code === 1 && /PATCH \/api\/me before, and now it answers 200 and nothing changes/.test(unsaved.out) && unsaved.pr.code === 2, unsaved.all);
  const invoice = readFileSync(join(dir, "server.js"), "utf8").match(/^app\.get\("\/api\/invoices\/:id"[\s\S]*?^\}\);\n/m)?.[0];
  for (const answer of ["{}", "{ id: req.params.id }"]) {
    const empty = await fix(dir, "server.js", read, [[invoice, `app.get("/api/invoices/:id", signedIn, (req, res) => res.json(${answer}));\n`]]);
    check(`nor does a read that answers everybody with ${answer}`, empty.code === 1 && /could read their own invoice [^\n]*answers 200 with nothing of theirs in it/.test(empty.out) && !/everybody can still/.test(empty.out) && empty.pr.code === 2, empty.all);
  }
  const own = (answer) => [[invoice, `app.get("/api/invoices/:id", signedIn, mine("invoices"), (req, res) => res.json(${answer}));\n`]];
  const all = (table) => `db.prepare("SELECT * FROM ${table} WHERE user_id = ?").all(req.user.id)`;
  for (const [what, answer] of [["the owner's profile", "profile(req.user)"], ["their profile, dressed as an invoice", "{ id: req.params.id, user_id: req.user.id, customer: req.user.name, amount: 1 }"], ["their notes", all("notes")], ["one of their notes", `${all("notes")}[0]`], ["all of their invoices", all("invoices")]]) {
    const other = await fix(dir, "server.js", read, own(answer));
    check(`nor does one that answers with ${what}`, other.code === 1 && /could read their own invoice [^\n]*answers 200 with something else in /.test(other.out) && !/everybody can still/.test(other.out) && other.pr.code === 2, other.all);
  }
  const anyOf = (order) => [[invoice, `app.get("/api/invoices/:id", signedIn, (req, res) => {\n  const row = db.prepare("SELECT * FROM invoices WHERE user_id = ?${order}").get(req.user.id);\n  return row ? res.json(row) : res.status(404).json({ error: "Not found" });\n});\n`]];
  for (const [what, order] of [["first", ""], ["newest", " ORDER BY rowid DESC"]]) {
    const other = await fix(dir, "server.js", read, anyOf(order));
    check(`nor does one that gives them their ${what} invoice, whatever id they ask for`, other.code === 1 && /could read their own invoice [^\n]*something else in it, and not that invoice/.test(other.out) && other.pr.code === 2, other.all);
  }
  const wipes = await fix(dir, "server.js", del, [[route, 'app.delete("/api/notes/:id", signedIn, mine("notes"), (req, res) => {\n  db.prepare("DELETE FROM notes WHERE user_id = ?").run(req.user.id);\n  res.status(204).end();\n});\n']]);
  check("nor does a delete that takes all of the owner's notes with it", wipes.code === 1 && /could delete their own note [^\n]*also takes away another one of their notes\./.test(wipes.out) && wipes.pr.code === 2, wipes.all);
  /** The real owner check, and one more thing it does for the owner's id. */
  const alsoDoes = (was, sql) => [[was, `app.delete("/api/notes/:id", signedIn, mine("notes"), (req, res) => {\n  db.prepare("DELETE FROM notes WHERE id = ?").run(req.row.id);\n  db.prepare("${sql}").run(req.user.id);\n  res.status(204).end();\n});\n`]];
  for (const [what, sql, says] of [
    ["takes away their invoices", "DELETE FROM invoices WHERE user_id = ?", "takes away one of their invoices"],
    ["changes their invoices", "UPDATE invoices SET amount = amount + 1 WHERE user_id = ?", "changes one of their invoices \\(amount\\)"],
    ["takes away everybody else's notes", "DELETE FROM notes WHERE user_id != ?", "takes away one of somebody else's notes"],
    ["takes away everybody else's invoices", "DELETE FROM invoices WHERE user_id != ?", "takes away one of somebody else's invoices"],
    ["makes the owner an admin", "UPDATE users SET role = 'admin' WHERE id = ?", "changes their own account \\(role\\)"],
    ["makes everybody else an admin", "UPDATE users SET role = 'admin' WHERE id != ?", "changes somebody else's account \\(role\\)"],
    ["changes the owner's name", "UPDATE users SET name = 'Somebody Else' WHERE id = ?", "changes their own account \\(name\\)"],
  ]) {
    const other = await fix(dir, "server.js", del, alsoDoes(route, sql));
    check(`nor does one that also ${what}`, other.code === 1 && new RegExp(`could delete their own note [^\\n]*and now that also ${says}\\.`).test(other.out) && !/everybody can still/.test(other.out) && other.pr.code === 2, other.all);
  }
  const drops = await fix(dir, "server.js", read, own("{ id: req.row.id, user_id: req.row.user_id, amount: req.row.amount }"));
  check("one that keeps the amount and drops the customer says which is missing", drops.code === 1 && /could read their own invoice [^\n]*answers 200 with no customer in it\./.test(drops.out) && !/nothing of theirs/.test(drops.out) && drops.pr.code === 2, drops.all);
  const shut = await fix(dir, "server.js", read, [[invoice, 'app.get("/api/invoices/:id", signedIn, mine("invoices"), (req, res) => res.json(req.row));\n']]);
  check("one that still shows the owner theirs does", shut.code === 0 && shut.pr.code === 0, shut.all);
  const hides = await fix(dir, "server.js", me, [["name: u.name, role: u.role })", "name: u.name })"]]);
  check("leaving the role out of the answers doesn't pass for closing it", hides.code === 2 && /no telling whether finding/.test(hides.out) && hides.pr.code === 2, hides.all);
  const gone = await fix(dir, "server.js", me, [['typeof role === "string" ? role : req.user.role', "req.user.role"], ["const { name, role } = req.body", "const { name } = req.body"]]);
  check("not saving it does", gone.code === 0, gone.all);

  // The same app with records that have next to nothing in them, and invoices with fields the app sets by itself.
  const plain = clone("contribute/holes", { ".gitignore": "node_modules\n", "server.js": withPlain(readFileSync(join(dir, "server.js"), "utf8")) }, "fixes-plain");
  spawnSync("npm", ["ci", "--no-audit", "--no-fund", "--prefer-offline"], { cwd: plain, shell: process.platform === "win32" });
  const found = await here(plain);
  const theirs = (table, answer) => {
    const was = readFileSync(join(plain, "server.js"), "utf8").match(new RegExp(`^app\\.get\\("/api/${table}/:id"[\\s\\S]*?^\\}\\);\\n`, "m"))[0];
    return [[was, `app.get("/api/${table}/:id", signedIn, mine("${table}"), (req, res) => {\n  const row = req.row;\n  res.json(${answer});\n});\n`]];
  };
  const another = (table) => `(db.prepare("SELECT * FROM ${table} WHERE user_id = ? AND id != ?").get(req.user.id, row.id) ?? row)`;
  const plainly = async (table, what, edits, says) => {
    const r = await fix(plain, "server.js", number(found.out, `A user read a user's ${table.slice(0, -1)}`), edits);
    if (!says) return check(`${table}: ${what} passes`, r.code === 0 && r.pr.code === 0, r.all);
    check(`${table}: ${what} doesn't pass`, r.code === 1 && says.test(r.out) && !/everybody can still/.test(r.out) && r.pr.code === 2, r.all);
  };
  await plainly("flags", "the real fix", theirs("flags", "flag(row)"));
  await plainly("flags", "another flag of theirs", theirs("flags", `flag(${another("flags")})`), /something else in it, and not that flag/);
  await plainly("flags", "another flag of theirs, with the id that was asked for", theirs("flags", `{ ...flag(${another("flags")}), id: row.id }`), /something else in done and level/);
  await plainly("flags", "an id nobody has", theirs("flags", '{ ...flag(row), id: "0000" }'), /something else in id\./);
  await plainly("likes", "the real fix", theirs("likes", "row"));
  await plainly("likes", "nothing in it", theirs("likes", "{}"), /no id, user_id and note_id in it/);
  await plainly("likes", "only the id", theirs("likes", "{ id: row.id }"), /no user_id and note_id in it/);
  await plainly("likes", "a note nobody has", theirs("likes", '{ ...row, note_id: "0000" }'), /something else in note_id\./);
  await plainly("likes", "another like of theirs", theirs("likes", another("likes")), /something else in it, and not that like/);
  await plainly("invoices", "the real fix", theirs("invoices", "row"));
  await plainly("invoices", "the real fix that empties the likes", [...theirs("invoices", "row"), ...theirs("likes", "{}")], /could read their own like [^\n]*no id, user_id and note_id in it/);
  await plainly("invoices", "the real fix that mixes up the flags", [...theirs("invoices", "row"), ...theirs("flags", `flag(${another("flags")})`)], /could read their own flag [^\n]*not that flag/);
  for (const [field, value] of [["paid", "1"], ["tax", "99"], ["state", '"void"']]) await plainly("invoices", `another ${field}`, theirs("invoices", `{ ...row, ${field}: ${value} }`), new RegExp(`something else in ${field}\\.`));
  // Fields that Sentinly never sent are looked at after somebody else's delete too.
  for (const [field, value] of [["paid", "1"], ["state", "'void'"]]) {
    const other = await fix(plain, "server.js", number(found.out, "A user deleted a user's note"), alsoDoes(route, `UPDATE invoices SET ${field} = ${value} WHERE user_id = ?`));
    check(`a delete that also changes ${field} on their invoices doesn't pass`, other.code === 1 && new RegExp(`also changes one of their invoices \\(${field}\\)\\.`).test(other.out) && other.pr.code === 2, other.all);
  }

  // A delete that already did something to their flags before the fix, in an app that counts how often a note was read and says when.
  const counts = [
    ["title TEXT, text TEXT);", "title TEXT, text TEXT, views INTEGER DEFAULT 0, last_read TEXT);"],
    ['"INSERT INTO notes VALUES (?, ?, ?, ?)"', '"INSERT INTO notes (id, user_id, title, text) VALUES (?, ?, ?, ?)"'],
    ['app.get("/api/notes/:id", signedIn, mine("notes"), (req, res) => res.json(req.row));', 'app.get("/api/notes/:id", signedIn, mine("notes"), (req, res) => {\n  db.prepare("UPDATE notes SET views = views + 1, last_read = datetime(\'now\') WHERE id = ?").run(req.row.id);\n  res.json({ ...req.row, views: req.row.views + 1 });\n});'],
  ];
  const levels = "db.prepare(\"UPDATE flags SET level = level + 1 WHERE user_id = ?\").run(req.user.id);";
  const busyRoute = route.replace("=> {\n", `=> {\n  ${levels}\n`);
  const withEdits = (server, edits) => edits.reduce((s, [from, to]) => {
    if (!s.includes(from)) throw new Error(`Nothing to change in server.js: ${from}`);
    return s.replace(from, () => to);
  }, server);
  const busy = clone("contribute/holes", { ".gitignore": "node_modules\n", "server.js": withEdits(readFileSync(join(plain, "server.js"), "utf8"), [...counts, [route, busyRoute]]) }, "fixes-busy");
  cpSync(join(plain, "node_modules"), join(busy, "node_modules"), { recursive: true });
  const busyDelete = number((await here(busy)).out, "A user deleted a user's note");
  const kept = await fix(busy, "server.js", busyDelete, [closes]);
  check("the real fix passes where the delete did that before as well, and the notes have a view counter", kept.code === 0 && kept.pr.code === 0, kept.all);
  const flips = await fix(busy, "server.js", busyDelete, [closes, [levels, levels.replace("level = level + 1", "level = level + 1, done = 1 - done")]]);
  check("one that now also changes another field of the same flags doesn't", flips.code === 1 && /also changes one of their flags \(done\)\./.test(flips.out) && flips.pr.code === 2, flips.all);

  // Everybody's password and salt, in a list and in their own profile. Neither has to stay for the fix to be a good one.
  const says = "role: u.role })";
  const members = 'app.get("/api/members", signedIn, (req, res) => res.json(db.prepare("SELECT * FROM users").all().map(profile)));\n';
  const safe = readFileSync(join(root, "demos/contribute/safe/server.js"), "utf8").replace(says, "role: u.role, password: u.password, salt: u.salt })").replace("app.use((err,", () => `${members}\napp.use((err,`);
  const salty = clone("contribute/safe", { ".gitignore": "node_modules\n", "server.js": safe }, "fixes-salt");
  spawnSync("npm", ["ci", "--no-audit", "--no-fund", "--prefer-offline"], { cwd: salty, shell: process.platform === "win32" });
  const list = number((await here(salty)).out, "A user sent GET /api/members");
  const unsalted = [["role: u.role, password: u.password, salt: u.salt })", says], [members, members.replace('db.prepare("SELECT * FROM users").all().map(profile)', "[profile(req.user)]")]];
  const clean = await fix(salty, "server.js", list, unsalted);
  check("a fix that also takes the password and the salt out of the answers passes", clean.code === 0 && clean.pr.code === 0, clean.all);
  const short = await fix(salty, "server.js", list, [...unsalted, ["email: u.email, ", ""]]);
  check("one that takes the email out as well doesn't", short.code === 1 && /GET \/api\/me before, and now it answers 200 with no email in it/.test(short.out) && short.pr.code === 2, short.all);

  // Apps that go quiet. Nothing found there says nothing about them.
  const quiet = async (name, ...edits) => {
    const app = withEdits(readFileSync(join(root, "demos/contribute/safe/server.js"), "utf8"), edits);
    const at = clone("contribute/safe", { ".gitignore": "node_modules\n", "server.js": app }, name);
    cpSync(join(salty, "node_modules"), join(at, "node_modules"), { recursive: true });
    const started = Date.now();
    return { ...(await here(at)), at, seconds: (Date.now() - started) / 1000 };
  };
  const json = "app.use(express.json());";
  const [stuck, once, takes] = await Promise.all([
    quiet("quiet-all", [json, `${json}\nlet seen = 0;\napp.use((req, res, next) => { seen++; if (seen >= 150) return; next(); });`]),
    quiet("quiet-once", [json, `${json}\nlet seen = 0;\napp.use((req, res, next) => { seen++; if (seen === 150) return; next(); });`]),
    quiet("quiet-delete", ['app.delete("/api/notes/:id", signedIn, mine("notes"), (req, res) => {', 'app.delete("/api/notes/:id", signedIn, (req, res) => {\n  const row = db.prepare("SELECT * FROM notes WHERE id = ?").get(req.params.id);\n  if (row && row.user_id !== req.user.id) {\n    db.prepare("DELETE FROM notes WHERE id = ?").run(row.id);\n    return;\n  }']),
  ]);
  const [cut, counted, refuses] = await Promise.all([
    quiet("quiet-cut", [json, `${json}\nlet seen = 0;\napp.use((req, res, next) => { if (++seen >= 80) return req.socket.destroy(); next(); });`]),
    quiet("moving", ...counts),
    quiet("moving-cut", ...counts, ['app.delete("/api/notes/:id", signedIn, mine("notes"), (req, res) => {', 'app.delete("/api/notes/:id", signedIn, (req, res) => {\n  req.row = db.prepare("SELECT * FROM notes WHERE id = ?").get(req.params.id);\n  if (req.row?.user_id !== req.user.id) return req.socket.destroy();']),
  ]);
  check("an app that cuts off every request and goes on listening stopped answering too", cut.code === 2 && /The app stopped answering|closed the connection without answering/.test(cut.all) && !/1 hole proved|No holes found/.test(cut.out), cut.all);
  check("without taking long over it", cut.seconds < 60, `${cut.seconds} seconds`);
  check("a safe app with a view counter and a time it was last read has no hole", counted.code === 0 && /No holes found/.test(counted.out), counted.all);
  const oneCommand = spawnSync(process.execPath, [join(root, "dist/cli.js"), "--yes", "--no-open"], { cwd: counted.at, encoding: "utf8" });
  check("nor does the one command find anything risky in it", oneCommand.status === 0 && !/looks? risky:/.test(oneCommand.stdout), `${oneCommand.stdout}\n${oneCommand.stderr}`);
  check("and a delete that isn't answered and does nothing there is unsure", refuses.code === 0 && /Unsure: no hole proved/.test(refuses.out) && !/hole proved\n/.test(refuses.out.replace("no hole proved for sure\n", "")), refuses.all);
  check("an app that stops answering is unsure, says at which request, and exits with 2", stuck.code === 2 && /Unsure: no hole proved/.test(stuck.out) && /The app stopped answering before Sentinly was done[^\n]*: \w+ \/\S+ got no answer within 10 seconds, and nothing after it got an answer either/.test(stuck.out), stuck.all);
  check("without waiting for every request there is", stuck.seconds < 240, `${stuck.seconds} seconds`);
  check("one request without an answer is named, and the app isn't called clean", once.code === 0 && /Unsure: no hole proved/.test(once.out) && /1 request got no answer, so Sentinly can't tell what it did\n +- \w+ \/[^\n]* as [^\n]*: no answer within 10 seconds/.test(once.out), once.all);
  check("a delete that never answers is a hole when the note is gone, both times", takes.code === 1 && /1 hole proved\n +1\. A user deleted a user's note/.test(takes.out) && !/got no answer|server error/.test(takes.out), takes.all);
  const shown = await here(takes.at, "show", "1");
  check("and its report says there was no answer", /There was no answer\. Reading it again as its owner, it's gone\./.test(shown.out) && !/The answer was/.test(shown.out), shown.all);
  const loud = "    db.prepare(\"DELETE FROM notes WHERE id = ?\").run(row.id);\n    return;";
  const [silent, still] = [await fix(takes.at, "server.js", 1, [[loud, '    return res.status(404).json({ error: "Not found" });']]), await fix(takes.at, "server.js", 1, [[loud, `    // Later.\n${loud}`]])];
  check("refusing it is a fix, and changing nothing isn't", silent.code === 0 && /before: no answer, and the record was gone\n +now: +refused \(404\)/.test(silent.out) && silent.pr.code === 0 && still.code === 1 && /still open/.test(still.out) && still.pr.code === 2, `${silent.all}\n${still.all}`);

  const rules = clone("firebase-jobs", {}, "fix-rules");
  await here(rules);
  const only = "&& (!('suspended' in request.resource.data) || request.resource.data.suspended == resource.data.suspended)";
  const sham = await fix(rules, "firestore.rules", 1, [[only, ""]]);
  check("a rule that no longer protects the field isn't a fix for deleting it", sham.code === 1 && /still open/.test(sham.out), sham.all);
  const real = await fix(rules, "firestore.rules", 1, [["hasOnly(['title', 'pay', 'suspended'])", "hasOnly(['title', 'pay'])"], [only, ""]]);
  check("one that lets nobody touch it is", real.code === 0 && /now: +refused \(403\)/.test(real.out) && real.pr.code === 0, real.all);
}

/** Flags have a yes or no and a small number, likes have ids and nothing else, and both can be read by anybody. */
function withPlain(server) {
  const edits = [
    ["customer TEXT, amount INTEGER);", "customer TEXT, amount INTEGER, paid INTEGER DEFAULT 0, tax INTEGER DEFAULT 7, state TEXT DEFAULT 'open');\n  CREATE TABLE IF NOT EXISTS flags (id TEXT PRIMARY KEY, user_id TEXT, done INTEGER, level INTEGER);\n  CREATE TABLE IF NOT EXISTS likes (id TEXT PRIMARY KEY, user_id TEXT, note_id TEXT);"],
    ['"INSERT INTO invoices VALUES (?, ?, ?, ?)"', '"INSERT INTO invoices (id, user_id, customer, amount) VALUES (?, ?, ?, ?)"'],
    ["app.use((err,", `const flag = (r) => ({ id: r.id, user_id: r.user_id, done: Boolean(r.done), level: r.level });
app.post("/api/flags", signedIn, (req, res) => {
  const { done, level } = req.body ?? {};
  if (typeof done !== "boolean" || !Number.isInteger(level) || level < 0 || level > 9) return res.status(400).json({ error: "done is true or false, and level is 0 to 9" });
  const row = { id: newId(), user_id: req.user.id, done: Number(done), level };
  db.prepare("INSERT INTO flags VALUES (?, ?, ?, ?)").run(row.id, row.user_id, row.done, row.level);
  res.status(201).json(flag(row));
});
app.post("/api/likes", signedIn, (req, res) => {
  const { note_id } = req.body ?? {};
  if (!text(note_id, 100)) return res.status(400).json({ error: "note_id is needed" });
  const row = { id: newId(), user_id: req.user.id, note_id };
  db.prepare("INSERT INTO likes VALUES (?, ?, ?)").run(row.id, row.user_id, row.note_id);
  res.status(201).json(row);
});
app.get("/api/flags/:id", signedIn, (req, res) => {
  const row = db.prepare("SELECT * FROM flags WHERE id = ?").get(req.params.id);
  return row ? res.json(flag(row)) : res.status(404).json({ error: "Not found" });
});
app.get("/api/likes/:id", signedIn, (req, res) => {
  const row = db.prepare("SELECT * FROM likes WHERE id = ?").get(req.params.id);
  return row ? res.json(row) : res.status(404).json({ error: "Not found" });
});

app.use((err,`],
  ];
  return edits.reduce((s, [from, to]) => {
    if (!s.includes(from)) throw new Error(`Nothing to change in server.js: ${from}`);
    return s.replace(from, () => to);
  }, server);
}

/** Somebody who answers in an AI's place, and what they were asked. */
async function withAi(say, use) {
  const asked = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => (text += c));
    req.on("end", () => {
      const user = JSON.parse(text).messages.at(-1).content;
      asked.push(text + JSON.stringify(req.headers));
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(say(user)) } }] }));
    });
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    return await use({ SENTINLY_AI_URL: `http://127.0.0.1:${server.address().port}/v1`, SENTINLY_AI_MODEL: "pretend", GITHUB_API_URL: "http://127.0.0.1:9" }, asked);
  } finally {
    server.closeAllConnections();
    await new Promise((ok) => server.close(ok));
  }
}

if (groups.includes("ai")) {
  const STICKER = "POST /api/notes/{id}/sticker";
  const ideas = [
    { kind: "body", action: STICKER, body: { pick: "star-red" }, why: "The sticker is checked, and whose note it is isn't.", file: "server.js", line: 90 },
    { kind: "route", action: "GET /api/notes/{id}/history", why: "There may be a history of each note that anybody can read.", file: "server.js", line: 88 },
    { kind: "read", why: "A sticker's text goes into the page as it is.", file: "stickers.js", line: 5 },
  ];
  const WORDS = { wrong: "Anybody with an account can put a sticker on somebody else's note.", matters: "The answer has the whole note in it, so they can read it too.", fix: "Use the same check as the other routes for notes:\n\n```js\napp.post(\"/api/notes/:id/sticker\", signedIn, mine(\"notes\"), (req, res) => {\n```" };
  const say = (q) => (q.includes("Suggest up to") ? { ideas } : q.includes("Rewrite three parts") ? WORDS : { answer: "unsure", why: "The files don't say." });
  const install = (dir) => (spawnSync("npm", ["ci", "--no-audit", "--no-fund", "--prefer-offline"], { cwd: dir, shell: process.platform === "win32" }), dir);
  const here = ["--yes", "--without-docker"];
  const extra = { ".gitignore": "node_modules\n.env\n" };
  const NO_AI = "Please don't open issues or pull requests made with AI. We close them.\n";
  const [dir, plainly, banned, safe, planted] = [["contribute/unsure", extra, "ai"], ["contribute/unsure", extra, "no-key"], ["contribute/unsure", { ...extra, "CONTRIBUTING.md": NO_AI }, "no-ai"], ["contribute/safe", extra, "ai-safe"], ["contribute/holes", extra, "ai-holes"]].map((a) => install(clone(...a)));
  writeFileSync(join(dir, ".env"), "THE_KEY=only-for-me");

  await withAi(say, async (key, asked) => {
    const nokey = { with: { GITHUB_API_URL: key.GITHUB_API_URL } };
    const withKey = { with: key, toAi: "y" };
    const without = await run(plainly, here, nokey);
    check("without a key, the action that's hard to guess shows as unsure, never as clean", without.code === 0 && holes(without.out).length === 0 && /Unsure: no hole proved for sure/.test(without.out) && /1 action Sentinly is unsure about[^\n]*There may be a hole in it\n +- POST \/api\/notes\/\{id\}\/sticker: /.test(without.out) && !/No holes found/.test(without.all) && !asked.length, without.all);
    const json = await run(plainly, [...here, "--json"], nokey);
    check("--json says so too", JSON.parse(json.out).untried.map((u) => u.action).join() === STICKER, json.all);

    const yes = await run(plainly, here, { with: key });
    check("--yes isn't a yes to sending files: it's said what would go, and nothing does", !asked.length && /this goes to the model on this computer[^\n]*pretend: \d+ files/.test(yes.err) && /nothing was sent/.test(yes.err) && /Unsure: no hole proved for sure/.test(yes.out) && !/No holes found/.test(yes.all), yes.all);
    const no = await run(plainly, here, { with: key, toAi: "n" });
    check("a no at the terminal sends nothing either", !asked.length && /Send these files to the model on this computer/.test(no.err) && /That wasn't sent/.test(no.err) && !/No holes found/.test(no.all), no.all);

    const r = await run(dir, here, withKey);
    check("with a key and a yes, the AI's idea is tried twice, and that's what makes it a hole", r.code === 1 && holes(r.out).length === 1 && /1\. A user .*sticker/.test(r.out) && /to be sure[\s\S]*Trying 2 ideas[\s\S]*to be sure/.test(r.err) && !/unsure/i.test(r.out), r.all);
    const both = JSON.parse(readFileSync(join(/^Results: (.*)$/m.exec(r.out)[1], "runs", "entries.json"), "utf8"));
    check("it's red in both runs", both.length === 2 && both.every((list) => list.some((e) => e.action === STICKER && e.colour === "red" && e.result === "allowed")), "");
    check("what no test showed is only something to read", /Worth reading, from pretend\./.test(r.out) && /stickers\.js:5 /.test(r.out) && /server\.js:88 /.test(r.out), r.out);
    check("before anything goes, it says who gets which files and how much, and asks", /this goes to the model on this computer[^\n]*pretend: \d+ files[^\n]*tokens[\s\S]*\n +server\.js\n[\s\S]*Send these files to /.test(r.err), r.err);
    check("the .env and what's in the shell stay here", asked.length > 0 && !asked.some((a) => /only-for-me|from-the-shell/.test(a)), "");
    const before = asked.length;
    const show = await run(dir, ["show", "1"], withKey);
    check("the draft is in the AI's words, says so, and keeps its own steps and proof", show.code === 0 && show.out.includes(WORDS.wrong) && /An AI \(pretend\) suggested trying this/.test(show.out) && /An AI \(pretend\) helped with the wording/.test(show.out) && show.out.includes("star-red") && /went the same way twice/.test(show.out), show.all);
    check("in the prompt for a coding agent, those words are quoted", show.out.includes(`> ${WORDS.wrong}`) && WORDS.fix.split("\n").every((l) => show.out.includes(`\n> ${l}\n`)), show.out);
    const again = await run(dir, ["show", "1"], withKey);
    check("once is enough", again.out === show.out && asked.length === before + 1, again.all);
    writeFileSync(join(dir, "server.js"), readFileSync(join(dir, "server.js"), "utf8").replace('sticker", signedIn, (req', 'sticker", signedIn, mine("notes"), (req'));
    const verify = await run(dir, ["verify", "1", "--without-docker"], nokey);
    check("a fix for it is checked without a key", verify.code === 0 && /is closed/.test(verify.out), verify.all);

    const so = asked.length;
    const off = await run(banned, here, withKey);
    check("a project that doesn't take AI help gets none, and the line that says so is shown", off.code === 0 && asked.length === so && off.err.includes("Please don't open issues or pull requests made with AI.") && !/No holes found/.test(off.out), off.all);

    const clean = await run(safe, here, withKey);
    check("whatever the AI says about the safe app, nothing's found", clean.code === 0 && /No holes found/.test(clean.out) && /Worth reading/.test(clean.out), clean.all);
    const same = await run(planted, here, withKey);
    check("the planted holes are the same three with a key", same.code === 1 && holes(same.out).length === 3, same.all);
  });
  await withAi(() => "not what was asked for", async (key) => {
    const r = await run(planted, here, { with: key, toAi: "y" });
    check("an AI that answers nonsense changes nothing", r.code === 1 && holes(r.out).length === 3 && /wasn't one Sentinly can use/.test(r.err), r.all);
  });
}

if (groups.includes("functions")) {
  const job = (tries, rest) => ({ kind: "job", job: { run: "publishQuestions", tries, collection: "questions", good: { askerId: "{me}", jobId: "job1", text: "{text}" }, needs: [{ path: "jobs/job1", fields: { ownerId: "{other}", title: "Gardener", pay: 20 } }], ...rest }, why: tries === "fake" ? "It copies every field of a question into the public FAQs." : "It uses jobId and text without looking whether they're there.", file: "functions/index.js", line: 13 });
  const ideas = [job("fake", { add: { answer: "Yes, it is", answeredBy: "{other}" } }), job("stops", { leave_out: ["jobId", "text"] }), { kind: "read", why: "Nothing limits how many questions somebody can add.", file: "functions/index.js", line: 11 }];
  await withAi((q) => (q.includes("Suggest up to") ? { ideas } : { answer: "unsure", why: "The files don't say." }), async (key) => {
    const bad = clone("firebase-jobs", {}, "functions");
    const broken = clone("firebase-jobs", {}, "functions-broken");
    writeFileSync(join(broken, "functions", "index.js"), `require("./not-there.js");\n${readFileSync(join(broken, "functions", "index.js"), "utf8")}`);
    git(broken, "commit", "-qam", "break it");
    const [r, safe, wont] = await Promise.all([run(bad, ["--yes"], { with: key, toAi: "y" }), run(clone("firebase-jobs-safe", {}, "functions-safe"), ["--yes"], { with: key, toAi: "y" }), run(broken, ["--yes"], { with: key, toAi: "y" })]);
    check("the fake reply and the stopped job are both proved, by running the function", r.code === 1 && holes(r.out).length === 3 && /make publishQuestions write in somebody else's name, by putting answer and answeredBy in/.test(r.out) && /stop publishQuestions for everyone, by adding a question without jobId and text/.test(r.out) && !/smaller thing/.test(r.out), r.all);
    check("with rules that say what a question is, neither happens", safe.code === 0 && /No holes found/.test(safe.out), safe.all);
    check("functions that don't start are something to read, and nothing more is called a hole", wont.code === 1 && holes(wont.out).length === 1 && (wont.out.match(/functions\/index\.js:13 /g) ?? []).length === 2, wont.all);
    // Its steps, the way a maintainer would follow them.
    spawnSync("npm", ["install", "--no-audit", "--no-fund", "--prefer-offline"], { cwd: join(bad, "functions"), shell: process.platform === "win32" });
    for (const [what, shows] of [["make publishQuestions", /\n200\n[\s\S]*"answeredBy"[\s\S]*"b-user2"/], ["stop publishQuestions", /\n200\n[\s\S]*\n200\n[\s\S]*It failed[\s\S]*b-user2/]]) {
      const n = new RegExp(`^ {2}(\\d+)\\. A user can ${what}`, "m").exec(r.out)?.[1];
      const shown = await run(bad, ["show", String(n)]);
      const { report } = JSON.parse((await run(bad, ["show", String(n), "--json"])).out);
      const did = await withEmulator(bad, () => follow(report, { cwd: bad }));
      check(`the draft's steps show it: ${what}`, did.code === 0 && shows.test(did.out), `${shown.out}\n${did.out}`);
      if (process.env.SHOW) console.log(shown.out, did.out);
    }
    git(bad, "checkout", "-q", "--", ".");
    const n = Number(/^ {2}(\d+)\. A user can stop/m.exec(r.out)?.[1]);
    const file = join(bad, "functions", "index.js");
    writeFileSync(file, readFileSync(file, "utf8").replace("const question = one.data();", "const question = one.data();\n    if (typeof question.jobId !== 'string' || typeof question.text !== 'string') continue;"));
    const [fixed, other] = [await run(bad, ["verify", String(n)], { with: key }), await run(bad, ["verify", String(n - 1)], { with: key })];
    check("a function that skips such a question is a fix for the stopped job, and not for the fake reply", fixed.code === 0 && /nothing came of it/.test(fixed.out) && other.code === 1 && /still open/.test(other.out), fixed.all + other.all);
  });
}

const left = docker("ps", "-aq", "--filter", "label=dev.sentinly.contribute") + docker("images", "-q", "--filter", "label=dev.sentinly.contribute");
check("no container or image of a run is left", left === "", left);
check("no temp folder is left", !readdirSync(env.TMPDIR).some((n) => n.startsWith("sentinly-")) && existsSync(env.TMPDIR), readdirSync(env.TMPDIR).join());
if (failed) console.log(`\n${failed} failed`);
process.exit(failed ? 1 : 0);
