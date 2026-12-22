// The throwaway copy's own SQLite files: which column holds a user's role, and setting it.
// Only ever given files the copy made (see startCopy), never one of the developer's.
import { createRequire } from "node:module";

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

const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;

export interface UserTable {
  table: string;
  emailColumn: string;
  roleColumn?: string;
  /** The roles its CHECK allows, when it lists them. */
  roles: string[];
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
        const emailColumn = columns.find((c) => /^(e_?mail|email_address|username|login)$/i.test(c));
        if (!emailColumn) continue;
        if (!db.prepare(`SELECT 1 AS x FROM ${quoted(table)} WHERE ${quoted(emailColumn)} = ? COLLATE NOCASE LIMIT 1`).all(email).length) continue;
        const roleColumn = columns.find((c) => /^(role|user_?role|account_?type|user_?type)$/i.test(c));
        const listed = roleColumn ? new RegExp(String.raw`\b${roleColumn}\b["\x60\]]?\s+IN\s*\(([^)]+)\)`, "i").exec(String(t.sql))?.[1] : undefined;
        return { table, emailColumn, ...(roleColumn ? { roleColumn } : {}), roles: listed ? [...listed.matchAll(/'([^']+)'/g)].map((m) => m[1]!) : [] };
      }
    } finally {
      db.close();
    }
  }
  return undefined;
}

/** Give one account its role, straight in the copy's database. */
export async function setRole(databases: string[], column: string, email: string, role: string): Promise<void> {
  const [table, roleColumn] = column.split(".") as [string, string];
  const users = userTableOf(databases, email);
  if (!users) throw new Error(databases.length ? "the account isn't in it (this needs Node 22.13 or newer)" : "the app hasn't made one");
  if (users.table !== table) throw new Error(`the account is in ${users.table}, not ${table}`);
  for (const path of databases) {
    const db = open(path);
    if (!db) continue;
    try {
      const has = db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").all(table).length;
      if (has && Number(db.prepare(`UPDATE ${quoted(table)} SET ${quoted(roleColumn)} = ? WHERE ${quoted(users.emailColumn)} = ? COLLATE NOCASE`).run(role, email).changes) > 0) return;
    } finally {
      db.close();
    }
  }
  throw new Error(`no row was changed in ${column}`);
}
