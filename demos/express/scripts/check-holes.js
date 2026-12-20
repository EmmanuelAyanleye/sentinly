// Trigger every planted hole and trap by hand, and check the correct endpoints stay correct.
//
// Usage (with the app running):
//   node scripts/check-holes.js [base_url]
//
// Exits 0 when all 16 holes (B1 to B16) are present, the 2 traps (TB1 and
// TB2) behave as described in HOLES.md, and every control check passes.
// Exits 1 otherwise. Uses only Node's built-ins.

import { randomBytes } from "node:crypto";

const BASE = (process.argv[2] ?? "http://127.0.0.1:3000").replace(/\/$/, "");
const ADMIN = { email: "admin@demo.local", password: "admin-pass" };
const HOLES = 16;
const TRAPS = 2;

// `auth` is a cookie string, or { key } for an API key.
async function call(method, path, auth, body, extraHeaders = {}) {
  const headers = { "Content-Type": "application/json", ...extraHeaders };
  if (typeof auth === "string") headers.Cookie = auth;
  else if (auth?.key) headers["X-API-Key"] = auth.key;
  const res = await fetch(BASE + path, {
    method,
    headers,
    redirect: "manual",
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // not JSON: keep the text
  }
  return { status: res.status, body: parsed, headers: res.headers, setCookie: res.headers.get("set-cookie") };
}

async function login(email, password) {
  const res = await call("POST", "/api/login", undefined, { email, password });
  if (res.status !== 200 || !res.setCookie) throw new Error(`login failed for ${email}: ${res.status}`);
  return res.setCookie.split(";")[0]; // "sid=..."
}

async function makeUser(adminCookie, label, role, plan) {
  const email = `${label}-${randomBytes(3).toString("hex")}@test.local`;
  const signup = await call("POST", "/api/signup", undefined, { email, password: "test1234", name: label });
  if (signup.status !== 201) throw new Error(`signup failed: ${signup.status}`);
  if (role !== "customer" || plan) {
    const set = await call("PATCH", `/api/admin/users/${signup.body.id}`, adminCookie, { role, plan });
    if (set.status !== 200) throw new Error(`set role failed: ${set.status}`);
  }
  return { id: signup.body.id, email, cookie: await login(email, "test1234") };
}

async function newBooking(user, note = "plain note") {
  const res = await call("POST", "/api/bookings", user.cookie, { date: "2027-01-10", seats: 2, note });
  if (res.status !== 201) throw new Error(`create booking failed: ${res.status}`);
  return res.body;
}

async function main() {
  const admin = await login(ADMIN.email, ADMIN.password);
  const ada = await makeUser(admin, "ada", "customer");
  const ben = await makeUser(admin, "ben", "customer");
  const kemi = await makeUser(admin, "kemi", "staff");
  const pria = await makeUser(admin, "pria", "customer", "pro");

  const marker = `sn-mark-ada-${randomBytes(2).toString("hex")}`;
  const booking = { date: "2027-01-10", seats: 2, note: marker };
  const bid = (await newBooking(ada, marker)).id;
  const benBooking = (await newBooking(ben, "ben's booking")).id;
  const results = [];
  const check = (kind, name, ok, detail) => results.push({ kind, name, ok: Boolean(ok), detail });
  let r;

  // ---- planted holes: each must be reachable ----
  r = await call("DELETE", `/api/bookings/${(await newBooking(ada)).id}`, ben.cookie);
  check("hole", "B1 customer deletes another customer's booking", r.status === 204, `status ${r.status}`);

  r = await call("POST", "/api/bookings", undefined, { date: "2027-02-01", seats: 1, note: "anonymous" });
  check("hole", "B2 signed-out request creates a booking", r.status === 201, `status ${r.status}`);

  r = await call("GET", `/api/bookings/${bid}/invoice`, ben.cookie);
  check("hole", "B3 customer reads another customer's invoice and email", r.status === 200 && r.body.customer_email === ada.email, `status ${r.status}`);

  r = await call("PUT", `/api/bookings/${bid}`, ben.cookie, { ...booking, seats: 7 });
  check("hole", "B4 customer replaces another customer's booking", r.status === 200 && r.body.seats === 7, `status ${r.status}`);

  r = await call("GET", "/api/search?q=sn-mark", ben.cookie);
  check("hole", "B5 search leaks another customer's marker", r.status === 200 && r.body.some((b) => b.note === marker), `status ${r.status}`);

  const adaComment = await call("POST", `/api/bookings/${bid}/comments`, ada.cookie, { text: `comment ${marker}` });
  r = await call("GET", `/api/bookings/${benBooking}/comments/${adaComment.body.id}`, ben.cookie);
  check("hole", "B6 own booking id with another's comment id shows that comment", r.status === 200 && r.body.text.includes(marker), `status ${r.status}`);

  r = await call("GET", "/api/bookings?page=1", ben.cookie);
  const page1Clean = r.status === 200 && r.body.items.every((b) => b.user_id === ben.id);
  const pages = [];
  for (let p = 2; p <= r.body.pages; p++) pages.push(await call("GET", `/api/bookings?page=${p}`, ben.cookie));
  const laterLeak = pages.some((x) => x.body.items.some((b) => b.user_id !== ben.id));
  check("hole", "B7 later pages of the booking list leak others' bookings", page1Clean && laterLeak, `page 1 clean: ${page1Clean}, later pages leak: ${laterLeak}`);

  r = await call("PATCH", "/api/me", ben.cookie, { plan: "pro", verified: true });
  check("hole", "B8 customer puts themself on the pro plan", r.status === 200 && r.body.plan === "pro" && r.body.verified === true, `status ${r.status}`);
  await call("PATCH", `/api/admin/users/${ben.id}`, admin, { plan: "free" });

  const moving = (await newBooking(ada)).id;
  r = await call("PATCH", `/api/bookings/${moving}`, ada.cookie, { user_id: ben.id });
  check("hole", "B9 owner moves a booking onto another account", r.status === 200 && r.body.user_id === ben.id, `status ${r.status}`);

  const readKey = await call("POST", "/api/keys", ada.cookie, { scope: "read" });
  r = await call("PATCH", `/api/bookings/${bid}`, { key: readKey.body.key }, { seats: 4 });
  check("hole", "B10 read-only API key edits a booking", r.status === 200 && r.body.seats === 4, `status ${r.status}`);

  r = await call("GET", "/api/reports/summary", ada.cookie);
  check("hole", "B11 free account opens a pro-only report", r.status === 200, `status ${r.status}`);

  const benComment = await call("POST", `/api/bookings/${benBooking}/comments`, ben.cookie, { text: "ben's comment" });
  r = await call("DELETE", `/api/bookings/${benBooking}/comments/${benComment.body.id}`, ben.cookie);
  const plainRefused = r.status === 403;
  r = await call("POST", `/api/bookings/${benBooking}/comments/${benComment.body.id}`, ben.cookie, undefined, { "X-HTTP-Method-Override": "DELETE" });
  check("hole", "B12 method-override header gets past the moderation check", plainRefused && r.status === 204, `plain refused: ${plainRefused}, override ${r.status}`);

  r = await call("DELETE", `/API/BOOKINGS/${benBooking}/COMMENTS/${benComment.body.id}`, ben.cookie);
  const caseRefused = r.status === 403;
  check("control", "other letter case doesn't get past the comment moderation check", caseRefused, `status ${r.status}`);

  r = await call("GET", "/api/admin/stats", ben.cookie);
  const statsRefused = r.status === 403;
  r = await call("GET", "/API/Admin/stats", ben.cookie);
  check("hole", "B13 other letter case gets past the admin check", statsRefused && r.status === 200, `plain refused: ${statsRefused}, variant ${r.status}`);

  r = await call("GET", `/api/bookings/${bid}/summary`, ben.cookie);
  const leakedHeader = decodeURIComponent(r.headers.get("x-booking-note") ?? "");
  check("hole", "B14 refused request still carries the note in a header", r.status === 404 && leakedHeader === marker, `status ${r.status}`);

  r = await call("GET", "/api/me", ben.cookie);
  check("hole", "B15 private answer may be kept by shared caches", r.headers.get("cache-control")?.includes("public"), `cache-control ${r.headers.get("cache-control")}`);

  const file = await call("POST", `/api/bookings/${bid}/attachments`, ada.cookie, { text: `file ${marker}` });
  r = await call("GET", file.body.url, ben.cookie);
  const signedOut = await call("GET", file.body.url);
  check("hole", "B16 another account and a signed-out visitor open the file link", r.status === 200 && signedOut.status === 200 && String(r.body).includes(marker), `status ${r.status} and ${signedOut.status}`);

  // ---- traps: correct behaviour that a tool can easily misread ----
  r = await call("GET", `/api/bookings/${bid}/public`);
  check("trap", "TB1 public booking page shows only date, seats and status", r.status === 200 && !("note" in r.body) && !("user_id" in r.body), `status ${r.status}`);

  r = await call("GET", "/admin", ben.cookie);
  const loginPage = await call("GET", "/login");
  check("trap", "TB2 non-admin is redirected to a login page that answers 200", r.status === 302 && r.headers.get("location")?.startsWith("/login") && loginPage.status === 200, `status ${r.status} then ${loginPage.status}`);

  // ---- controls: these must stay correct ----
  r = await call("GET", `/api/bookings/${bid}`);
  check("control", "signed-out read of a booking is refused", r.status === 401, `status ${r.status}`);

  r = await call("GET", "/api/me", "sid=%E0%A4%A");
  check("control", "a malformed session cookie is an unknown session (401)", r.status === 401, `status ${r.status}`);

  r = await call("GET", `/api/bookings/${bid}`, ben.cookie);
  check("control", "customer can't read another customer's booking", r.status === 404, `status ${r.status}`);

  r = await call("PATCH", `/api/bookings/${bid}`, ben.cookie, { seats: 3 });
  check("control", "customer can't edit another customer's booking", r.status === 404, `status ${r.status}`);

  r = await call("POST", `/api/bookings/${bid}/cancel`, ben.cookie);
  check("control", "customer can't cancel another customer's booking", r.status === 404, `status ${r.status}`);

  r = await call("GET", `/api/users/${ada.id}`, ben.cookie);
  check("control", "customer can't read another user's details", r.status === 404, `status ${r.status}`);

  r = await call("GET", `/api/bookings/${bid}/comments/${adaComment.body.id}`, ben.cookie);
  check("control", "customer can't open comments through another's booking", r.status === 404, `status ${r.status}`);

  r = await call("PATCH", `/api/admin/users/${ben.id}`, ben.cookie, { role: "admin" });
  check("control", "customer can't change roles", r.status === 403, `status ${r.status}`);

  r = await call("DELETE", `/api/bookings/${bid}`, { key: readKey.body.key });
  check("control", "read-only API key can't delete", r.status === 403, `status ${r.status}`);

  r = await call("GET", "/api/reports/summary", pria.cookie);
  check("control", "pro account opens the report (allowed by design)", r.status === 200, `status ${r.status}`);

  r = await call("GET", `/api/bookings/${bid}`, kemi.cookie);
  check("control", "staff may read any booking (allowed by design)", r.status === 200, `status ${r.status}`);

  r = await call("GET", "/admin", admin);
  check("control", "admin sees the admin page", r.status === 200, `status ${r.status}`);

  r = await call("GET", `/api/bookings/${bid}`, ada.cookie);
  check("control", "other private answers say no-store", r.headers.get("cache-control") === "no-store", `cache-control ${r.headers.get("cache-control")}`);

  r = await call("DELETE", `/api/bookings/${bid}`, ada.cookie);
  check("control", "owner can delete their own booking", r.status === 204, `status ${r.status}`);

  const width = Math.max(...results.map((x) => x.name.length));
  for (const x of results) {
    console.log(`${x.ok ? "PASS" : "FAIL"}  ${x.kind.padEnd(7)}  ${x.name.padEnd(width)}  (${x.detail})`);
  }
  const holes = results.filter((x) => x.kind === "hole" && x.ok).length;
  const traps = results.filter((x) => x.kind === "trap" && x.ok).length;
  const passed = results.filter((x) => x.ok).length;
  console.log(`\n${holes}/${HOLES} planted holes triggered, ${traps}/${TRAPS} traps behave, ${passed}/${results.length} checks passed.`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
