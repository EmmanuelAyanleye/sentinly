// Map one real open-source app from start to finish: the FastAPI team's full-stack-fastapi-template,
// not built for Sentinly. The FastAPI helper writes the config; the two lines a developer
// fills in by hand are can_access_others (the helper's own guess) and reset (the template has none).
// Needs the app running (e2e/realapp/app.sh start) and `npm run build`.
// Usage: node e2e/realapp-checks.mjs [--json results.json]
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "dist", "cli.js");
const app = join(here, "realapp", ".app");
const backend = join(app, "backend");
const results = [];
const check = (name, ok, detail = "") => results.push({ section: 18, demo: "real app", name, ok: Boolean(ok), detail });

function finish() {
  const out = process.argv.indexOf("--json");
  if (out > 0) writeFileSync(process.argv[out + 1], `${JSON.stringify({ results }, null, 2)}\n`);
  for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  real app: ${r.name}${r.detail && !r.ok ? `  (${r.detail})` : ""}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} real app checks passed.`);
  process.exit(failed ? 1 : 0);
}

if (!existsSync(join(app, "app.env"))) {
  check("the app is running (start it with e2e/realapp/app.sh start)", false, "no .app/app.env");
  finish();
}

// The values app.sh made for this start, plus the first superuser as Sentinly's test admin.
const appEnv = Object.fromEntries(
  readFileSync(join(app, "app.env"), "utf8")
    .split("\n")
    .map((l) => /^([A-Z_]+)=(.*)$/.exec(l))
    .filter(Boolean)
    .map((m) => [m[1], m[2].replace(/^"(.*)"$/, "$1")]),
);
const env = { ...process.env, ...appEnv, SENTINLY_ADMIN_EMAIL: appEnv.FIRST_SUPERUSER, SENTINLY_ADMIN_PASSWORD: appEnv.FIRST_SUPERUSER_PASSWORD };
const url = appEnv.REALAPP_URL;

function sentinly(args) {
  const run = spawnSync(process.execPath, [cli, ...args, "--json", "--yes"], { cwd: backend, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  let json;
  try {
    json = JSON.parse(run.stdout);
  } catch {
    console.error(`sentinly ${args.join(" ")} printed no JSON\n${run.stderr}`);
  }
  return { code: run.status, json };
}

const psql = (sql) => spawnSync("docker", ["exec", "sentinly-realapp-db", "psql", "-U", "postgres", "-d", "app", "-tAc", sql], { encoding: "utf8" }).stdout.trim();
const lockEntries = (file) =>
  readFileSync(join(backend, "sentinly", file), "utf8")
    .split("\n")
    .filter((l) => l.startsWith('{"id"'))
    .map((l) => JSON.parse(l.replace(/,$/, "")));

// 1. init, from nothing: the FastAPI helper reads the app from inside and fills everything in.
rmSync(join(backend, "sentinly.yml"), { force: true });
rmSync(join(backend, "sentinly"), { recursive: true, force: true });
const init = sentinly(["init", "--url", url]);
const yml = existsSync(join(backend, "sentinly.yml")) ? readFileSync(join(backend, "sentinly.yml"), "utf8") : "";
check("init uses the FastAPI helper and leaves nothing to fill in", init.code === 0 && init.json?.helper === "fastapi" && init.json?.blanks?.length === 0, JSON.stringify(init.json?.helperSkipped ?? init.json?.blanks ?? init.code));
check(
  "the helper reads its form login, the is_superuser flag as roles, items and the superuser-only actions",
  yml.includes("login: POST /api/v1/login/access-token") &&
    yml.includes("encoding: form") &&
    yml.includes("roles: [user, superuser]") &&
    yml.includes("set_role_body: { is_superuser: true }") &&
    /items:\n\s+create: POST \/api\/v1\/items\//.test(yml) &&
    yml.includes("GET /api/v1/users/: [superuser]") &&
    yml.includes("- POST /api/v1/password-recovery/{email}"),
);

// 2. What a developer fills in by hand: take the helper's guess for can_access_others, and add a reset.
const guess = "# can_access_others: [superuser]";
check("the helper guesses can_access_others: [superuser]", yml.includes(guess));
writeFileSync(
  join(backend, "sentinly.yml"),
  yml
    .replace(/^# can_access_others: \[superuser\].*\n#.*\n/m, "can_access_others: [superuser]\n")
    .replace(/^# reset:.*$/m, `reset: ${JSON.stringify(`../.venv/bin/python ${join(here, "realapp", "reset.py")}`)}`),
);

// 3. doctor, then a full map.
const doctor = sentinly(["doctor"]);
check("doctor passes, with 2 users and 2 superusers signed up through the app", doctor.code === 0 && JSON.stringify(doctor.json).includes("4 of 4 signed in"), JSON.stringify(doctor.json?.checks?.filter?.((c) => !c.ok) ?? doctor.code));

const started = Date.now();
const { code, json: run } = sentinly(["map", "--no-open"]);
const seconds = Math.round((Date.now() - started) / 1000);
check(`map runs from start to finish, extra passes included, in under 5 minutes (${seconds} s)`, code === 0 && run?.tries?.length > 300 && seconds < 300, `exit ${code}`);

if (run) {
  const entries = lockEntries("sentinly.lock");
  const reds = entries.filter((e) => e.colour === "red").map((e) => `${e.action} ${e.role}>${e.target} ${e.pass}`);
  // The one red is real: in development mode the template adds POST /api/v1/private/users/, which makes users with no sign-in.
  check("the only red is the development-only route that makes users with no sign-in", reds.length === 1 && reds[0] === "POST /api/v1/private/users/ anonymous>none main", reds.join("; "));
  // Confirmed by its repeat, which sends a new email (the route answers 500 on one it has seen).
  const red = entries.find((e) => e.colour === "red");
  check("that red was repeated and happened again: not flaky, not unrepeated", red && !red.flaky && !(red.notes ?? []).includes("not_repeated"), JSON.stringify({ flaky: red?.flaky, notes: red?.notes }));
  const unrepeated = entries.filter((e) => (e.notes ?? []).includes("not_repeated")).map((e) => `${e.action} ${e.role} ${e.pass}`);
  check("no likely hole is left unrepeated", unrepeated.length === 0, unrepeated.join("; "));
  const items = (role, target) => entries.filter((e) => e.pass === "main" && e.role === role && e.target === target && /\/items\/\{id\}$/.test(e.action));
  check("a user can't read, edit or delete another user's item", items("user", "other").length === 3 && items("user", "other").every((e) => e.result === "denied"));
  // Allowed and never red; some are still yellow for another reason (the app sends no Cache-Control).
  check("a superuser acting on others' items isn't red, from can_access_others", items("superuser", "other").length === 3 && items("superuser", "other").every((e) => e.result === "allowed" && e.colour !== "red" && /allowed by can_access_others|cacheable/.test(e.why)));
  // DELETE /users/me runs after every other try: the account it deletes is still there for all of them.
  const tries = run.tries;
  const deleteMe = tries.find((t) => t.action === "DELETE /api/v1/users/me" && t.role === "user");
  const me = tries.filter((t) => t.role === "user" && /^(GET|PATCH) \/api\/v1\/users\/me$/.test(t.action));
  const lost = [...me.filter((t) => t.status !== 200), ...tries.filter((t) => t.target === "own" && t.result === "skipped" && t.action.includes("/items/"))];
  check("DELETE /users/me deletes a live account, and no other try finds its account gone", deleteMe?.status === 200 && me.some((t) => t.pass === "extra_fields") && lost.length === 0, `${deleteMe?.status}; ${lost.map((t) => `${t.pass} ${t.action} ${t.status}`).slice(0, 3).join(", ")}`);
  check("the run leaves nothing: the app holds only its first superuser, and no items", run.leftovers.length === 0 && psql('select count(*) from "user"') === "1" && psql("select count(*) from item") === "0", `${psql('select count(*) from "user"')} users, ${psql("select count(*) from item")} items, ${run.leftovers.join("; ")}`);
  check("no secrets in the lock file or the raw results", !readFileSync(join(backend, "sentinly", "sentinly.lock"), "utf8").includes(appEnv.FIRST_SUPERUSER_PASSWORD) && !JSON.stringify(run).includes(appEnv.FIRST_SUPERUSER_PASSWORD));

  // 4. A second map on the same code gives the same lock, byte for byte.
  const again = sentinly(["map", "--no-open"]);
  const same = existsSync(join(backend, "sentinly", "sentinly.lock.new")) && readFileSync(join(backend, "sentinly", "sentinly.lock.new"), "utf8") === readFileSync(join(backend, "sentinly", "sentinly.lock"), "utf8");
  check("a second map gives the same lock file, byte for byte", again.code === 0 && same);
  const check0 = sentinly(["check"]);
  check("check on the same code finds no changes and exits 0", check0.code === 0, `exit ${check0.code}`);
}

finish();
