// `sentinly`, and nothing else, on the Express demo with no config: it has to find the planted
// holes by itself, leave the project as it was, and show nothing changed the second time.
// Works on a copy of the demo without its database, and starts nothing on a fixed port.
// Usage: node e2e/one-command-checks.mjs (after npm run build, and npm ci in demos/express)
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Its own temp folder. A full one is slow to list, and then a signal comes too late to stop anything.
process.env.TMPDIR = realpathSync(mkdtempSync(join(tmpdir(), "sentinly-one-")));
const cli = join(root, "dist", "cli.js");
const dir = join(realpathSync(mkdtempSync(join(tmpdir(), "sentinly-one-"))), "shop");
cpSync(join(root, "demos", "express"), dir, { recursive: true, filter: (p) => !/^(demo\.db.*|sentinly.*|HOLES\.md)$/.test(basename(p)) });
// The developer's own things, which must come out of this untouched.
writeFileSync(join(dir, "demo.db"), "SQLite format 3\0the developer's real data");
writeFileSync(join(dir, ".env"), "STRIPE_SECRET_KEY=not-a-real-one\n");

const results = [];
const check = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });
const files = (at) => readdirSync(at, { withFileTypes: true }).flatMap((e) => (e.name === "node_modules" || /^sentinly(\.yml)?$/.test(e.name) ? [] : e.isDirectory() ? files(join(at, e.name)) : [`${join(at, e.name)} ${statSync(join(at, e.name)).size} ${statSync(join(at, e.name)).mtimeMs}`]));
/** Copies whose Sentinly is gone. Another one may be running on this machine. */
const copies = () =>
  readdirSync(tmpdir()).filter((n) => {
    if (!n.startsWith("sentinly-copy-")) return false;
    try {
      process.kill(Number(readFileSync(join(tmpdir(), n, "owner"), "utf8")), 0);
      return false;
    } catch (err) {
      return err.code !== "ENOENT" || existsSync(join(tmpdir(), n));
    }
  }).length;
const run = (...args) => {
  const started = Date.now();
  const r = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { ...r, seconds: Math.round((Date.now() - started) / 1000) };
};

/** Stop Sentinly once its copy is as far as `when` says, and see whether the copy's folder is gone. */
const stopped = async (signal, when) => {
  const child = spawn(process.execPath, [cli, "--yes", "--no-open"], { cwd: dir, stdio: "ignore" });
  const own = () =>
    readdirSync(tmpdir()).map((n) => join(tmpdir(), n)).find((d) => {
      try {
        return basename(d).startsWith("sentinly-copy-") && readFileSync(join(d, "owner"), "utf8") === String(child.pid);
      } catch {
        return false;
      }
    });
  const ended = new Promise((ok) => child.on("exit", (code, by) => ok(code ?? by)));
  let ready = false;
  for (let i = 0; i < 300 && !ready && child.exitCode === null; i++) {
    const at = own();
    ready = Boolean(at) && when(at);
    if (!ready) await new Promise((r) => setTimeout(r, 50));
  }
  child.kill(signal);
  const code = await ended;
  return { ok: ready && own() === undefined && code !== 0, detail: `ready ${ready}, exit ${code}, folder ${own() ?? "gone"}` };
};
const listed = (at) => existsSync(at) && readdirSync(at).length > 0;
// Windows has no signals to send another program.
const signals = process.platform === "win32" ? [] : ["SIGINT", "SIGTERM", "SIGHUP"];
await Promise.all(
  signals.map(async (signal) => {
    const r = await stopped(signal, (at) => listed(join(at, "control", "ports")));
    check(`${signal} while it works the app out leaves no folder`, r.ok, r.detail);
  }),
);
check("and writes no config", !existsSync(join(dir, "sentinly.yml")));

const before = files(dir);
const already = copies();
const first = run("--json");
let map;
try {
  map = JSON.parse(first.stdout);
} catch {
  map = { entries: [], roles: [] };
}
check(`one command maps an app with no config (${first.seconds} s)`, first.status === 0 && map.entries.length > 500 && first.seconds < 120, `exit ${first.status}: ${first.stderr || first.stdout.slice(0, 500)}`);
check("it finds the kinds of user by itself", map.roles.join() === "anonymous,customer,staff,admin", map.roles.join());
const red = (action, pass) => map.entries.some((e) => e.colour === "red" && e.action === action && (!pass || e.pass === pass || e.pass.startsWith(`${pass}:`)));
for (const [hole, action, pass] of [
  ["B1", "DELETE /api/bookings/{id}"],
  ["B2", "POST /api/bookings"],
  ["B3", "GET /api/bookings/{id}/invoice"],
  ["B4", "PUT /api/bookings/{id}"],
  ["B5", "GET /api/search"],
  ["B6", "GET /api/bookings/{bookingId}/comments/{id}"],
  ["B7", "GET /api/bookings", "param_swap"],
  ["B8", "PATCH /api/me", "extra_fields"],
  ["B9", "PATCH /api/bookings/{id}", "extra_fields"],
  ["B12", "DELETE /api/bookings/{bookingId}/comments/{id}", "variant"],
  ["B13", "GET /api/admin/stats", "variant"],
  ["B14", "GET /api/bookings/{id}/summary"],
  ["B16", "GET /files/{name}", "file_link"],
]) check(`with nothing set up, ${hole} is red`, red(action, pass));
// The public booking page is open on purpose, and the docs say so: Sentinly works that out, and shows that it did.
const expected = new Set(["DELETE /api/bookings/{id}", "POST /api/bookings", "GET /api/bookings/{id}/invoice", "PUT /api/bookings/{id}", "GET /api/search", "GET /api/bookings/{bookingId}/comments/{id}", "GET /api/bookings", "PATCH /api/me", "PATCH /api/bookings/{id}", "DELETE /api/bookings/{bookingId}/comments/{id}", "GET /api/admin/stats", "GET /api/bookings/{id}/summary", "GET /files/{name}"]);
const others = [...new Set(map.entries.filter((e) => e.colour === "red" && !expected.has(e.action)).map((e) => e.action))];
check("nothing else is red, the public page included", others.length === 0, others.join(", "));

const guessed = map.assumptions.find((a) => a.about === "GET /api/bookings/{id}/public");
check("the public page is a guess the report shows, with its reason", guessed?.decided === true && guessed.by === "guess" && guessed.hides > 0 && readFileSync(join(dir, "sentinly/report.html"), "utf8").includes(`data-id="${guessed.id}"`), JSON.stringify(guessed));
check("the open create isn't taken for public", map.assumptions.find((a) => a.about === "POST /api/bookings")?.decided === false, JSON.stringify(map.assumptions));

const again = run();
check("the same command again finds nothing changed", again.status === 0 && /No changes/.test(again.stdout), again.stdout + again.stderr);
check("the project's files, database and .env are as they were", files(dir).join("\n") === before.join("\n") && readFileSync(join(dir, "demo.db"), "utf8").includes("real data"));
const written = ["sentinly.yml", "sentinly/sentinly.lock", "sentinly/report.html"].map((f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : ""));
check("it wrote its config, lock and report, with none of the .env in them", written.every((t) => t && !t.includes("not-a-real-one")));
for (const signal of signals.slice(1)) {
  const r = await stopped(signal, (at) => existsSync(join(at, "guard.cjs")));
  check(`${signal} while a later run starts its copy leaves no folder`, r.ok, r.detail);
}
check("no copy is left behind", copies() <= already, `${copies()} folders`);

// The copy's packages are links to the real ones. A start script that goes through them must not get there.
const linked = join(dirname(dir), "linked");
const said = join(process.env.TMPDIR, "said");
cpSync(dir, linked, { recursive: true, filter: (p) => !/^sentinly/.test(basename(p)) });
const put = (path, text) => (mkdirSync(dirname(join(linked, path)), { recursive: true }), writeFileSync(join(linked, path), text));
for (const name of ["left", "right", "up"]) put(`node_modules/${name}/index.js`, "real");
put("patches/right/index.js", "patched");
put("setup.js", `import fs from "node:fs";
const said = [];
const go = (name, run) => { try { run(); said.push(name + " went through"); } catch (e) { said.push(name + " " + e.code); } };
go("rm", () => fs.rmSync("node_modules/left/", { recursive: true, force: true }));
go("cp", () => fs.cpSync("patches", "node_modules", { recursive: true }));
fs.rmSync("node_modules/up", { recursive: true, force: true });
fs.writeFileSync(${JSON.stringify(said)}, said.join());
fs.rmSync("node_modules/right", { recursive: true, force: true });
`);
const ownPackage = JSON.parse(readFileSync(join(linked, "package.json"), "utf8"));
ownPackage.scripts.start = `node setup.js && ${ownPackage.scripts.start}`;
put("package.json", JSON.stringify(ownPackage));
const packages = () => readdirSync(join(linked, "node_modules"), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => { const s = statSync(join(e.parentPath, e.name)); return `${join(e.parentPath, e.name)} ${s.size} ${s.mtimeMs}`; }).sort().join("\n");
const real = packages();
const through = spawnSync(process.execPath, [cli, "--yes", "--no-open"], { cwd: linked, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
check("a start script that goes through the links to the packages is kept from them", existsSync(said) && readFileSync(said, "utf8") === "rm EACCES,cp EACCES", (existsSync(said) ? readFileSync(said, "utf8") : "didn't run") + through.stdout + through.stderr);
check("and the real packages are as they were", real.length > 0 && packages() === real);

for (const made of [dirname(dir), process.env.TMPDIR]) rmSync(made, { recursive: true, force: true });
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}${r.detail && !r.ok ? `  (${r.detail.slice(0, 600)})` : ""}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} one-command checks passed.`);
process.exit(failed ? 1 : 0);
