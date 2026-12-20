// SQLite storage for the demo booking app, using Node's built-in node:sqlite.
import { pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const DB_PATH = process.env.DEMO_DB ?? join(here, "..", "demo.db");

// The one account every fresh database starts with. Test values only.
export const SEED_ADMIN = {
  email: process.env.DEMO_ADMIN_EMAIL ?? "admin@demo.local",
  password: process.env.DEMO_ADMIN_PASSWORD ?? "admin-pass",
  name: "Demo Admin",
  phone: "+10000000000",
};

const SCHEMA = `
CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('customer', 'staff', 'admin')),
  plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro')),
  verified INTEGER NOT NULL DEFAULT 0,
  password_hash TEXT NOT NULL
);
CREATE TABLE api_keys (
  key TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL CHECK (scope IN ('read', 'write'))
);
CREATE TABLE sessions (
  sid TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE bookings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  seats INTEGER NOT NULL,
  note TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled'))
);
CREATE TABLE comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL
);
CREATE TABLE attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  booking_id INTEGER NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  name TEXT NOT NULL UNIQUE,
  body TEXT NOT NULL
);
`;

let db;
let openedInode;

const inode = () => {
  try {
    return statSync(DB_PATH).ino;
  } catch {
    return undefined;
  }
};

// Opens the database, and opens it again if `npm run reset` replaced the
// file while the app was running, so a reset never needs a restart.
export function open() {
  const current = inode();
  if (db && current !== undefined && current !== openedInode) {
    db.close();
    db = undefined;
  }
  if (!db) {
    db = new DatabaseSync(DB_PATH);
    db.exec("PRAGMA foreign_keys = ON");
    openedInode = inode();
  }
  return db;
}

export function hashPassword(password) {
  const salt = randomBytes(8).toString("hex");
  const digest = pbkdf2Sync(password, salt, 100_000, 32, "sha256").toString("hex");
  return `${salt}$${digest}`;
}

export function checkPassword(password, stored) {
  const [salt, digest] = stored.split("$");
  const candidate = pbkdf2Sync(password, salt, 100_000, 32, "sha256");
  return timingSafeEqual(candidate, Buffer.from(digest, "hex"));
}

// Drop everything and start again with only the seed admin.
export function reset() {
  if (db) {
    db.close();
    db = undefined;
  }
  rmSync(DB_PATH, { force: true });
  const conn = open();
  conn.exec(SCHEMA);
  conn
    .prepare("INSERT INTO users (email, name, phone, role, password_hash) VALUES (?, ?, ?, 'admin', ?)")
    .run(SEED_ADMIN.email, SEED_ADMIN.name, SEED_ADMIN.phone, hashPassword(SEED_ADMIN.password));
}

export function ensure() {
  if (!existsSync(DB_PATH)) reset();
}
