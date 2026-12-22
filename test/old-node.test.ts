// On a Node with no SQLite of its own (before 22.13), Sentinly can't read the copy's database, so it
// can't make an admin. It has to say so, not map one kind of user and call that everything.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { formatAuto, runAuto } from "../src/commands/auto.js";
import { rolesNamedIn } from "../src/copy/database.js";
import { smallApp, TASKS } from "./small-app.js";
import { tempDir } from "./helpers.js";

vi.mock("../src/copy/database.js", async (original) => ({ ...(await original<object>()), canReadDatabases: () => false, userTableOf: () => undefined }));

/** What SQLite writes at the start of a file: its name, and further on the SQL of each table. */
const database = (sql: string) => `import { writeFileSync } from "node:fs"; writeFileSync("app.db", "SQLite format 3\\0" + "\\0".repeat(200) + ${JSON.stringify(sql)});`;

describe("a database Node can't read", () => {
  it("stops when the database names several roles, and says which Node it needs", async () => {
    const dir = smallApp(TASKS(database("CREATE TABLE users (role TEXT CHECK (role IN ('customer', 'admin')))")));
    const err = (await runAuto({ cwd: dir, env: {} }).catch((e: unknown) => e)) as Error;
    expect(err.message).toContain("several kinds of user (customer, admin)");
    expect(err.message).toContain("Node 22.13 or newer");
    expect(err.message).toContain("Nothing of yours was changed");
    expect(existsSync(join(dir, "sentinly.yml"))).toBe(false);
  }, 30_000);

  it("goes on when there's only one kind of user", async () => {
    const dir = smallApp(TASKS(database("CREATE TABLE users (email TEXT)")));
    expect(formatAuto(await runAuto({ cwd: dir, env: {} }))).toContain("The copy is deleted");
  }, 30_000);

  it("finds the roles in a real database's file, still in its write-ahead log or not", () => {
    let sqlite: { DatabaseSync: new (p: string) => { exec: (sql: string) => void; close: () => void } };
    try {
      sqlite = createRequire(import.meta.url)("node:sqlite");
    } catch {
      return;
    }
    const path = join(tempDir(), "a.db");
    const db = new sqlite.DatabaseSync(path);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE users (role TEXT CHECK (role IN ('Customer', 'Admin')))");
    expect(rolesNamedIn([path])).toEqual(["Customer", "Admin"]);
    db.close();
    expect(rolesNamedIn([path])).toEqual(["Customer", "Admin"]);
    writeFileSync(path, readFileSync(path));
  });
});
