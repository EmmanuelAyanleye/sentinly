// Demo booking app with five planted access-control holes (B1 to B5).
//
// DO NOT DEPLOY. This app is deliberately insecure. It exists so Sentinly
// has something to find. See HOLES.md for what is broken and why.
//
// Roles: customer, staff, admin. Customers own their bookings. Staff and
// admins may act on everyone's bookings. Sign-in uses a session cookie.

import { randomBytes } from "node:crypto";
import express from "express";
import { checkPassword, hashPassword, open } from "./db.js";

const ROLES = ["customer", "staff", "admin"];
const CAN_ACCESS_OTHERS = new Set(["staff", "admin"]);
const COOKIE = "sid";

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
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return undefined;
}

function userFromCookie(req) {
  const sid = readCookie(req, COOKIE);
  if (!sid) return undefined;
  return one("SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id WHERE sid = ?", sid);
}

// Every request learns who is signed in, if anyone.
app.use((req, _res, next) => {
  req.user = userFromCookie(req);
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

function idParam(req) {
  const id = Number(req.params.id);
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
function ownedBooking(req) {
  const booking = getBooking(idParam(req));
  if (!canAccess(req.user, booking)) throw new HttpError(404, "No such booking");
  return booking;
}

function validateBooking(body, { partial }) {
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
  if (errors.length) throw new HttpError(422, "Invalid booking", errors);
  return out;
}

function applyChanges(id, changes) {
  for (const [field, value] of Object.entries(changes)) {
    run(`UPDATE bookings SET ${field} = ? WHERE id = ?`, value, id);
  }
  return getBooking(id);
}

const userOut = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role });
const userDetailOut = (u) => ({ ...userOut(u), phone: u.phone });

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

app.get("/api/me", signedIn, (req, res) => res.json(userDetailOut(req.user)));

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
  const { role } = req.body ?? {};
  if (!ROLES.includes(role)) throw new HttpError(422, `role must be one of ${ROLES.join(", ")}`);
  const id = idParam(req);
  const result = run("UPDATE users SET role = ? WHERE id = ?", role, id);
  if (result.changes === 0) throw new HttpError(404, "No such user");
  res.json(userOut(one("SELECT * FROM users WHERE id = ?", id)));
});

app.get("/api/admin/stats", adminOnly, (_req, res) => {
  res.json({
    users: one("SELECT COUNT(*) AS n FROM users").n,
    bookings: one("SELECT COUNT(*) AS n FROM bookings").n,
  });
});

// ---------- bookings ----------

app.get("/api/bookings", signedIn, (req, res) => {
  // Correct: customers see their own, staff and admins see all.
  const rows = CAN_ACCESS_OTHERS.has(req.user.role)
    ? all("SELECT * FROM bookings ORDER BY id")
    : all("SELECT * FROM bookings WHERE user_id = ? ORDER BY id", req.user.id);
  res.json(rows);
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
  res.status(201).json(getBooking(result.lastInsertRowid));
});

app.get("/api/bookings/:id", signedIn, (req, res) => {
  // Correct: owner, staff or admin.
  res.json(ownedBooking(req));
});

app.patch("/api/bookings/:id", signedIn, (req, res) => {
  // Correct: owner check first, then validation.
  const booking = ownedBooking(req);
  res.json(applyChanges(booking.id, validateBooking(req.body ?? {}, { partial: true })));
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

app.post("/api/bookings/:id/cancel", signedIn, (req, res) => {
  // Correct: owner, staff or admin.
  const booking = ownedBooking(req);
  run("UPDATE bookings SET status = 'cancelled' WHERE id = ?", booking.id);
  res.json(getBooking(booking.id));
});

app.get("/api/search", signedIn, (req, res) => {
  // HOLE B5: searches every booking's notes, not just the caller's own.
  // Correct: limit customers to WHERE user_id = ?.
  const q = typeof req.query.q === "string" ? req.query.q : "";
  res.json(all("SELECT * FROM bookings WHERE note LIKE ? ORDER BY id", `%${q}%`));
});

// ---------- errors ----------

app.use((_req, _res, next) => next(new HttpError(404, "Not found")));

app.use((err, _req, res, _next) => {
  if (err.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid JSON" });
  const status = err.status ?? 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? "Server error" : err.message, details: err.details });
});
