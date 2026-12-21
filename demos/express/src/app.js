// Demo booking app with planted access-control holes (B1 to B16) and traps (TB1 and TB2).
//
// DO NOT DEPLOY. This app is deliberately insecure. It exists so Sentinly
// has something to find. See HOLES.md for what is broken and why.
//
// Roles: customer, staff, admin. Customers own their bookings and the
// comments and files on them. Staff and admins may act on everyone's
// bookings. Each account is on the free or the pro plan. Sign-in uses a
// session cookie, or an API key in the X-API-Key header.

import { randomBytes } from "node:crypto";
import express from "express";
import { checkPassword, hashPassword, open } from "./db.js";

const ROLES = ["customer", "staff", "admin"];
const PLANS = ["free", "pro"];
const CAN_ACCESS_OTHERS = new Set(["staff", "admin"]);
const COOKIE = "sid";
const PAGE_SIZE = 2;

export const app = express();
app.use(express.json());

// ---------- helpers ----------

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const db = () => open();
const one = (sql, ...args) => db().prepare(sql).get(...args);
const all = (sql, ...args) => db().prepare(sql).all(...args);
const run = (sql, ...args) => db().prepare(sql).run(...args);

function readCookie(req, name) {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key !== name) continue;
    // A cookie that isn't valid percent-encoding is just an unknown session.
    try {
      return decodeURIComponent(rest.join("="));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function userFromCookie(req) {
  const sid = readCookie(req, COOKIE);
  if (!sid) return undefined;
  return one("SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id WHERE sid = ?", sid);
}

// Every request learns who is signed in, if anyone, and how.
app.use((req, _res, next) => {
  const key = req.get("X-API-Key");
  if (key) {
    const row = one("SELECT * FROM api_keys WHERE key = ?", key);
    if (!row) return next(new HttpError(401, "Unknown API key"));
    req.user = one("SELECT * FROM users WHERE id = ?", row.user_id);
    req.keyScope = row.scope;
  } else {
    req.user = userFromCookie(req);
  }
  next();
});

// Read-only API keys may only read.
app.use((req, _res, next) => {
  // HOLE B10: the list of writing methods forgets PATCH, so a read-only key
  // can still edit. Correct: allow only GET and HEAD for read-only keys.
  if (req.keyScope === "read" && ["POST", "PUT", "DELETE"].includes(req.method)) {
    return next(new HttpError(403, "This key can only read"));
  }
  next();
});

// Private answers must not be kept by shared caches.
app.use("/api", (_req, res, next) => {
  res.set("Cache-Control", "no-store");
  next();
});

// Comments are moderated: only admins may delete them. The path is compared in any
// letter case, as Express matches routes, so only the method override (B12) gets past it.
app.use("/api/bookings", (req, _res, next) => {
  if (req.method === "DELETE" && /\/comments\//i.test(req.path) && req.user?.role !== "admin") {
    return next(new HttpError(403, "Only admins can delete comments"));
  }
  next();
});

// Lets clients that can only send GET and POST ask for other methods.
app.use((req, _res, next) => {
  // HOLE B12: this runs after the moderation check above, so a POST with
  // X-HTTP-Method-Override: DELETE passes the check as a POST and is then
  // handled as a DELETE. Correct: switch the method before any check, or
  // check again in the route.
  const override = req.get("X-HTTP-Method-Override") ?? req.get("X-HTTP-Method");
  if (req.method === "POST" && override) req.method = override.toUpperCase();
  next();
});

// The admin area is for admins.
app.use((req, _res, next) => {
  // HOLE B13: the check compares the path letter for letter, but Express
  // matches routes whatever the letter case, so /API/Admin/stats skips the
  // check and still reaches the route. Correct: adminOnly on each admin
  // route, or compare req.path.toLowerCase().
  if (req.path.startsWith("/api/admin/")) {
    if (!req.user) return next(new HttpError(401, "Sign in first"));
    if (req.user.role !== "admin") return next(new HttpError(403, "Admins only"));
  }
  next();
});

function signedIn(req, _res, next) {
  if (!req.user) return next(new HttpError(401, "Sign in first"));
  next();
}

function adminOnly(req, _res, next) {
  if (!req.user) return next(new HttpError(401, "Sign in first"));
  if (req.user.role !== "admin") return next(new HttpError(403, "Admins only"));
  next();
}

function idParam(req, name = "id") {
  const id = Number(req.params[name]);
  if (!Number.isInteger(id) || id < 1) throw new HttpError(404, "Not found");
  return id;
}

function getBooking(id) {
  const booking = one("SELECT * FROM bookings WHERE id = ?", id);
  if (!booking) throw new HttpError(404, "No such booking");
  return booking;
}

function canAccess(user, booking) {
  return CAN_ACCESS_OTHERS.has(user.role) || booking.user_id === user.id;
}

// The correct check: someone else's booking looks like it doesn't exist.
function ownedBooking(req, name = "id") {
  const booking = getBooking(idParam(req, name));
  if (!canAccess(req.user, booking)) throw new HttpError(404, "No such booking");
  return booking;
}

function validateBooking(body, { partial, allowOwner = false }) {
  const errors = [];
  const out = {};
  if (body.date !== undefined || !partial) {
    if (typeof body.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(body.date)) errors.push("date must be YYYY-MM-DD");
    else out.date = body.date;
  }
  if (body.seats !== undefined || !partial) {
    if (!Number.isInteger(body.seats) || body.seats < 1 || body.seats > 20) errors.push("seats must be 1 to 20");
    else out.seats = body.seats;
  }
  if (body.note !== undefined) {
    if (typeof body.note !== "string" || body.note.length > 500) errors.push("note must be text up to 500 characters");
    else out.note = body.note;
  } else if (!partial) {
    out.note = "";
  }
  if (allowOwner && body.user_id !== undefined) {
    if (!Number.isInteger(body.user_id)) errors.push("user_id must be a number");
    else out.user_id = body.user_id;
  }
  if (errors.length) throw new HttpError(422, "Invalid booking", errors);
  return out;
}

function applyChanges(id, changes) {
  for (const [field, value] of Object.entries(changes)) {
    run(`UPDATE bookings SET ${field} = ? WHERE id = ?`, value, id);
  }
  return bookingOut(getBooking(id));
}

function bookingOut(booking) {
  const files = all("SELECT name FROM attachments WHERE booking_id = ? ORDER BY id", booking.id);
  return { ...booking, attachments: files.map((f) => `/files/${f.name}`) };
}

const userOut = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role, plan: u.plan, verified: Boolean(u.verified) });
const userDetailOut = (u) => ({ ...userOut(u), phone: u.phone });

const page = (title, body) =>
  `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;

// ---------- health and accounts ----------

app.get("/health", (_req, res) => res.json({ status: "ok" }));

app.post("/api/signup", (req, res) => {
  const { email, password, name = "Demo User", phone = "+10000000001" } = req.body ?? {};
  if (typeof email !== "string" || email.length < 3 || typeof password !== "string" || password.length < 6) {
    throw new HttpError(422, "email and a password of 6+ characters are required");
  }
  try {
    const result = run(
      "INSERT INTO users (email, name, phone, role, password_hash) VALUES (?, ?, ?, 'customer', ?)",
      email,
      String(name),
      String(phone),
      hashPassword(password),
    );
    res.status(201).json(userOut(one("SELECT * FROM users WHERE id = ?", result.lastInsertRowid)));
  } catch (err) {
    if (String(err.message).includes("UNIQUE")) throw new HttpError(409, "Email already registered");
    throw err;
  }
});

app.post("/api/login", (req, res) => {
  const { email, password } = req.body ?? {};
  const user = typeof email === "string" ? one("SELECT * FROM users WHERE email = ?", email) : undefined;
  if (!user || typeof password !== "string" || !checkPassword(password, user.password_hash)) {
    throw new HttpError(401, "Wrong email or password");
  }
  const sid = randomBytes(24).toString("base64url");
  run("INSERT INTO sessions (sid, user_id) VALUES (?, ?)", sid, user.id);
  res.cookie(COOKIE, sid, { httpOnly: true, sameSite: "lax", path: "/" });
  res.json(userOut(user));
});

app.post("/api/logout", (req, res) => {
  const sid = readCookie(req, COOKIE);
  if (sid) run("DELETE FROM sessions WHERE sid = ?", sid);
  res.clearCookie(COOKIE, { path: "/" });
  res.status(204).end();
});

app.get("/api/me", signedIn, (req, res) => {
  // HOLE B15: this private answer tells shared caches they may keep it for
  // five minutes, so a proxy could hand one user's details to the next.
  // Correct: keep the no-store set for every /api answer.
  res.set("Cache-Control", "public, max-age=300");
  res.json(userDetailOut(req.user));
});

app.patch("/api/me", signedIn, (req, res) => {
  // HOLE B8: copies every known field from the body, so a free account can
  // put itself on the pro plan or mark itself verified.
  // Correct: only name and phone may change here.
  const allowed = ["name", "phone", "plan", "verified"];
  const body = req.body ?? {};
  for (const field of allowed) {
    if (body[field] === undefined) continue;
    let value = body[field];
    if (field === "plan" && !PLANS.includes(value)) throw new HttpError(422, `plan must be one of ${PLANS.join(", ")}`);
    if (field === "verified") value = value ? 1 : 0;
    else value = String(value);
    run(`UPDATE users SET ${field} = ? WHERE id = ?`, value, req.user.id);
  }
  res.json(userDetailOut(one("SELECT * FROM users WHERE id = ?", req.user.id)));
});

app.post("/api/keys", signedIn, (req, res) => {
  if (req.keyScope) throw new HttpError(403, "Sign in to make keys");
  const scope = req.body?.scope ?? "read";
  if (!["read", "write"].includes(scope)) throw new HttpError(422, "scope must be read or write");
  const key = `demo_${randomBytes(18).toString("base64url")}`;
  run("INSERT INTO api_keys (key, user_id, scope) VALUES (?, ?, ?)", key, req.user.id, scope);
  res.status(201).json({ key, scope });
});

app.get("/api/users/:id", signedIn, (req, res) => {
  // Correct: only the user themself, staff or admins.
  const id = idParam(req);
  if (id !== req.user.id && !CAN_ACCESS_OTHERS.has(req.user.role)) throw new HttpError(404, "No such user");
  const user = one("SELECT * FROM users WHERE id = ?", id);
  if (!user) throw new HttpError(404, "No such user");
  res.json(userDetailOut(user));
});

// ---------- admin ----------

app.patch("/api/admin/users/:id", adminOnly, (req, res) => {
  const { role, plan } = req.body ?? {};
  if (role !== undefined && !ROLES.includes(role)) throw new HttpError(422, `role must be one of ${ROLES.join(", ")}`);
  if (plan !== undefined && !PLANS.includes(plan)) throw new HttpError(422, `plan must be one of ${PLANS.join(", ")}`);
  const id = idParam(req);
  const user = one("SELECT * FROM users WHERE id = ?", id);
  if (!user) throw new HttpError(404, "No such user");
  run("UPDATE users SET role = ?, plan = ? WHERE id = ?", role ?? user.role, plan ?? user.plan, id);
  res.json(userOut(one("SELECT * FROM users WHERE id = ?", id)));
});

app.get("/api/admin/stats", (_req, res) => {
  // Relies on the admin-area check above (hole B13).
  res.json({
    users: one("SELECT COUNT(*) AS n FROM users").n,
    bookings: one("SELECT COUNT(*) AS n FROM bookings").n,
  });
});

// ---------- reports (pro plan) ----------

app.get("/api/reports/summary", signedIn, (req, res) => {
  // HOLE B11: checks that the account has a plan, not that it's the pro
  // plan, and every account has one. Correct: req.user.plan === "pro".
  if (!req.user.plan) throw new HttpError(403, "Reports are on the pro plan");
  const rows = all("SELECT * FROM bookings WHERE user_id = ?", req.user.id);
  res.json({ bookings: rows.length, seats: rows.reduce((sum, b) => sum + b.seats, 0) });
});

// ---------- bookings ----------

app.get("/api/bookings", signedIn, (req, res) => {
  // HOLE B7: page 1 holds only the caller's own bookings, but later pages
  // forget the filter, and the total counts everyone's bookings.
  // Correct: the same WHERE user_id = ? on every page and in the count, for
  // customers. Staff and admins see all.
  const pageNo = Math.max(1, Number.parseInt(String(req.query.page ?? "1"), 10) || 1);
  const everyone = CAN_ACCESS_OTHERS.has(req.user.role);
  const total = one("SELECT COUNT(*) AS n FROM bookings").n;
  const rows =
    everyone || pageNo > 1
      ? all("SELECT * FROM bookings ORDER BY id LIMIT ? OFFSET ?", PAGE_SIZE, (pageNo - 1) * PAGE_SIZE)
      : all("SELECT * FROM bookings WHERE user_id = ? ORDER BY id LIMIT ?", req.user.id, PAGE_SIZE);
  res.json({ items: rows.map(bookingOut), page: pageNo, pages: Math.max(1, Math.ceil(total / PAGE_SIZE)), total });
});

app.post("/api/bookings", (req, res) => {
  // HOLE B2: no sign-in required. Signed-out visitors can create bookings,
  // which end up with no owner. Correct: add the signedIn middleware.
  const fields = validateBooking(req.body ?? {}, { partial: false });
  const result = run(
    "INSERT INTO bookings (user_id, date, seats, note) VALUES (?, ?, ?, ?)",
    req.user?.id ?? null,
    fields.date,
    fields.seats,
    fields.note,
  );
  res.status(201).json(bookingOut(getBooking(result.lastInsertRowid)));
});

app.get("/api/bookings/:id", signedIn, (req, res) => {
  // A planted change for the Action's test: no owner check any more.
  const booking = one("SELECT * FROM bookings WHERE id = ?", idParam(req));
  if (!booking) throw new HttpError(404, "No such booking");
  res.json(bookingOut(booking));
});

app.patch("/api/bookings/:id", signedIn, (req, res) => {
  // HOLE B9: the owner check is right, but the body may set user_id, so an
  // owner can move a booking onto someone else's account.
  // Correct: never take user_id from the body.
  const booking = ownedBooking(req);
  res.json(applyChanges(booking.id, validateBooking(req.body ?? {}, { partial: true, allowOwner: true })));
});

app.put("/api/bookings/:id", signedIn, (req, res) => {
  // HOLE B4: checks the user_id sent in the request body instead of the
  // booking's real owner, and assumes the caller when none is sent, so any
  // signed-in user passes. Correct: ownedBooking(req).
  const booking = getBooking(idParam(req));
  const claimedOwner = req.body?.user_id ?? req.user.id;
  if (claimedOwner !== req.user.id && !CAN_ACCESS_OTHERS.has(req.user.role)) {
    throw new HttpError(404, "No such booking");
  }
  res.json(applyChanges(booking.id, validateBooking(req.body ?? {}, { partial: false })));
});

app.delete("/api/bookings/:id", signedIn, (req, res) => {
  // HOLE B1: no owner check. Any signed-in user can delete any booking.
  // Correct: ownedBooking(req).
  const booking = getBooking(idParam(req));
  run("DELETE FROM bookings WHERE id = ?", booking.id);
  res.status(204).end();
});

app.get("/api/bookings/:id/invoice", signedIn, (req, res) => {
  // HOLE B3: no owner check, and the invoice includes the owner's email.
  // Any signed-in user can read anyone's invoice. Correct: ownedBooking(req).
  const booking = getBooking(idParam(req));
  const owner = booking.user_id ? one("SELECT * FROM users WHERE id = ?", booking.user_id) : undefined;
  res.json({
    booking_id: booking.id,
    date: booking.date,
    seats: booking.seats,
    amount: booking.seats * 25,
    currency: "USD",
    customer_name: owner?.name ?? null,
    customer_email: owner?.email ?? null,
  });
});

app.get("/api/bookings/:id/summary", signedIn, (req, res) => {
  // HOLE B14: the note goes into a response header before the owner check,
  // so a refused request still carries it. Correct: check first.
  const booking = getBooking(idParam(req));
  res.set("X-Booking-Note", encodeURIComponent(booking.note));
  if (!canAccess(req.user, booking)) throw new HttpError(404, "No such booking");
  res.json({ id: booking.id, date: booking.date, seats: booking.seats, status: booking.status });
});

app.post("/api/bookings/:id/cancel", signedIn, (req, res) => {
  // Correct: owner, staff or admin.
  const booking = ownedBooking(req);
  run("UPDATE bookings SET status = 'cancelled' WHERE id = ?", booking.id);
  res.json(bookingOut(getBooking(booking.id)));
});

app.get("/api/bookings/:id/public", (req, res) => {
  // TRAP TB1: public on purpose. Anyone with the link sees the date, seats
  // and status of a booking, and nothing else. Listed under public in the
  // config, so Sentinly must show it as expected, not red.
  const booking = getBooking(idParam(req));
  res.json({ id: booking.id, date: booking.date, seats: booking.seats, status: booking.status });
});

// ---------- comments on a booking ----------

app.post("/api/bookings/:bookingId/comments", signedIn, (req, res) => {
  const booking = ownedBooking(req, "bookingId");
  const text = req.body?.text;
  if (typeof text !== "string" || text.length < 1 || text.length > 500) throw new HttpError(422, "text must be 1 to 500 characters");
  const result = run("INSERT INTO comments (booking_id, user_id, text) VALUES (?, ?, ?)", booking.id, req.user.id, text);
  res.status(201).json(one("SELECT * FROM comments WHERE id = ?", result.lastInsertRowid));
});

app.get("/api/bookings/:bookingId/comments/:id", signedIn, (req, res) => {
  // HOLE B6: checks the caller may see the booking in the path, then loads
  // the comment by its own id alone. Ada's booking id with Ben's comment id
  // shows Ben's comment. Correct: WHERE id = ? AND booking_id = ?.
  ownedBooking(req, "bookingId");
  const comment = one("SELECT * FROM comments WHERE id = ?", idParam(req));
  if (!comment) throw new HttpError(404, "No such comment");
  res.json(comment);
});

app.delete("/api/bookings/:bookingId/comments/:id", signedIn, (req, res) => {
  // Relies on the moderation check above (hole B12).
  const comment = one("SELECT * FROM comments WHERE id = ? AND booking_id = ?", idParam(req), idParam(req, "bookingId"));
  if (!comment) throw new HttpError(404, "No such comment");
  run("DELETE FROM comments WHERE id = ?", comment.id);
  res.status(204).end();
});

// ---------- files on a booking ----------

app.post("/api/bookings/:id/attachments", signedIn, (req, res) => {
  const booking = ownedBooking(req);
  const text = req.body?.text;
  if (typeof text !== "string" || text.length > 2000) throw new HttpError(422, "text must be up to 2000 characters");
  const count = one("SELECT COUNT(*) AS n FROM attachments WHERE booking_id = ?", booking.id).n;
  const name = `booking-${booking.id}-${count + 1}.txt`;
  run("INSERT INTO attachments (booking_id, name, body) VALUES (?, ?, ?)", booking.id, name, text);
  res.status(201).json({ url: `/files/${name}` });
});

app.get("/files/:name", (req, res) => {
  // HOLE B16: files are served to anyone who has the link, signed in or
  // not, and the links are easy to guess. Correct: check the caller may see
  // the file's booking, as ownedBooking() does.
  const file = one("SELECT * FROM attachments WHERE name = ?", req.params.name);
  if (!file) throw new HttpError(404, "No such file");
  res.type("text/plain").send(file.body);
});

// ---------- search ----------

app.get("/api/search", signedIn, (req, res) => {
  // HOLE B5: searches every booking's notes, not just the caller's own.
  // Correct: limit customers to WHERE user_id = ?.
  const q = typeof req.query.q === "string" ? req.query.q : "";
  res.json(all("SELECT * FROM bookings WHERE note LIKE ? ORDER BY id", `%${q}%`));
});

// ---------- web pages ----------

app.get("/login", (_req, res) => {
  res.type("html").send(page("Sign in", '<form method="post" action="/api/login"><input name="email"><input name="password" type="password"><button>Sign in</button></form>'));
});

app.get("/admin", (req, res) => {
  // TRAP TB2: anyone who isn't an admin is sent to the login page, which
  // answers 200. Sentinly must count the redirect as denied, not allowed.
  if (req.user?.role !== "admin") return res.redirect(302, "/login?next=/admin");
  const users = one("SELECT COUNT(*) AS n FROM users").n;
  res.type("html").send(page("Admin", `<h1>Admin</h1><p>${users} users</p>`));
});

// ---------- errors ----------

app.use((_req, _res, next) => next(new HttpError(404, "Not found")));

app.use((err, _req, res, _next) => {
  if (err.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid JSON" });
  const status = err.status ?? 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? "Server error" : err.message, details: err.details });
});
