// The throwaway copy's own SQLite files: which column holds a user's role, and setting it.
// Only ever given files the copy made (see startCopy), never one of the developer's.
import { usernameOf } from "../auth/test-email.js";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { readRoles } from "../commands/init.js";
import { PASSWORD_FIELD, WHO_FIELD } from "./people.js";

interface Db {
  prepare: (sql: string) => { all: (...p: unknown[]) => Array<Record<string, unknown>>; run: (...p: unknown[]) => { changes: number | bigint } };
  exec: (sql: string) => void;
  close: () => void;
}

/** Node's own SQLite, from Node 22.13. Undefined on an older one. */
function open(path: string): Db | undefined {
  const warn = process.emitWarning;
  try {
    // It's marked experimental, which isn't the developer's concern.
    process.emitWarning = () => {};
    const { DatabaseSync } = createRequire(process.execPath)("node:sqlite") as { DatabaseSync: new (p: string) => Db };
    const db = new DatabaseSync(path);
    db.exec("PRAGMA busy_timeout = 5000");
    return db;
  } catch {
    return undefined;
  } finally {
    process.emitWarning = warn;
  }
}

/** Whether this Node has SQLite at all. Without it, nothing below can say anything about a database. */
export function canReadDatabases(): boolean {
  const db = open(":memory:");
  db?.close();
  return db !== undefined;
}

export const NEEDS_NODE = "Node 22.13 or newer";

/** The roles a database's own rules name, like CHECK (role IN ('customer', 'admin')), read as text: SQLite keeps each table's SQL as it was written. */
export function rolesNamedIn(databases: string[]): string[] {
  const all = databases.flatMap((d) => [d, `${d}-wal`]).filter((f) => existsSync(f));
  return all.map((f) => readRoles(readFileSync(f, "latin1"), true)).sort((a, b) => b.length - a.length)[0] ?? [];
}

const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;

export interface UserTable {
  table: string;
  emailColumn: string;
  roleColumn?: string;
  /** The roles its CHECK allows, when it lists them. */
  roles: string[];
  /** The role this account has. */
  role?: string;
}

/** The table the copy's accounts are in: the one that now holds this address. */
export function userTableOf(databases: string[], email: string): UserTable | undefined {
  for (const path of databases) {
    const db = open(path);
    if (!db) return undefined;
    try {
      for (const t of db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) {
        const table = String(t.name);
        const columns = db.prepare(`PRAGMA table_info(${quoted(table)})`).all().map((c) => String(c.name));
        const roleColumn = columns.find((c) => /^(role|user_?role|account_?type|user_?type)$/i.test(c));
        const rowBy = (c: string) => db.prepare(`SELECT ${roleColumn ? quoted(roleColumn) : "1"} AS x FROM ${quoted(table)} WHERE ${quoted(c)} COLLATE NOCASE IN (?, ?) LIMIT 1`).all(email, usernameOf(email))[0];
        const emailColumn = columns.filter((c) => /^(e_?mail|email_address|username|user_name|login)$/i.test(c)).find(rowBy);
        const row = emailColumn && rowBy(emailColumn);
        if (!row) continue;
        const listed = roleColumn ? new RegExp(String.raw`\b${roleColumn}\b["\x60\]]?\s+IN\s*\(([^)]+)\)`, "i").exec(String(t.sql))?.[1] : undefined;
        return { table, emailColumn, ...(roleColumn ? { roleColumn } : {}), ...(roleColumn && typeof row.x === "string" ? { role: row.x } : {}), roles: listed ? [...listed.matchAll(/'([^']+)'/g)].map((m) => m[1]!) : [] };
      }
    } finally {
      db.close();
    }
  }
  return undefined;
}

/** Who has an account in the copy, by the name or address they'd sign in with: whoever came with the app. */
export function namesOfPeople(databases: string[]): string[] {
  const out: string[] = [];
  for (const path of databases) {
    const db = open(path);
    if (!db) return out;
    try {
      for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()) {
        const columns = db.prepare(`PRAGMA table_info(${quoted(String(t.name))})`).all().map((c) => String(c.name));
        if (!columns.some((c) => PASSWORD_FIELD.test(c))) continue;
        for (const c of columns.filter((c) => WHO_FIELD.test(c))) {
          for (const row of db.prepare(`SELECT ${quoted(c)} AS x FROM ${quoted(String(t.name))} LIMIT 3`).all()) if (typeof row.x === "string" && row.x) out.push(row.x);
        }
      }
    } finally {
      db.close();
    }
  }
  return [...new Set(out)];
}

/** Give one account its role, straight in the copy's database. */
export async function setRole(databases: string[], column: string, email: string, role: string): Promise<void> {
  const [table, roleColumn] = column.split(".") as [string, string];
  if (databases.length && !canReadDatabases()) throw new Error(`that needs ${NEEDS_NODE}, and this is Node ${process.versions.node}`);
  const users = userTableOf(databases, email);
  if (!users) throw new Error(databases.length ? "the account isn't in it" : "the app hasn't made one");
  if (users.table !== table) throw new Error(`the account is in ${users.table}, not ${table}`);
  for (const path of databases) {
    const db = open(path);
    if (!db) continue;
    try {
      const has = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").all(table).length;
      if (has && Number(db.prepare(`UPDATE ${quoted(table)} SET ${quoted(roleColumn)} = ? WHERE ${quoted(users.emailColumn)} COLLATE NOCASE IN (?, ?)`).run(role, email, usernameOf(email)).changes) > 0) return;
    } finally {
      db.close();
    }
  }
  throw new Error(`no row was changed in ${column}`);
}
