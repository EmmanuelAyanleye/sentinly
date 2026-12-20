// Run Sentinly against both demo apps and check what each section promises.
// Needs both demos running (FastAPI on 8000, Express on 3000) and `npm run build`.
// Usage: node e2e/demo-checks.mjs
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "dist", "cli.js");
// The demos' own seed admin. Test values only, the same defaults the demos use.
const env = {
  ...process.env,
  DEMO_ADMIN_EMAIL: process.env.DEMO_ADMIN_EMAIL ?? "admin@demo.local",
  DEMO_ADMIN_PASSWORD: process.env.DEMO_ADMIN_PASSWORD ?? ["admin", "pass"].join("-"),
};

const results = [];
const check = (demo, name, ok, detail = "") => results.push({ demo, name, ok: Boolean(ok), detail });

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
  check("express", "pro-only report tagged", JSON.stringify(found.get("GET /api/reports/summary")?.onlyRoles) === JSON.stringify(["pro_customer", "staff", "admin"]));
  check("express", "PUT body keeps the create fields", JSON.stringify(found.get("PUT /api/bookings/{id}")?.body) === JSON.stringify({ date: "2027-01-10", seats: 3, note: "{marker}" }), JSON.stringify(found.get("PUT /api/bookings/{id}")?.body));
}

const width = Math.max(...results.map((r) => `${r.demo}: ${r.name}`.length));
for (const r of results) {
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${`${r.demo}: ${r.name}`.padEnd(width)}${r.detail && !r.ok ? `  (${r.detail})` : ""}`);
}
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} demo checks passed.`);
process.exit(failed ? 1 : 0);
