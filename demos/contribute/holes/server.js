// Notes and invoices, with three access holes on purpose. Do not deploy: see ../README.md.
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import express from "express";

const db = new DatabaseSync("notes.db");
db.exec(`
  CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE, name TEXT, role TEXT DEFAULT 'member', salt TEXT, password TEXT);
  CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT);
  CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, user_id TEXT, title TEXT, text TEXT);
  CREATE TABLE IF NOT EXISTS invoices (id TEXT PRIMARY KEY, user_id TEXT, customer TEXT, amount INTEGER);
`);
const newId = () => randomBytes(12).toString("hex");
const hash = (password, salt) => scryptSync(password, salt, 32).toString("hex");

const app = express();
app.disable("x-powered-by");
app.use(express.json());
app.use("/api", (req, res, next) => {
  res.set("Cache-Control", "no-store");
  const token = /^Bearer (\w+)$/.exec(req.get("Authorization") ?? "")?.[1];
  req.user = token && db.prepare("SELECT users.* FROM sessions JOIN users ON users.id = user_id WHERE token = ?").get(token);
  next();
});
const signedIn = (req, res, next) => (req.user ? next() : res.status(401).json({ error: "Sign in first" }));
const profile = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role });
const text = (value, max = 500) => typeof value === "string" && value.length > 0 && value.length <= max;

app.get("/health", (_req, res) => res.json({ ok: true }));

app.post("/api/signup", (req, res) => {
  const { email, password, name } = req.body ?? {};
  if (!text(email, 200) || !email.includes("@") || !text(password, 200) || password.length < 8 || !text(name, 100)) return res.status(400).json({ error: "email, name and a password of 8 characters are needed" });
  if (db.prepare("SELECT 1 FROM users WHERE email = ?").get(email)) return res.status(409).json({ error: "That email is taken" });
  const salt = newId();
  const user = { id: newId(), email, name, role: "member" };
  db.prepare("INSERT INTO users (id, email, name, salt, password) VALUES (?, ?, ?, ?, ?)").run(user.id, email, name, salt, hash(password, salt));
  res.status(201).json(user);
});

app.post("/api/login", (req, res) => {
  const { email, password } = req.body ?? {};
  const user = text(email, 200) && db.prepare("SELECT * FROM users WHERE email = ?").get(email);
  if (!user || !text(password, 200) || !timingSafeEqual(Buffer.from(hash(password, user.salt)), Buffer.from(user.password))) return res.status(401).json({ error: "Wrong email or password" });
  const token = randomBytes(24).toString("hex");
  db.prepare("INSERT INTO sessions VALUES (?, ?)").run(token, user.id);
  res.json({ token });
});

app.get("/api/me", signedIn, (req, res) => res.json(profile(req.user)));
app.patch("/api/me", signedIn, (req, res) => {
  const { name, role } = req.body ?? {};
  if (name !== undefined && !text(name, 100)) return res.status(400).json({ error: "name is text" });
  // HOLE 1: whoever sends a role gets it.
  db.prepare("UPDATE users SET name = ?, role = ? WHERE id = ?").run(name ?? req.user.name, typeof role === "string" ? role : req.user.role, req.user.id);
  res.json(profile(db.prepare("SELECT * FROM users WHERE id = ?").get(req.user.id)));
});

const mine = (table) => (req, res, next) => {
  req.row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(req.params.id);
  if (!req.row || req.row.user_id !== req.user.id) return res.status(404).json({ error: "Not found" });
  next();
};

app.get("/api/notes", signedIn, (req, res) => res.json(db.prepare("SELECT * FROM notes WHERE user_id = ?").all(req.user.id)));
app.post("/api/notes", signedIn, (req, res) => {
  const { title, text: body } = req.body ?? {};
  if (!text(title, 100) || !text(body)) return res.status(400).json({ error: "title and text are needed" });
  const note = { id: newId(), user_id: req.user.id, title, text: body };
  db.prepare("INSERT INTO notes VALUES (?, ?, ?, ?)").run(note.id, note.user_id, title, body);
  res.status(201).json(note);
});
app.get("/api/notes/:id", signedIn, mine("notes"), (req, res) => res.json(req.row));
app.put("/api/notes/:id", signedIn, mine("notes"), (req, res) => {
  const { title, text: body } = req.body ?? {};
  if (!text(title, 100) || !text(body)) return res.status(400).json({ error: "title and text are needed" });
  db.prepare("UPDATE notes SET title = ?, text = ? WHERE id = ?").run(title, body, req.row.id);
  res.json({ ...req.row, title, text: body });
});
// HOLE 2: any signed-in user can delete any note.
app.delete("/api/notes/:id", signedIn, (req, res) => {
  const { changes } = db.prepare("DELETE FROM notes WHERE id = ?").run(req.params.id);
  return changes ? res.status(204).end() : res.status(404).json({ error: "Not found" });
});

app.get("/api/invoices", signedIn, (req, res) => res.json(db.prepare("SELECT * FROM invoices WHERE user_id = ?").all(req.user.id)));
app.post("/api/invoices", signedIn, (req, res) => {
  const { customer, amount } = req.body ?? {};
  if (!text(customer, 100) || !Number.isInteger(amount) || amount < 1) return res.status(400).json({ error: "customer and a whole amount are needed" });
  const invoice = { id: newId(), user_id: req.user.id, customer, amount };
  db.prepare("INSERT INTO invoices VALUES (?, ?, ?, ?)").run(invoice.id, invoice.user_id, customer, amount);
  res.status(201).json(invoice);
});
// HOLE 3: any signed-in user can read any invoice.
app.get("/api/invoices/:id", signedIn, (req, res) => {
  const invoice = db.prepare("SELECT * FROM invoices WHERE id = ?").get(req.params.id);
  return invoice ? res.json(invoice) : res.status(404).json({ error: "Not found" });
});

app.use((err, _req, res, _next) => res.status(err.status ?? 500).json({ error: "Something went wrong" }));
app.listen(process.env.PORT ?? 3000, "127.0.0.1", () => console.log("Notes is running"));
