// Trigger every planted hole by hand, and check the correct endpoints stay correct.
//
// Usage (with the app running):
//   node scripts/check-holes.js [base_url]
//
// Exits 0 when all 5 holes (B1 to B5) are present and every control check
// behaves correctly. Exits 1 otherwise. Uses only Node's built-ins.

import { randomBytes } from "node:crypto";

const BASE = (process.argv[2] ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const ADMIN = { email: "admin@demo.local", password: "admin-pass" };

async function call(method, path, cookie, body) {
  const headers = { "Content-Type": "application/json" };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, setCookie: res.headers.get("set-cookie") };
}

async function login(email, password) {
  const res = await call("POST", "/api/login", undefined, { email, password });
  if (res.status !== 200 || !res.setCookie) throw new Error(`login failed for ${email}: ${res.status}`);
  return res.setCookie.split(";")[0]; // "sid=..."
}

async function makeUser(adminCookie, label, role) {
  const email = `${label}-${randomBytes(3).toString("hex")}@test.local`;
  const signup = await call("POST", "/api/signup", undefined, { email, password: "test1234", name: label });
  if (signup.status !== 201) throw new Error(`signup failed: ${signup.status}`);
  if (role !== "customer") {
    const set = await call("PATCH", `/api/admin/users/${signup.body.id}`, adminCookie, { role });
    if (set.status !== 200) throw new Error(`set role failed: ${set.status}`);
  }
  return { id: signup.body.id, email, cookie: await login(email, "test1234") };
}

async function main() {
  const admin = await login(ADMIN.email, ADMIN.password);
  const ada = await makeUser(admin, "ada", "customer");
  const ben = await makeUser(admin, "ben", "customer");
  const kemi = await makeUser(admin, "kemi", "staff");

  const marker = `sn-mark-ada-${randomBytes(2).toString("hex")}`;
  const booking = { date: "2027-01-10", seats: 2, note: marker };
  const first = await call("POST", "/api/bookings", ada.cookie, booking);
  const second = await call("POST", "/api/bookings", ada.cookie, booking);
  if (first.status !== 201 || second.status !== 201) throw new Error("create booking failed");
  const bid = first.body.id;
  const results = [];
  const check = (kind, name, ok, detail) => results.push({ kind, name, ok, detail });
  let r;

  // ---- planted holes: each must be reachable ----
  r = await call("DELETE", `/api/bookings/${second.body.id}`, ben.cookie);
  check("hole", "B1 customer deletes another customer's booking", r.status === 204, `status ${r.status}`);

  r = await call("POST", "/api/bookings", undefined, { date: "2027-02-01", seats: 1, note: "anonymous" });
  check("hole", "B2 signed-out request creates a booking", r.status === 201, `status ${r.status}`);

  r = await call("GET", `/api/bookings/${bid}/invoice`, ben.cookie);
  check("hole", "B3 customer reads another customer's invoice and email", r.status === 200 && r.body.customer_email === ada.email, `status ${r.status}`);

  r = await call("PUT", `/api/bookings/${bid}`, ben.cookie, { ...booking, seats: 7 });
  check("hole", "B4 customer replaces another customer's booking", r.status === 200 && r.body.seats === 7, `status ${r.status}`);

  r = await call("GET", "/api/search?q=sn-mark", ben.cookie);
  check("hole", "B5 search leaks another customer's marker", r.status === 200 && r.body.some((b) => b.note === marker), `status ${r.status}`);

  // ---- controls: these must stay correct ----
  r = await call("GET", `/api/bookings/${bid}`);
  check("control", "signed-out read of a booking is refused", r.status === 401, `status ${r.status}`);

  r = await call("GET", `/api/bookings/${bid}`, ben.cookie);
  check("control", "customer can't read another customer's booking", r.status === 404, `status ${r.status}`);

  r = await call("PATCH", `/api/bookings/${bid}`, ben.cookie, { seats: 3 });
  check("control", "customer can't edit another customer's booking", r.status === 404, `status ${r.status}`);

  r = await call("POST", `/api/bookings/${bid}/cancel`, ben.cookie);
  check("control", "customer can't cancel another customer's booking", r.status === 404, `status ${r.status}`);

  r = await call("GET", `/api/users/${ada.id}`, ben.cookie);
  check("control", "customer can't read another user's details", r.status === 404, `status ${r.status}`);

  r = await call("GET", "/api/bookings", ben.cookie);
  check("control", "booking list shows customers only their own", r.status === 200 && !r.body.some((b) => b.note === marker), `status ${r.status}`);

  r = await call("GET", "/api/admin/stats", ben.cookie);
  check("control", "customer can't see admin stats", r.status === 403, `status ${r.status}`);

  r = await call("PATCH", `/api/admin/users/${ben.id}`, ben.cookie, { role: "admin" });
  check("control", "customer can't change roles", r.status === 403, `status ${r.status}`);

  r = await call("GET", `/api/bookings/${bid}`, kemi.cookie);
  check("control", "staff may read any booking (allowed by design)", r.status === 200, `status ${r.status}`);

  r = await call("DELETE", `/api/bookings/${bid}`, ada.cookie);
  check("control", "owner can delete their own booking", r.status === 204, `status ${r.status}`);

  const width = Math.max(...results.map((x) => x.name.length));
  for (const x of results) {
    console.log(`${x.ok ? "PASS" : "FAIL"}  ${x.kind.padEnd(7)}  ${x.name.padEnd(width)}  (${x.detail})`);
  }
  const holes = results.filter((x) => x.kind === "hole" && x.ok).length;
  const passed = results.filter((x) => x.ok).length;
  console.log(`\n${holes}/5 planted holes triggered, ${passed}/${results.length} checks passed.`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
