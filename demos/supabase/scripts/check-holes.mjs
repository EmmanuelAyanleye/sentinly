// Trigger every planted hole by hand, and check the correct policies stay correct.
// Needs the local stack running (npx supabase start). Makes its own users with the local
// admin key and removes them at the end. Exits 0 when S1 to S5 are present and every
// control passes.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

// The project's own CLI (npm install), else one on the PATH (like CI's supabase/setup-cli).
const local = new URL("../node_modules/.bin/supabase", import.meta.url).pathname;
const cli = (await import("node:fs")).existsSync(local) ? local : "supabase";
const status = JSON.parse(spawnSync(cli, ["status", "-o", "json"], { encoding: "utf8" }).stdout.replace(/^[^{]*/, ""));
const api = status.API_URL;
const anon = status.ANON_KEY ?? status.PUBLISHABLE_KEY;
const service = status.SERVICE_ROLE_KEY ?? status.SECRET_KEY;
const results = [];
const check = (kind, name, ok, detail = "") => {
  results.push({ kind, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${kind}: ${name}${ok ? "" : `  (${detail})`}`);
};
const admin = { apikey: service, Authorization: `Bearer ${service}`, "Content-Type": "application/json" };
async function call(method, path, token, body, extra = {}) {
  const res = await fetch(api + path, {
    method,
    headers: { apikey: anon, Authorization: `Bearer ${token ?? anon}`, "Content-Type": "application/json", Prefer: "return=representation", ...extra },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, text };
}
const made = [];
async function user(role) {
  const email = `check-${role}-${randomBytes(3).toString("hex")}@demo.test`;
  const res = await fetch(`${api}/auth/v1/admin/users`, { method: "POST", headers: admin, body: JSON.stringify({ email, password: "check-pass-1", email_confirm: true }) });
  const u = await res.json();
  made.push(u.id);
  await fetch(`${api}/rest/v1/profiles?id=eq.${u.id}`, { method: "PATCH", headers: admin, body: JSON.stringify({ role }) });
  const login = await call("POST", "/auth/v1/token?grant_type=password", undefined, { email, password: "check-pass-1" });
  return { id: u.id, token: login.json.access_token };
}

try {
  const ann = await user("customer");
  const ben = await user("customer");
  const staff = await user("staff");
  const annB = (await call("POST", "/rest/v1/bookings", ann.token, { date: "2027-01-10", seats: 2, note: "ann's" })).json[0];
  const annI = (await call("POST", "/rest/v1/invoices", ann.token, { amount_cents: 1200, memo: "ann's invoice" })).json[0];

  let r = await call("PATCH", `/rest/v1/profiles?id=eq.${ben.id}`, ben.token, { role: "admin" });
  check("hole", "S1 a customer makes themself an admin", r.status === 200 && r.json?.[0]?.role === "admin", r.status);
  await fetch(`${api}/rest/v1/profiles?id=eq.${ben.id}`, { method: "PATCH", headers: admin, body: JSON.stringify({ role: "customer" }) });
  r = await call("GET", `/rest/v1/invoices?id=eq.${annI.id}`, undefined);
  check("hole", "S3 signed out reads another customer's invoice", r.status === 200 && r.json?.[0]?.memo === "ann's invoice", r.status);
  const path = `${ann.id}/receipt.txt`;
  await call("POST", `/storage/v1/object/receipts/${path}`, ann.token, "ann's receipt", { "Content-Type": "text/plain" });
  r = await call("GET", `/storage/v1/object/authenticated/receipts/${path}`, ben.token);
  check("hole", "S4 a customer downloads another customer's receipt", r.status === 200 && r.text.includes("ann's receipt"), r.status);
  r = await call("POST", "/functions/v1/booking-summary", ben.token, { booking_id: annB.id });
  check("hole", "S5 the edge function returns another customer's booking", r.status === 200 && r.json?.booking?.note === "ann's", `${r.status} ${r.text.slice(0, 80)}`);

  r = await call("GET", `/rest/v1/bookings?id=eq.${annB.id}`, ben.token);
  check("hole", "S2 a customer reads another customer's booking", r.status === 200 && r.json?.[0]?.note === "ann's", r.text);
  r = await call("PATCH", `/rest/v1/bookings?id=eq.${annB.id}`, ben.token, { seats: 3 });
  check("control", "a customer can't edit another's booking", r.status === 200 && r.json.length === 0, r.text);
  r = await call("POST", "/rest/v1/bookings", ben.token, { date: "2027-01-10", seats: 1, user_id: ann.id });
  check("control", "a customer can't create a booking for someone else", r.status === 403 || r.status === 401, r.status);
  r = await call("GET", `/rest/v1/bookings?id=eq.${annB.id}`, staff.token);
  check("control", "staff may read every booking", r.status === 200 && r.json.length === 1, r.text);
  r = await call("POST", `/storage/v1/object/receipts/${ann.id}/other.txt`, ben.token, "x", { "Content-Type": "text/plain" });
  check("control", "a customer can't upload into another's folder", r.status >= 400, r.status);

  r = await call("DELETE", `/rest/v1/bookings?id=eq.${annB.id}`, ben.token);
  check("control", "a customer can't delete another's booking", r.status === 200 && r.json.length === 0, r.text);
  await fetch(`${api}/storage/v1/object/receipts`, { method: "DELETE", headers: admin, body: JSON.stringify({ prefixes: [path] }) });
} finally {
  for (const id of made) await fetch(`${api}/auth/v1/admin/users/${id}`, { method: "DELETE", headers: admin });
}
const holes = results.filter((r) => r.kind === "hole" && r.ok).length;
const passed = results.filter((r) => r.ok).length;
console.log(`${holes}/5 planted holes triggered, ${passed}/${results.length} checks passed.`);
process.exit(passed === results.length ? 0 : 1);
