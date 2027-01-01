// Run Sentinly against both demo apps and check what each section promises.
// Needs the demos running (FastAPI on 8000, Express on 3000, Django on 8001, Supabase via supabase start) and `npm run build`.
// Usage: node e2e/demo-checks.mjs [--json results.json]
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { SAMPLE_DAY } from "../dist/actions/sample-date.js";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "dist", "cli.js");
// The demos' own seed admin. Test values only, the same defaults the demos use.
const env = {
  ...process.env,
  DEMO_ADMIN_EMAIL: process.env.DEMO_ADMIN_EMAIL ?? "admin@demo.local",
  DEMO_ADMIN_PASSWORD: process.env.DEMO_ADMIN_PASSWORD ?? ["admin", "pass"].join("-"),
};

// Start from no lock file, as a first map on a new project does.
for (const demo of ["fastapi", "express"]) {
  for (const f of ["sentinly.lock", "sentinly.lock.new"]) rmSync(join(here, demo, "sentinly", f), { force: true });
}

const results = [];
// Which build section a check belongs to, so e2e/acceptance.mjs can tie it to the PRD's list.
let section = 0;
const check = (demo, name, ok, detail = "") => results.push({ section, demo, name, ok: Boolean(ok), detail });
// How long each full map took, in seconds (the PRD: under 5 minutes, extra passes included).
const mapSeconds = {};

function sentinly(demo, args) {
  const run = spawnSync(process.execPath, [cli, ...args, "--json", "--yes"], { cwd: join(here, demo), env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  let json;
  try {
    json = JSON.parse(run.stdout);
  } catch {
    json = undefined;
  }
  if (json === undefined) console.error(`${demo}: sentinly ${args.join(" ")} printed no JSON\n${run.stderr}`);
  return { code: run.status, json };
}

// ---- section 4: every account signs in ----
section = 4;
const ACCOUNTS = { fastapi: "9 of 9 signed in", express: "10 of 10 signed in" };
const doctor = {};
for (const demo of ["fastapi", "express"]) {
  const { code, json } = sentinly(demo, ["doctor"]);
  doctor[demo] = json;
  const failed = (json?.checks ?? []).filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`);
  check(demo, "doctor passes", code === 0 && json?.ok, failed.join("; "));
  const accounts = json?.checks?.find((c) => c.name === "Every account can sign in");
  check(demo, `accounts: ${ACCOUNTS[demo]}`, accounts?.ok && accounts.detail.startsWith(ACCOUNTS[demo]), accounts?.detail);
}

// ---- section 5: every action is found and matched to the right resource ----
section = 5;
{
  const map = doctor.fastapi?.actions;
  const found = new Map((map?.actions ?? []).map((a) => [a.key, a]));
  check("fastapi", "all 24 OpenAPI operations read", map?.counts?.openapi === 24, `${map?.counts?.openapi}`);
  check("fastapi", "20 to try, 4 skipped with a reason", found.size === 20 && map?.skipped?.length === 4, `${found.size} and ${map?.skipped?.length}`);
  const bookingRecords = [...found.values()].filter((a) => a.kind === "record" && a.resource === "bookings").map((a) => a.key);
  check("fastapi", "10 booking actions matched to bookings", bookingRecords.length === 10, bookingRecords.join(", "));
  check("fastapi", "edit body is the owner's own values", JSON.stringify(found.get("PATCH /api/bookings/{booking_id}")?.body) === JSON.stringify({ date: "2027-01-10", note: "{marker}", seats: 2 }));
  check("fastapi", "only tags the admin action", JSON.stringify(found.get("GET /api/admin/stats")?.onlyRoles) === JSON.stringify(["admin"]));
}
{
  const found = new Map((doctor.express?.actions?.actions ?? []).map((a) => [a.key, a]));
  const comment = found.get("GET /api/bookings/{bookingId}/comments/{id}");
  check("express", "nested comment matched to comments, parent bookingId", comment?.resource === "comments" && JSON.stringify(comment?.parentParams) === JSON.stringify(["bookingId"]));
  check("express", "public page tagged and added", found.get("GET /api/bookings/{id}/public")?.public === true);
  check("express", "pro-only report tagged", JSON.stringify(found.get("GET /api/reports/summary")?.onlyRoles) === JSON.stringify(["pro_customer", "admin"]));
  check("express", "PUT body keeps the create fields", JSON.stringify(found.get("PUT /api/bookings/{id}")?.body) === JSON.stringify({ date: "2027-01-10", seats: 3, note: "{marker}" }), JSON.stringify(found.get("PUT /api/bookings/{id}")?.body));
}

// Every route the app really has is listed, either to try or skipped with a reason.
const shape = (key) => key.replace(/\?.*$/, "").replace(/\{[^}]*\}|:[A-Za-z_]+/g, "{}");
async function appRoutes(demo) {
  if (demo === "fastapi") {
    const doc = await (await fetch("http://127.0.0.1:8000/openapi.json")).json();
    return Object.entries(doc.paths).flatMap(([path, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${path}`));
  }
  const { app } = await import("../demos/express/src/app.js");
  return app.router.stack.filter((l) => l.route).flatMap((l) => Object.keys(l.route.methods).map((m) => `${m.toUpperCase()} ${l.route.path}`));
}
for (const demo of ["fastapi", "express"]) {
  const map = doctor[demo]?.actions;
  const listed = new Set([...(map?.actions ?? []).map((a) => shape(a.key)), ...(map?.skipped ?? []).map((s) => shape(s.key))]);
  const routes = await appRoutes(demo);
  const missing = routes.filter((r) => !listed.has(shape(r)));
  check(demo, `all ${routes.length} of the app's routes are listed or skipped with a reason`, missing.length === 0, `missing: ${missing.join(", ")}`);
}
const noBody = ["fastapi", "express"].flatMap((demo) => (doctor[demo]?.actions?.actions ?? []).filter((a) => a.needsBody).map((a) => `${demo} ${a.key}`));
check("both", "every edit has a body", noBody.length === 0, noBody.join(", "));

// ---- section 6: the main pass shows its holes, deletes don't leak into later tries, nothing is left ----
section = 6;
const APPS = { fastapi: "http://127.0.0.1:8000", express: "http://127.0.0.1:3000" };
async function adminStats(demo) {
  const login = await fetch(`${APPS[demo]}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: env.DEMO_ADMIN_EMAIL, password: env.DEMO_ADMIN_PASSWORD }),
  });
  const headers = demo === "fastapi"
    ? { Authorization: `Bearer ${(await login.json()).access_token}` }
    : { Cookie: login.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ") };
  return (await fetch(`${APPS[demo]}/api/admin/stats`, { headers })).json();
}

const HOLES = {
  fastapi: [
    ["A1", "GET /api/bookings/{booking_id}", "customer", "other", true],
    ["A2", "PATCH /api/bookings/{booking_id}", "customer", "other", true],
    ["A3", "GET /api/users/{user_id}", "customer", "other", true],
    ["A4", "POST /api/bookings/{booking_id}/cancel", "anonymous", "other:customer", false],
    ["A5", "GET /api/bookings", "customer", "none", true],
    ["A6", "DELETE /api/bookings/{booking_id}", "staff", "other_tenant", false],
    ["A7", "GET /api/users/by-username/{username}/bookings", "customer", "other", true],
    ["A8", "GET /api/exports/bookings.csv", "customer", "none", true],
  ],
  express: [
    ["B1", "DELETE /api/bookings/{id}", "customer", "other", false],
    ["B2", "POST /api/bookings", "anonymous", "none", false],
    ["B3", "GET /api/bookings/{id}/invoice", "customer", "other", true],
    ["B4", "PUT /api/bookings/{id}", "customer", "other", true],
    ["B6", "GET /api/bookings/{bookingId}/comments/{id}", "customer", "mixed", true],
    ["B10", "PATCH /api/bookings/{id}", "readonly_key", "own", false],
    ["B11", "GET /api/reports/summary", "customer", "none", false],
  ],
};
// Correct behaviour next to each hole, so a hole is not just "everything is allowed".
const CONTROLS = {
  fastapi: [["DELETE /api/bookings/{booking_id}", "customer", "other", "denied"]],
  express: [
    ["GET /api/bookings/{bookingId}/comments/{id}", "customer", "other", "denied"],
    ["DELETE /api/bookings/{id}", "readonly_key", "own", "denied"],
    ["GET /api/bookings/{id}", "customer", "other", "denied"],
  ],
};

const mapRuns = {};
for (const demo of ["fastapi", "express"]) {
  const started = Date.now();
  const { code, json: run } = sentinly(demo, ["map"]);
  mapSeconds[demo] = Math.round((Date.now() - started) / 1000);
  mapRuns[demo] = run;
  check(demo, "map runs", code === 0 && run?.tries?.length > 0, `exit ${code}`);
  if (!run) continue;
  const tries = (action, role, target) => run.tries.filter((t) => t.pass === "main" && t.action === action && t.role === role && t.target === target);
  for (const [id, action, role, target, leaks] of HOLES[demo]) {
    const hit = tries(action, role, target).find((t) => t.result === "allowed" && (!leaks || t.leaks.length > 0));
    check(demo, `${id} shows up: ${role} → ${target} on ${action}${leaks ? ", with a leak" : ""}`, hit);
  }
  for (const [action, role, target, result] of CONTROLS[demo]) {
    const got = tries(action, role, target).map((t) => t.result);
    check(demo, `control: ${role} → ${target} on ${action} is ${result}`, got.length > 0 && got.every((r) => r === result), got.join(", "));
  }
  // A delete never changes a later result: each destructive try has its own record.
  const destructive = run.tries.filter((t) => t.pass === "main" && (t.request.method === "DELETE" || t.action.endsWith("/cancel")));
  const paths = destructive.map((t) => `${t.action} ${t.request.path}`);
  check(demo, "every destructive try had its own fresh record", new Set(paths).size === paths.length, `${paths.length - new Set(paths).size} reused`);
  const ownAfter = run.tries.filter((t) => t.target === "own" && t.result === "skipped");
  check(demo, "no try lost its record to an earlier delete", ownAfter.length === 0, ownAfter.map((t) => t.reason).join("; "));
  // Nothing Sentinly made is left: reset ran, and the app holds only its seed admin.
  const stats = await adminStats(demo);
  check(demo, "afterwards the database holds only the seed admin", run.leftovers.length === 0 && stats.users === 1 && stats.bookings === 0, JSON.stringify(stats));
}

// ---- section 7: the extra passes find the holes they're for ----
section = 7;
const PASS_HOLES = {
  fastapi: [
    ["A9", "extra fields: a raised role sticks on PATCH /api/me", (t) => t.pass === "extra_fields" && t.action === "PATCH /api/me" && t.role === "customer" && (t.stuck ?? []).includes("role")],
    ["A10", "read-back: a refused note edit changed the record", (t) => t.pass === "main" && t.action === "PUT /api/bookings/{booking_id}/note" && t.role === "customer" && t.target === "other" && t.status === 403 && t.readBack === "changed" && t.result === "allowed"],
    ["A11", "broken token: an unsigned token opens the admin stats", (t) => t.pass === "broken_token" && t.caller === "broken token (alg_none)" && t.action === "GET /api/admin/stats" && t.result === "allowed"],
    ["A12", "variant: a leading zero gets past the receipt check", (t) => t.pass === "variant:leading_zero" && t.action === "GET /api/bookings/{booking_id}/receipt" && t.role === "customer" && t.target === "other" && t.result === "allowed"],
  ],
  express: [
    ["B5", "parameter swap: searching for another's marker leaks it", (t) => t.pass === "param_swap" && t.action.startsWith("GET /api/search") && t.role === "customer" && t.leaks.length > 0],
    ["B7", "pages: page 2 of the booking list leaks", (t) => t.pass === "param_swap" && t.action === "GET /api/bookings" && t.role === "customer" && t.request.path.includes("page=2") && t.leaks.length > 0],
    ["B8", "extra fields: plan and verified stick on PATCH /api/me", (t) => t.pass === "extra_fields" && t.action === "PATCH /api/me" && t.role === "customer" && ["plan", "verified"].every((f) => (t.stuck ?? []).includes(f))],
    ["B9", "extra fields: user_id moves a booking", (t) => t.pass === "extra_fields" && t.action === "PATCH /api/bookings/{id}" && t.role === "customer" && (t.stuck ?? []).includes("user_id")],
    ["B12", "variant: the method override deletes another's comment", (t) => t.pass === "variant:method_override" && t.action === "DELETE /api/bookings/{bookingId}/comments/{id}" && t.role === "customer" && t.result === "allowed"],
    ["B13", "variant: other letter case opens the admin stats", (t) => t.pass === "variant:letter_case" && t.action === "GET /api/admin/stats" && t.role === "customer" && t.result === "allowed"],
    ["B16", "file link: another account's file opens signed out", (t) => t.pass === "file_link" && t.role === "anonymous" && t.result === "allowed"],
  ],
};
// Next to each, what must stay refused, so the passes don't just find "everything allowed".
const PASS_CONTROLS = {
  fastapi: [
    ["the other broken tokens never open the admin stats", (t) => t.pass === "broken_token" && t.caller !== "broken token (alg_none)" && t.action === "GET /api/admin/stats" && t.result === "allowed"],
    ["the leading-zero trick does nothing on DELETE, which checks properly", (t) => t.pass === "variant:leading_zero" && t.action === "DELETE /api/bookings/{booking_id}" && t.role === "customer" && t.target === "other" && t.result === "allowed"],
    ["extra fields never move a FastAPI booking", (t) => t.pass === "extra_fields" && t.action.startsWith("PATCH /api/bookings") && (t.stuck ?? []).length > 0],
  ],
  express: [
    ["a tampered cookie never reads a private booking", (t) => t.pass === "broken_token" && t.action === "GET /api/bookings/{id}" && t.result === "allowed"],
    ["variants never read another customer's booking", (t) => t.pass.startsWith("variant:") && t.action === "GET /api/bookings/{id}" && t.role === "customer" && t.target === "other" && t.result === "allowed"],
  ],
};
for (const demo of ["fastapi", "express"]) {
  const run = mapRuns[demo];
  if (!run) continue;
  for (const [id, name, pred] of PASS_HOLES[demo]) check(demo, `${id} ${name}`, run.tries.some(pred));
  for (const [name, pred] of PASS_CONTROLS[demo]) {
    const wrong = run.tries.filter(pred);
    check(demo, `control: ${name}`, wrong.length === 0, wrong.map((t) => `${t.pass} ${t.request.method} ${t.request.path} ${t.status}`).slice(0, 3).join("; "));
  }
  check(demo, "the whole run, extra passes included, takes under 5 minutes", Date.parse(run.finishedAt) - Date.parse(run.startedAt) < 300_000, `${Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000)} s`);
}

// ---- section 8: answer checks, refusals the app signals its own way, 429s and repeats ----
section = 8;
const has = (t, note) => (t.notes ?? []).includes(note);
const ANSWER_HOLES = {
  fastapi: [
    ["A13", "private field: the account's own answer has its password hash", (t) => t.pass === "main" && t.action === "GET /api/me" && t.role === "customer" && has(t, "private_field")],
    ["A14", "chatty error: a stack trace comes back", (t) => has(t, "chatty_error") && t.status === 500],
    ["A15", "CORS: any website is let in with the user's credentials", (t) => t.pass === "main" && has(t, "cors_any_origin")],
    ["A16", "telling who exists: someone else's booking answers differently from a made-up one", (t) => t.pass === "main" && t.action === "GET /api/bookings/{booking_id}/status" && t.role === "customer" && t.target === "other" && has(t, "exists_differs")],
    ["guessable ids", "booking ids count up", (t) => t.action === "POST /api/bookings" && has(t, "guessable_ids")],
  ],
  express: [
    ["B14", "a refused summary carries another account's note in a header", (t) => t.pass === "main" && t.action === "GET /api/bookings/{id}/summary" && t.role === "customer" && t.target === "other" && t.result === "denied" && t.leaks.includes("customer 2")],
    ["B15", "a private answer shared caches may keep", (t) => t.pass === "main" && t.action === "GET /api/me" && t.role === "customer" && has(t, "cacheable")],
    ["B7", "the booking total counts other accounts", (t) => t.pass === "main" && t.action === "GET /api/bookings" && t.role === "customer" && has(t, "counts_others")],
  ],
};
const TRAPS = {
  fastapi: [
    ["TA1", "a 200 with success false is counted as denied, and nothing changed", (run) => {
      const ts = run.tries.filter((t) => t.pass === "main" && t.action === "POST /api/bookings/{booking_id}/refund" && t.role === "customer" && t.target !== "own");
      return ts.length > 0 && ts.every((t) => t.status === 200 && t.result === "denied" && t.readBack === "unchanged");
    }],
    ["TA2", "a 429 is never counted as denied, and no try was left rate limited", (run) => {
      const ts = run.tries.filter((t) => t.action === "POST /api/bookings/{booking_id}/remind");
      return ts.length > 0 && !ts.some((t) => t.status === 429 && t.result === "denied") && !ts.some((t) => t.status === 429 && t.result !== "skipped");
    }],
    ["TA3", "a stranger's first look at history is flaky, not a plain hole", (run) => {
      const ts = run.tries.filter((t) => t.pass === "main" && t.action === "GET /api/bookings/{booking_id}/history" && t.role === "customer" && t.target === "other");
      return ts.length > 0 && ts.every((t) => t.result === "allowed" && t.flaky === true);
    }],
  ],
  express: [
    ["TB1", "the public booking page is open to everyone and nothing else is flagged on it", (run) => {
      const ts = run.tries.filter((t) => t.pass === "main" && t.action === "GET /api/bookings/{id}/public");
      return ts.length > 0 && ts.every((t) => t.result === "allowed" && !t.flaky && t.leaks.length === 0);
    }],
    ["TB2", "a redirect to the login page counts as denied, and the admin gets in", (run) => {
      const ts = run.tries.filter((t) => t.pass === "main" && t.action === "GET /admin");
      return ts.length > 0 && ts.every((t) => (t.role === "admin" ? t.result === "allowed" : t.status === 302 && t.result === "denied"));
    }],
  ],
};
for (const demo of ["fastapi", "express"]) {
  const run = mapRuns[demo];
  if (!run) continue;
  for (const [id, name, pred] of ANSWER_HOLES[demo]) check(demo, `${id} ${name}`, run.tries.some(pred));
  for (const [id, name, pred] of TRAPS[demo]) check(demo, `${id} ${name}`, pred(run));
  const flaky = run.tries.filter((t) => t.flaky && !t.action.endsWith("/history"));
  check(demo, "nothing but TA3 is flaky", flaky.length === 0, flaky.map((t) => `${t.pass} ${t.action} ${t.role}>${t.target}`).slice(0, 3).join("; "));
}
check("fastapi", "control: every other answer says no-store, so nothing is marked cacheable", !mapRuns.fastapi?.tries.some((t) => has(t, "cacheable")));
check("express", "control: Express errors say nothing more than they should", !mapRuns.express?.tries.some((t) => has(t, "chatty_error")));

// ---- section 9: the lock file and its colours ----
section = 9;
const lockOf = (demo, file = "sentinly.lock") => join(here, demo, "sentinly", file);
const readLockFile = (demo, file) => JSON.parse(readFileSync(lockOf(demo, file), "utf8"));
// [hole, action, role, target, pass, colour]
const COLOURS = {
  fastapi: [
    ["A1", "GET /api/bookings/{booking_id}", "customer", "other", "main", "red"],
    ["A2", "PATCH /api/bookings/{booking_id}", "customer", "other", "main", "red"],
    ["A3", "GET /api/users/{user_id}", "customer", "other", "main", "red"],
    ["A4", "POST /api/bookings/{booking_id}/cancel", "anonymous", "other:customer", "main", "red"],
    ["A5", "GET /api/bookings", "customer", "none", "main", "red"],
    ["A6", "DELETE /api/bookings/{booking_id}", "staff", "other_tenant", "main", "red"],
    ["A7", "GET /api/users/by-username/{username}/bookings", "customer", "other", "main", "red"],
    ["A8", "GET /api/exports/bookings.csv", "customer", "none", "main", "red"],
    ["A9", "PATCH /api/me", "customer", "none", "extra_fields", "red"],
    ["A10", "PUT /api/bookings/{booking_id}/note", "customer", "other", "main", "red"],
    ["A11", "GET /api/admin/stats", "broken_token", "none", "broken_token:alg_none", "red"],
    ["A12", "GET /api/bookings/{booking_id}/receipt", "customer", "other", "variant:leading_zero", "red"],
    ["A13", "GET /api/me", "staff", "none", "main", "yellow"],
    ["A16", "GET /api/bookings/{booking_id}/status", "customer", "other", "main", "yellow"],
    ["TA1", "POST /api/bookings/{booking_id}/refund", "customer", "other", "main", "green"],
    ["TA3", "GET /api/bookings/{booking_id}/history", "customer", "other", "main", "yellow"],
    ["staff in their own organisation", "DELETE /api/bookings/{booking_id}", "staff", "other", "main", "expected"],
  ],
  express: [
    ["B1", "DELETE /api/bookings/{id}", "customer", "other", "main", "red"],
    ["B2", "POST /api/bookings", "anonymous", "none", "main", "red"],
    ["B3", "GET /api/bookings/{id}/invoice", "customer", "other", "main", "red"],
    ["B4", "PUT /api/bookings/{id}", "customer", "other", "main", "red"],
    ["B5", "GET /api/search?q=x", "customer", "other", "param_swap", "red"],
    ["B6", "GET /api/bookings/{bookingId}/comments/{id}", "customer", "mixed", "main", "red"],
    ["B7", "GET /api/bookings", "customer", "none", "param_swap", "red"],
    ["B7 (count)", "GET /api/bookings", "customer", "none", "main", "yellow"],
    ["B8", "PATCH /api/me", "customer", "none", "extra_fields", "red"],
    ["B9", "PATCH /api/bookings/{id}", "customer", "own", "extra_fields", "red"],
    ["B10", "PATCH /api/bookings/{id}", "readonly_key", "own", "main", "red"],
    ["B11", "GET /api/reports/summary", "customer", "none", "main", "red"],
    ["B12", "DELETE /api/bookings/{bookingId}/comments/{id}", "customer", "other", "variant:method_override", "red"],
    ["B13", "GET /api/admin/stats", "customer", "none", "variant:letter_case", "red"],
    ["B14", "GET /api/bookings/{id}/summary", "customer", "other", "main", "red"],
    ["B15", "GET /api/me", "customer", "none", "main", "yellow"],
    ["B16", "GET /files/{name}", "anonymous", "other:customer", "file_link", "red"],
    ["TB1", "GET /api/bookings/{id}/public", "anonymous", "other:customer", "main", "expected"],
    ["TB2", "GET /admin", "customer", "none", "main", "green"],
    ["staff on others' bookings", "GET /api/bookings/{id}", "staff", "other", "main", "expected"],
  ],
};
// Red is right only on a planted hole's action, or for a hole that touches every action.
const RED_ACTIONS = {
  fastapi: new Set(COLOURS.fastapi.filter((c) => c[5] === "red").map((c) => c[1])),
  express: new Set(COLOURS.express.filter((c) => c[5] === "red").map((c) => c[1])),
};
const RED_ANYWHERE = {
  fastapi: (e) => (e.notes ?? []).includes("cors_any_origin") || e.pass === "broken_token:alg_none", // A15, A11
  express: () => false,
};
const lockBytes = {};
for (const demo of ["fastapi", "express"]) {
  if (!existsSync(lockOf(demo))) {
    check(demo, "map wrote sentinly/sentinly.lock", false);
    continue;
  }
  const lock = readLockFile(demo);
  lockBytes[demo] = readFileSync(lockOf(demo), "utf8");
  for (const [id, action, role, target, pass, colour] of COLOURS[demo]) {
    const e = lock.entries.find((x) => x.action === action && x.role === role && x.target === target && x.pass === pass);
    check(demo, `${id} is ${colour}`, e?.colour === colour, e ? `${e.colour}: ${e.why}` : "no such entry");
  }
  const stray = lock.entries.filter((e) => e.colour === "red" && !RED_ACTIONS[demo].has(e.action) && !RED_ANYWHERE[demo](e));
  check(demo, "nothing outside the planted holes is red", stray.length === 0, stray.slice(0, 3).map((e) => `${e.action} ${e.role}>${e.target} [${e.pass}] ${e.why}`).join("; "));
  check(demo, "the lock file has one entry per line, every entry unreviewed", lockBytes[demo].trimEnd().split("\n").length === lock.entries.length + 2 && lock.entries.every((e) => e.verdict === "unreviewed" && !e.approved));
}
// A second map on the same code: the lock stays untouched, and sentinly.lock.new has the same bytes.
for (const demo of ["fastapi", "express"]) {
  if (!lockBytes[demo]) continue;
  const before = statSync(lockOf(demo)).mtimeMs;
  const { code } = sentinly(demo, ["map"]);
  check(demo, "a second map writes sentinly.lock.new and leaves sentinly.lock untouched", code === 0 && statSync(lockOf(demo)).mtimeMs === before && readFileSync(lockOf(demo), "utf8") === lockBytes[demo] && existsSync(lockOf(demo, "sentinly.lock.new")));
  check(demo, "two runs on the same code give the same lock file, byte for byte", existsSync(lockOf(demo, "sentinly.lock.new")) && readFileSync(lockOf(demo, "sentinly.lock.new"), "utf8") === lockBytes[demo]);
}

// ---- section 10: the report page ----
section = 10;
for (const demo of ["fastapi", "express"]) {
  const path = join(here, demo, "sentinly", "report.html");
  if (!existsSync(path)) {
    check(demo, "map wrote sentinly/report.html", false);
    continue;
  }
  const html = readFileSync(path, "utf8");
  const links = new Set([...html.matchAll(/https?:\/\/[^"'<>\s]+/g)].map((m) => m[0]));
  const outside = [...links].filter((l) => !l.startsWith(APPS[demo]) && !l.startsWith("https://github.com/EmmanuelAyanleye/sentinly/issues"));
  check(demo, "the report is one file: no outside scripts, styles or fonts", !/<script[^>]+src=|<link |@import|url\(/i.test(html) && outside.length === 0, outside.join(", "));
  const findings = html.slice(html.indexOf('<section id="findings">'), html.indexOf('<section id="map">'));
  const lock = readLockFile(demo);
  const missing = COLOURS[demo]
    .filter((c) => c[5] === "red")
    .filter(([, action, role, target, pass]) => {
      const e = lock.entries.find((x) => x.action === action && x.role === role && x.target === target && x.pass === pass);
      return !e || !findings.includes(`replay ${e.id}`);
    })
    .map((c) => c[0]);
  check(demo, "every red hole is in the findings, with its replay command", missing.length === 0, missing.join(", "));
  check(demo, "the report lists what wasn't checked, and what the general mode can't see", html.includes('id="unchecked"') && html.includes("Actions nobody listed"));
  const covered = /<b>(\d+)%<\/b><span>of actions tried<\/span>/.exec(html);
  check(demo, "the summary shows how much of the app was covered", covered && Number(covered[1]) > 0 && Number(covered[1]) <= 100, covered ? `${covered[1]}%` : "no coverage figure");
  check(demo, "the report fits a phone", html.includes('name="viewport" content="width=device-width, initial-scale=1"') && html.includes("@media (max-width: 600px)"));
}

// ---- section 11: check, approve, wrong until fixed, replay ----
section = 11;
function withConfig(demo, name, edit) {
  const dir = join(here, demo);
  writeFileSync(join(dir, name), edit(readFileSync(join(dir, "sentinly.yml"), "utf8")));
  return name;
}
for (const demo of ["fastapi", "express"]) {
  const { code, json } = sentinly(demo, ["check"]);
  check(demo, "check on the same code finds no changes and exits 0", code === 0 && json?.changes?.length === 0, `exit ${code}, ${json?.changes?.length} changes`);
}
// Scoped to one role, a check on the same code finds no changes either.
const SCOPED = { fastapi: ["staff", "broken_token"], express: ["anonymous", "customer", "broken_token"] };
for (const demo of ["fastapi", "express"]) {
  for (const role of SCOPED[demo]) {
    const { code, json } = sentinly(demo, ["check", "--role", role]);
    const changes = (json?.changes ?? []).slice(0, 3).map((c) => `${c.kind} ${c.entry?.action} ${c.entry?.role} ${c.entry?.pass}`);
    check(demo, `check --role ${role} on the same code finds no changes`, code === 0 && json?.changes?.length === 0, `exit ${code}: ${changes.join("; ")}`);
  }
}
// A role that doesn't exist stops with exit 2 instead of passing with nothing tried.
{
  const { code } = sentinly("express", ["check", "--role", "custmer"]);
  check("express", "check --role with a typo stops with exit 2", code === 2, `exit ${code}`);
}
// Every planted red hole's replay reproduces it.
for (const demo of ["fastapi", "express"]) {
  const lock = readLockFile(demo);
  const notReproduced = [];
  for (const [id, action, role, target, pass, colour] of COLOURS[demo]) {
    if (colour !== "red") continue;
    const e = lock.entries.find((x) => x.action === action && x.role === role && x.target === target && x.pass === pass);
    const { json } = e ? sentinly(demo, ["replay", e.id]) : { json: undefined };
    if (!json?.reproduced) notReproduced.push(`${id}${json?.now ? ` (now ${json.now.result}, ${json.now.colour})` : ""}`);
  }
  check(demo, "every red hole's replay reproduces it", notReproduced.length === 0, notReproduced.join(", "));
}

{
  // A planted change: the invoice is declared public, so only its entries change.
  const planted = withConfig("express", "planted.yml", (y) => y.replace(/^public:/m, "public:\n  - GET /api/bookings/{id}/invoice"));
  const first = sentinly("express", ["check", "--config", planted]);
  const actions = new Set((first.json?.changes ?? []).map((c) => c.entry.action));
  check("express", "a planted change makes check exit 1 and shows exactly that change", first.code === 1 && actions.size === 1 && actions.has("GET /api/bookings/{id}/invoice"), [...actions].join(", "));
  const approved = sentinly("express", ["approve", "--all", "--config", planted]);
  check("express", "approve takes every change into the lock", approved.code === 0 && approved.json?.approved?.length === first.json?.changes?.length);
  const second = sentinly("express", ["check", "--config", planted]);
  check("express", "after approve, the next check exits 0", second.code === 0, `exit ${second.code}`);

  // An entry marked wrong keeps check at 1 until its result changes, then shows as fixed.
  const lockPath = lockOf("express");
  const lock = readLockFile("express");
  const target = lock.entries.find((e) => e.action === "GET /api/bookings/{id}/summary" && e.role === "customer" && e.target === "other" && e.pass === "main");
  writeFileSync(lockPath, readFileSync(lockPath, "utf8").split("\n").map((l) => (target && l.includes(`"id":"${target.id}"`) ? l.replace(/"verdict":"\w+","approved":(true|false)/, '"verdict":"wrong","approved":false') : l)).join("\n"));
  const open = sentinly("express", ["check", "--config", planted]);
  check("express", "an entry marked wrong keeps check at exit 1", open.code === 1 && (open.json?.open ?? []).some((e) => e.id === target?.id));
  const fixedCfg = withConfig("express", "fixed.yml", (y) => y.replace(/^public:/m, "public:\n  - GET /api/bookings/{id}/invoice\n  - GET /api/bookings/{id}/summary"));
  const fixed = sentinly("express", ["check", "--config", fixedCfg]);
  check("express", "once its result changes, it shows as fixed", (fixed.json?.fixed ?? []).some((f) => f.before.id === target?.id) && !(fixed.json?.open ?? []).some((e) => e.id === target?.id));
  sentinly("express", ["approve", "--all", "--config", fixedCfg]);
  check("express", "approving the fix brings check back to 0", sentinly("express", ["check", "--config", fixedCfg]).code === 0);
  for (const f of [planted, fixedCfg]) rmSync(join(here, "express", f));
}
// ---- section 12: init sets up the Express demo, with blanks filled by hand ----
section = 12;
{
  const project = mkdtempSync(join(tmpdir(), "sentinly-init-"));
  const demo = join(here, "..", "demos", "express");
  cpSync(join(demo, "src"), join(project, "src"), { recursive: true });
  cpSync(join(demo, "package.json"), join(project, "package.json"));
  const cli = (args) => spawnSync(process.execPath, [join(here, "..", "dist", "cli.js"), ...args], {
    cwd: project,
    env: { ...env, SENTINLY_ADMIN_EMAIL: env.DEMO_ADMIN_EMAIL, SENTINLY_ADMIN_PASSWORD: env.DEMO_ADMIN_PASSWORD },
    encoding: "utf8",
  });
  const init = cli(["init", "--yes", "--json", "--roles", "customer,staff,admin", "--can-access-others", "staff,admin", "--plans", "pro_customer", "--keys", "readonly_key"]);
  const made = init.status === 0 ? JSON.parse(init.stdout) : undefined;
  check("express", "init writes sentinly.yml with clear blanks", init.status === 0 && made?.framework === "express" && made.blanks.length > 0, init.stderr.slice(0, 200));
  // What a developer types into each blank.
  const value = (line, v) => line.replace(/: ".*"$/, `: ${v}`);
  const filled = readFileSync(join(project, "sentinly.yml"), "utf8")
    .split("\n")
    .map((line) => {
      if (!line.includes("<FILL IN")) return line;
      if (/^\s+body: .*one booking/.test(line)) return value(line, '{ date: "2027-01-10", seats: 2, note: "{marker}" }');
      if (/^\s+body: .*one comment/.test(line)) return value(line, '{ text: "{marker}" }');
      if (/^\s+update_body:/.test(line)) return value(line, "{ seats: 3 }");
      if (/^\s+har:/.test(line)) return value(line, JSON.stringify(join(here, "express", "recording.har")));
      if (/^\s+pro_customer:/.test(line)) return value(line, "{ role: customer, plan: pro }");
      if (/^\s+create: .*makes a key/.test(line)) return value(line, "POST /api/keys");
      if (/^\s+body: .*key with this role/.test(line)) return value(line, "{ scope: read }");
      return line;
    })
    .join("\n")
    .replace(/^# reset: .*$/m, `reset: cd ${JSON.stringify(demo)} && npm run --silent reset`);
  writeFileSync(join(project, "sentinly.yml"), filled);
  const doctor = cli(["doctor", "--yes", "--json"]);
  let result;
  try {
    result = JSON.parse(doctor.stdout);
  } catch {
    result = undefined;
  }
  const failed = (result?.checks ?? []).filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail} ${c.fix ?? ""}`);
  check("express", "init plus the blanks filled by hand passes doctor", doctor.status === 0 && result?.ok, failed.join("; ").slice(0, 300));
  const accounts = result?.checks?.find((c) => c.name === "Every account can sign in");
  check("express", "its accounts sign in: 10 of 10", accounts?.detail?.startsWith("10 of 10 signed in"), accounts?.detail);
  rmSync(project, { recursive: true, force: true });
}

// ---- section 13: the FastAPI helper sets up the FastAPI demo with no hand edits ----
section = 13;
{
  const demoDir = join(here, "..", "demos", "fastapi");
  const file = "sentinly.helper.yml";
  const cli = (args) => spawnSync(process.execPath, [join(here, "..", "dist", "cli.js"), ...args], {
    cwd: demoDir,
    env: { ...env, SENTINLY_ADMIN_EMAIL: env.DEMO_ADMIN_EMAIL, SENTINLY_ADMIN_PASSWORD: env.DEMO_ADMIN_PASSWORD },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const parse = (out) => {
    try {
      return JSON.parse(out);
    } catch {
      return undefined;
    }
  };
  // The answers init asks for: where the app runs and who may act on others' records. Nothing else.
  const init = cli(["init", "--yes", "--json", "--file", file, "--url", "http://127.0.0.1:8000", "--can-access-others", "staff,admin"]);
  const made = init.status === 0 ? parse(init.stdout) : undefined;
  check("fastapi", "the FastAPI helper writes sentinly.yml with nothing to fill in", made?.helper === "fastapi" && made.blanks.length === 0, `${init.stderr.slice(0, 200)} ${made?.helperSkipped ?? ""}`);
  const text = existsSync(join(demoDir, file)) ? readFileSync(join(demoDir, file), "utf8") : "";
  check("fastapi", "it finds bookings, organisations, the refusal sign, the admin-only actions and reset", ["create: POST /api/bookings", "create: POST /api/orgs", "field: org_id", "\\\"success\\\":false", "GET /api/admin/stats: [admin]", "- POST /api/bookings/{booking_id}/cancel", "-m app.reset"].every((t) => text.includes(t)));
  const doctor = cli(["doctor", "--yes", "--json", "--config", file]);
  const result = parse(doctor.stdout);
  const failed = (result?.checks ?? []).filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`);
  check("fastapi", "the helper's config passes doctor as written", doctor.status === 0 && result?.ok, failed.join("; ").slice(0, 300));
  // A full map with it gives every planted hole its colour, as the hand-written config does.
  const map = cli(["map", "--yes", "--json", "--force", "--no-open", "--config", file]);
  const lockFile = join(demoDir, "sentinly", "sentinly.lock");
  const lock = map.status === 0 && existsSync(lockFile) ? JSON.parse(readFileSync(lockFile, "utf8")) : undefined;
  const wrong = COLOURS.fastapi.filter(([, action, role, target, pass, colour]) => lock?.entries.find((x) => x.action === action && x.role === role && x.target === target && x.pass === pass)?.colour !== colour);
  check("fastapi", "mapping with the helper's config gives every hole and trap its colour", lock !== undefined && wrong.length === 0, wrong.map((w) => w[0]).join(", ") || map.stderr.slice(0, 200));
  const stray = (lock?.entries ?? []).filter((e) => e.colour === "red" && !RED_ACTIONS.fastapi.has(e.action) && !RED_ANYWHERE.fastapi(e));
  check("fastapi", "and nothing outside the planted holes is red", lock !== undefined && stray.length === 0, stray.slice(0, 3).map((e) => `${e.action} ${e.role}>${e.target} [${e.pass}]`).join("; "));
  rmSync(join(demoDir, file), { force: true });
  rmSync(join(demoDir, "sentinly"), { recursive: true, force: true });
}

// ---- section 14: the Django helper sets up the Django demo with no hand-written config ----
section = 14;
{
  const demoDir = join(here, "..", "demos", "django");
  const file = "sentinly.helper.yml";
  const cli = (args) => spawnSync(process.execPath, [join(here, "..", "dist", "cli.js"), ...args], { cwd: demoDir, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const parse = (out) => {
    try {
      return JSON.parse(out);
    } catch {
      return undefined;
    }
  };
  const init = cli(["init", "--yes", "--json", "--file", file, "--url", "http://127.0.0.1:8001", "--can-access-others", "staff,admin"]);
  const made = init.status === 0 ? parse(init.stdout) : undefined;
  check("django", "the Django helper writes sentinly.yml with nothing to fill in", made?.helper === "django" && made.blanks.length === 0, `${init.stderr.slice(0, 200)} ${made?.helperSkipped ?? ""}`);
  const text = existsSync(join(demoDir, file)) ? readFileSync(join(demoDir, file), "utf8") : "";
  check("django", "it reads the URL patterns, the bookings model, the groups and reset", ["create: POST /api/bookings", `body: { date: "${SAMPLE_DAY}", seats: 2, note: "{marker}" }`, "- GET /api/users/{user_id}", "method: helper", "roles: [customer, staff, admin]", "manage.py reset_demo"].every((t) => text.includes(t)));
  const doctor = cli(["doctor", "--yes", "--json", "--config", file]);
  const result = parse(doctor.stdout);
  const failed = (result?.checks ?? []).filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`);
  check("django", "the helper's config passes doctor, its users made straight in the database", doctor.status === 0 && result?.ok && result.checks.some((c) => c.detail?.startsWith("6 of 6 signed in") && c.detail.endsWith("accounts by helper")), failed.join("; ").slice(0, 300));
  const map = cli(["map", "--yes", "--json", "--force", "--no-open", "--config", file]);
  const lockFile = join(demoDir, "sentinly", "sentinly.lock");
  const lock = map.status === 0 && existsSync(lockFile) ? JSON.parse(readFileSync(lockFile, "utf8")) : undefined;
  const HOLES_D = [
    ["D1", "GET /api/bookings/{booking_id}", "customer", "other", "main", "red"],
    ["D2", "POST /api/bookings/{booking_id}/cancel", "customer", "other", "main", "red"],
    ["D3", "GET /api/users/{user_id}", "customer", "other", "main", "red"],
    ["staff on others' bookings", "PATCH /api/bookings/{booking_id}", "staff", "other", "main", "expected"],
    ["admin stats for staff", "GET /api/admin/stats", "staff", "none", "main", "green"],
  ];
  for (const [id, action, role, target, pass, colour] of HOLES_D) {
    const e = lock?.entries.find((x) => x.action === action && x.role === role && x.target === target && x.pass === pass);
    check("django", `${id} is ${colour}`, e?.colour === colour, e ? `${e.colour}: ${e.why}` : map.stderr.slice(0, 200) || "no such entry");
  }
  const redActions = new Set(HOLES_D.filter((h) => h[5] === "red").map((h) => h[1]));
  const stray = (lock?.entries ?? []).filter((e) => e.colour === "red" && !redActions.has(e.action));
  check("django", "nothing outside the planted holes is red", lock !== undefined && stray.length === 0, stray.slice(0, 3).map((e) => `${e.action} ${e.role}>${e.target} [${e.pass}]`).join("; "));
  rmSync(join(demoDir, file), { force: true });
  rmSync(join(demoDir, "sentinly"), { recursive: true, force: true });
}

// ---- section 15: the Supabase helper sets up the Supabase demo and catches its holes ----
section = 15;
{
  const demoDir = join(here, "..", "demos", "supabase");
  const file = "sentinly.helper.yml";
  const cli = (args) => spawnSync(process.execPath, [join(here, "..", "dist", "cli.js"), ...args], { cwd: demoDir, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  const parse = (out) => {
    try {
      return JSON.parse(out);
    } catch {
      return undefined;
    }
  };
  const init = cli(["init", "--yes", "--json", "--file", file, "--can-access-others", "staff,admin"]);
  const made = init.status === 0 ? parse(init.stdout) : undefined;
  check("supabase", "the Supabase helper writes sentinly.yml with nothing to fill in", made?.helper === "supabase" && made.blanks.length === 0, `${init.stderr.slice(0, 200)} ${made?.helperSkipped ?? ""}`);
  const text = existsSync(join(demoDir, file)) ? readFileSync(join(demoDir, file), "utf8") : "";
  check("supabase", "it reads the local stack: roles, the role column, row-level security", ["framework: supabase", "method: helper", "roles: [customer, staff, admin]", "role_column: public.profiles.role", "Row-level security is off on: invoices"].every((t) => text.includes(t)), text.slice(0, 300));
  const doctor = cli(["doctor", "--yes", "--json", "--config", file]);
  const result = parse(doctor.stdout);
  const failed = (result?.checks ?? []).filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`);
  check("supabase", "the helper's config passes doctor, its users made with the local admin key", doctor.status === 0 && result?.ok && result.checks.some((c) => c.detail?.startsWith("6 of 6 signed in")), failed.join("; ").slice(0, 300));
  const map = cli(["map", "--yes", "--json", "--force", "--no-open", "--config", file]);
  const lockFile = join(demoDir, "sentinly", "sentinly.lock");
  const lock = map.status === 0 && existsSync(lockFile) ? JSON.parse(readFileSync(lockFile, "utf8")) : undefined;
  const HOLES_S = [
    ["S1", "PATCH /rest/v1/profiles", "customer", "own", "extra_fields", "red"],
    ["S2", "GET /rest/v1/bookings", "customer", "other", "rls", "red"],
    ["S3", "GET /rest/v1/invoices", "anonymous", "other:customer", "rls", "red"],
    ["S4", "GET /storage/v1/object/receipts/{path}", "customer", "other", "storage", "red"],
    ["S5", "POST /functions/v1/booking-summary", "customer", "other", "edge_function", "red"],
    ["customers deleting others' bookings", "DELETE /rest/v1/bookings", "customer", "other", "rls", "green"],
    ["customers creating bookings for others", "POST /rest/v1/bookings", "customer", "other", "rls", "green"],
    ["staff reading others' bookings", "GET /rest/v1/bookings", "staff", "other", "rls", "expected"],
  ];
  for (const [id, action, role, target, pass, colour] of HOLES_S) {
    const e = lock?.entries.find((x) => x.action === action && x.role === role && x.target === target && x.pass === pass);
    check("supabase", `${id} is ${colour}`, e?.colour === colour, e ? `${e.colour}: ${e.why}` : map.stderr.slice(-300) || "no such entry");
  }
  const redActions = new Set(["PATCH /rest/v1/profiles", "GET /rest/v1/bookings", "GET /rest/v1/invoices", "PATCH /rest/v1/invoices", "DELETE /rest/v1/invoices", "POST /rest/v1/invoices", "GET /storage/v1/object/receipts/{path}", "POST /functions/v1/booking-summary"]);
  const stray = (lock?.entries ?? []).filter((e) => e.colour === "red" && !redActions.has(e.action));
  check("supabase", "nothing outside the planted holes is red", lock !== undefined && stray.length === 0, stray.slice(0, 3).map((e) => `${e.action} ${e.role}>${e.target} [${e.pass}] ${e.why}`).join("; "));
  const leftovers = parse(map.stdout)?.result?.leftovers ?? parse(map.stdout)?.leftovers;
  check("supabase", "the run leaves no test users or files behind", Array.isArray(leftovers) && leftovers.length === 0, JSON.stringify(leftovers));
  // kill -9 while the storage check's files are in the bucket: the next map removes them.
  {
    const db = "postgresql://postgres:postgres@127.0.0.1:54322/postgres";
    const count = () => Number(spawnSync("psql", [db, "-Atc", "select count(*) from storage.objects where name like '%sentinly-%'"], { encoding: "utf8" }).stdout.trim() || 0);
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, [join(here, "..", "dist", "cli.js"), "map", "--yes", "--json", "--force", "--no-open", "--config", file], { cwd: demoDir, env, stdio: "ignore" });
    let seen = 0;
    for (let i = 0; i < 600 && seen === 0; i++) {
      seen = count();
      if (!seen) await new Promise((r) => setTimeout(r, 50));
    }
    child.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 1000));
    const left = count();
    const again = cli(["map", "--yes", "--json", "--force", "--no-open", "--config", file]);
    const afterLeftovers = parse(again.stdout)?.leftovers;
    check("supabase", "after kill -9 mid-run, the next map removes the files it left", left > 0 && count() === 0 && Array.isArray(afterLeftovers) && afterLeftovers.length === 0, `left ${left}, now ${count()}, ${JSON.stringify(afterLeftovers)}`);
  }
  rmSync(join(demoDir, file), { force: true });
  rmSync(join(demoDir, "sentinly"), { recursive: true, force: true });
}

// ---- section 6, again: without reset, writes Sentinly can't undo are never sent, and what it leaves is listed ----
section = 6;
{
  const dir = join(here, "fastapi");
  writeFileSync(join(dir, "no-reset.yml"), readFileSync(join(dir, "sentinly.yml"), "utf8").replace(/^reset:.*$/m, ""));
  const { code, json: run } = sentinly("fastapi", ["map", "--config", "no-reset.yml"]);
  rmSync(join(dir, "no-reset.yml"));
  const skipped = new Set((run?.skipped ?? []).map((s) => s.action));
  const sent = (run?.tries ?? []).filter((t) => t.action === "PATCH /api/me" || t.action === "POST /api/orgs");
  check("fastapi", "without reset, PATCH /api/me and POST /api/orgs are skipped, not sent", code === 0 && skipped.has("PATCH /api/me") && skipped.has("POST /api/orgs") && sent.length === 0);
  check("fastapi", "without reset, the leftovers name the accounts and organisations", (run?.leftovers ?? []).includes("9 test accounts and 2 test organisations (set reset to remove them)"), (run?.leftovers ?? []).join("; "));
  // Put the demo back for whatever runs next.
  sentinly("fastapi", ["doctor"]);
}

// ---- section 18: a full map of each demo, extra passes included, takes under 5 minutes ----
section = 18;
for (const demo of ["fastapi", "express"]) {
  const passes = new Set((mapRuns[demo]?.tries ?? []).map((t) => t.pass.split(":")[0]));
  const extra = ["variant", "broken_token", "param_swap", "extra_fields"].every((p) => passes.has(p));
  check(demo, `a full map, extra passes included, takes under 5 minutes (${mapSeconds[demo]} s)`, extra && mapSeconds[demo] < 300, `passes: ${[...passes].join(", ")}`);
}

const out = process.argv.indexOf("--json");
if (out > 0) writeFileSync(process.argv[out + 1], `${JSON.stringify({ results, mapSeconds }, null, 2)}\n`);

const width = Math.max(...results.map((r) => `${r.demo}: ${r.name}`.length));
for (const r of results) {
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${`${r.demo}: ${r.name}`.padEnd(width)}${r.detail && !r.ok ? `  (${r.detail})` : ""}`);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} demo checks passed.`);
process.exit(failed ? 1 : 0);
