"""SQLite storage for the demo booking app."""

import hashlib
import os
import secrets
import sqlite3
from pathlib import Path

DB_PATH = Path(os.environ.get("DEMO_DB", Path(__file__).resolve().parent.parent / "demo.db"))

SCHEMA = """
CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    phone TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('customer', 'staff', 'admin')),
    password_hash TEXT NOT NULL
);
CREATE TABLE sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE
);
CREATE TABLE bookings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    seats INTEGER NOT NULL,
    note TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled'))
);
"""

# The one account every fresh database starts with. Test values only.
SEED_ADMIN = {
    "email": os.environ.get("DEMO_ADMIN_EMAIL", "admin@demo.local"),
    "password": os.environ.get("DEMO_ADMIN_PASSWORD", "admin-pass"),
    "name": "Demo Admin",
    "phone": "+10000000000",
}


def connect() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def hash_password(password: str) -> str:
    salt = secrets.token_hex(8)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt.encode(), 100_000).hex()
    return f"{salt}${digest}"


def check_password(password: str, stored: str) -> bool:
    salt, digest = stored.split("$", 1)
    candidate = hashlib.pbkdf2_hmac("sha256", password.encode(), salt.encode(), 100_000).hex()
    return secrets.compare_digest(candidate, digest)


def reset() -> None:
    """Drop everything and start again with only the seed admin."""
    DB_PATH.unlink(missing_ok=True)
    with connect() as conn:
        conn.executescript(SCHEMA)
        conn.execute(
            "INSERT INTO users (email, name, phone, role, password_hash) VALUES (?, ?, ?, 'admin', ?)",
            (SEED_ADMIN["email"], SEED_ADMIN["name"], SEED_ADMIN["phone"], hash_password(SEED_ADMIN["password"])),
        )
