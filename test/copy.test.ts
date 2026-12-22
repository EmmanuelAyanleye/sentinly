// The promise that nothing of the developer's is touched, against an app that tries to.
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { copyProject, CopyError, makeCopy, startCopy } from "../src/copy/copy.js";
import { filterSettings, writeSettings } from "../src/copy/settings.js";
import { smallApp, TASKS } from "./small-app.js";
import { tempDir } from "./helpers.js";

const START = { command: "npm run dev", folder: ".", env: {} };
const hasSqlite = (() => {
  try {
    createRequire(import.meta.url)("node:sqlite");
    return true;
  } catch {
    return false;
  }
})();
const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

describe("what goes into the copy", () => {
  it("takes the code, and leaves settings, databases, git and Sentinly's own files", () => {
    const dir = smallApp(TASKS(), {
      ".env": "SECRET=real\n",
      ".env.example": "SECRET=\n",
      "data/app.db": "SQLite format 3\0real data",
      "data/no-extension": "SQLite format 3\0real data",
      "sentinly.yml": "version: 1\n",
      "sentinly/sentinly.lock": "{}",
      ".git/HEAD": "ref: x",
      "src/lib/a.js": "1",
    });
    const to = join(tempDir(), "copy");
    copyProject(dir, to);
    expect(readdirSync(to).sort()).toEqual([".env.example", "data", "node_modules", "package.json", "src"]);
    expect(readdirSync(join(to, "data"))).toEqual([]);
    expect(existsSync(join(to, "src/lib/a.js"))).toBe(true);
    expect(readFileSync(join(to, "node_modules/left-pad/index.js"), "utf8")).toContain("module.exports");
  });
});

describe("a copy of an app that reaches for the developer's things", () => {
  it("runs on its own port even when the port is hard-coded and taken, and is gone afterwards", async () => {
    // The developer's own server, on the very port the code asks for.
    const theirs = createServer((s) => s.end("HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\ntheirs"));
    await new Promise<void>((ok) => theirs.listen(0, "127.0.0.1", ok));
    const port = (theirs.address() as { port: number }).port;
    const files = makeCopy(smallApp(TASKS("", `server.listen(${port}, "0.0.0.0")`)));
    const copy = await startCopy(files, START);
    expect(copy.origin).not.toContain(`:${port}`);
    expect(await (await fetch(`${copy.origin}/health`)).json()).toEqual({ ok: true });
    await copy.stop();
    files.remove();
    await expect(fetch(`${copy.origin}/health`)).rejects.toThrow();
    expect(existsSync(files.temp)).toBe(false);
    theirs.close();
  });

  it("can't reach another machine, or a database the developer runs, and says what it tried", async () => {
    let reached = 0;
    const database = createServer(() => reached++);
    await new Promise<void>((ok) => database.listen(0, "127.0.0.1", ok));
    const port = (database.address() as { port: number }).port;
    const files = makeCopy(
      smallApp(
        TASKS(`
import net from "node:net";
app.get("/reach", async (req, res) => {
  const tried = [];
  for (const [host, port] of [["127.0.0.1", ${port}], ["localhost", ${port}], ["192.0.2.1", 5432]]) {
    tried.push(await new Promise((ok) => { const s = net.connect(port, host, () => ok("reached")); s.on("error", (e) => ok(e.code)); }));
  }
  tried.push(await new Promise((ok) => { const s = net.connect("/tmp/.s.PGSQL.5432", () => ok("reached")); s.on("error", (e) => ok(e.code)); }));
  tried.push(await fetch("https://api.example.com/pay").then(() => "reached", (e) => e.cause.code));
  tried.push(await fetch("http://127.0.0.1:" + server.address().port + "/health").then((r) => r.status));
  res.json(200, tried);
});`),
      ),
    );
    const copy = await startCopy(files, START);
    const no = "ECONNREFUSED";
    // Everything refused but the app itself.
    expect(await (await fetch(`${copy.origin}/reach`)).json()).toEqual([no, no, no, no, no, 200]);
    expect(copy.refused()).toEqual(["/tmp/.s.PGSQL.5432", "192.0.2.1:5432", "api.example.com:443", `127.0.0.1:${port}`, `localhost:${port}`].sort());
    await copy.stop();
    files.remove();
    expect(reached).toBe(0);
    database.close();
  });

  it.skipIf(!hasSqlite)("opens a new, empty database in place of the developer's, even by its full path", async () => {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (p: string) => { exec: (s: string) => void; prepare: (s: string) => { all: () => unknown[] }; close: () => void } };
    const real = join(tempDir(), "real.db");
    const db = new DatabaseSync(real);
    db.exec("CREATE TABLE t (x); INSERT INTO t VALUES ('precious')");
    db.close();
    const before = readFileSync(real);
    const files = makeCopy(
      smallApp(
        TASKS(`
import { DatabaseSync } from "node:sqlite";
app.get("/rows", (req, res) => {
  const rows = [];
  for (const path of [${JSON.stringify(real)}, "file:" + ${JSON.stringify(real)}, "data.db"]) {
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE IF NOT EXISTS t (x)");
    rows.push(db.prepare("SELECT x FROM t").all().length);
    db.exec("DROP TABLE t");
    db.close();
  }
  res.json(200, rows);
});`),
      ),
    );
    const copy = await startCopy(files, START);
    expect(await (await fetch(`${copy.origin}/rows`)).json()).toEqual([0, 0, 0]);
    await copy.stop();
    files.remove();
    expect(readFileSync(real).equals(before)).toBe(true);
  });

  it("does the same for the better-sqlite3 package, imported or required, and for the home folder", async () => {
    // A stand-in for the package: it answers with the path it was really given.
    const files = makeCopy(
      smallApp(
        TASKS(`
import { homedir } from "node:os";
import { createRequire } from "node:module";
import Imported from "better-sqlite3";
const Required = createRequire(import.meta.url)("better-sqlite3");
app.get("/paths", (req, res) => res.json(200, [new Imported("/Users/me/real.db").name, new Required("/Users/me/real.db").name, new Imported("local.db").name, homedir(), process.env.HOME]));`),
        { "node_modules/better-sqlite3/package.json": '{"name":"better-sqlite3","main":"lib/index.js"}', "node_modules/better-sqlite3/lib/index.js": 'module.exports = require("./database");', "node_modules/better-sqlite3/lib/database.js": "function Database(name) { this.name = name; } module.exports = Database;" },
      ),
    );
    const copy = await startCopy(files, START);
    const [imported, required, local, home, HOME] = (await (await fetch(`${copy.origin}/paths`)).json()) as string[];
    expect(imported).toContain(files.temp);
    expect(required).toBe(imported);
    expect(local).toBe("local.db");
    expect(home).toContain(files.temp);
    expect(HOME).toBe(home);
    await copy.stop();
    files.remove();
  });

  it("makes the empty database's tables first, when that's a step of its own", async () => {
    const dir = smallApp(TASKS('import { existsSync } from "node:fs"; if (!existsSync("tables")) { console.error("no such table: users"); process.exit(1); }'), {
      "migrate.js": 'import { writeFileSync } from "node:fs"; writeFileSync("tables", "");',
    });
    const files = makeCopy(dir);
    const copy = await startCopy(files, { ...START, prepare: "node migrate.js" });
    expect((await fetch(`${copy.origin}/health`)).status).toBe(200);
    await copy.stop();
    files.remove();
    expect(existsSync(join(dir, "tables"))).toBe(false);
  });

  it("gets none of the developer's environment", async () => {
    process.env.STRIPE_SECRET_KEY = "not-a-real-one";
    const files = makeCopy(smallApp(TASKS(`app.get("/env", (req, res) => res.json(200, Object.keys(process.env)));`)));
    const copy = await startCopy(files, { ...START, env: { WRITE_LIMIT_PER_MINUTE: "9" } });
    const names = (await (await fetch(`${copy.origin}/env`)).json()) as string[];
    expect(names).toContain("WRITE_LIMIT_PER_MINUTE");
    expect(names).not.toContain("STRIPE_SECRET_KEY");
    await copy.stop();
    files.remove();
    delete process.env.STRIPE_SECRET_KEY;
  });

  it("stops by itself when Sentinly is killed", async () => {
    const dir = smallApp(TASKS(`import { writeFileSync } from "node:fs"; writeFileSync("pid", String(process.pid));`));
    // Stands in for the Sentinly process.
    const owner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"]);
    const files = makeCopy(dir);
    const copy = await startCopy(files, START, { owner: owner.pid! });
    const pid = Number(readFileSync(join(files.dir, "pid"), "utf8"));
    expect(gone(pid)).toBe(false);
    owner.kill("SIGKILL");
    for (let i = 0; i < 40 && !gone(pid); i++) await new Promise((r) => setTimeout(r, 100));
    expect(gone(pid)).toBe(true);
    await copy.stop();
    files.remove();
  });

  it("says what the app said when it can't start, and leaves nothing behind", async () => {
    const files = makeCopy(smallApp('console.error("JWT_SECRET is required"); process.exit(1);'));
    const err = (await startCopy(files, START).catch((e: unknown) => e)) as CopyError;
    expect(err).toBeInstanceOf(CopyError);
    expect(err.message).toContain("JWT_SECRET is required");
    files.remove();
    expect(existsSync(files.temp)).toBe(false);
  });
});

describe("stand-in settings", () => {
  it("keeps names and harmless values, swaps secrets for random ones, and drops other machines", () => {
    const s = filterSettings(
      [
        "PORT=4000",
        "FEATURE_X=true",
        "JWT_SECRET='super-secret-value-1234567890'",
        "WALLET_PRIVATE_KEY=0x1234567890abcdef1234567890abcdef",
        "DATABASE_URL=postgres://me:pw@db.example.com/prod",
        "LOCAL_DB=postgres://me:pw@localhost/dev",
        "SQLITE=file:/Users/me/app/dev.db?mode=rwc",
        "SMTP_HOST=smtp.example.com",
        "FRONTEND_URL=http://localhost:5173",
        "OWNER=me@gmail.com",
        "UPLOADS=/Users/me/uploads",
        "EMPTY=",
      ].join("\n"),
    );
    const got = Object.fromEntries(s.text.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    expect(got).toMatchObject({ PORT: "4000", FEATURE_X: "true", FRONTEND_URL: "http://localhost:5173", OWNER: "sentinly@example.com", EMPTY: "", SQLITE: "file:./dev.db?mode=rwc" });
    expect(got.JWT_SECRET).toHaveLength("super-secret-value-1234567890".length);
    expect(got.WALLET_PRIVATE_KEY).toMatch(/^0x[0-9a-f]{32}$/);
    expect(s.text).not.toMatch(/super-secret|1234567890abcdef|example\.com\/prod|gmail|Users/);
    expect(s.left).toEqual(["DATABASE_URL", "LOCAL_DB", "SMTP_HOST", "UPLOADS"]);
  });

  it("writes them only in the copy", () => {
    const dir = smallApp(TASKS(), { ".env": "API_KEY=real-key-123\n" });
    const files = makeCopy(dir);
    expect(existsSync(join(files.dir, ".env"))).toBe(false);
    writeSettings(dir, files.dir, ["."]);
    expect(readFileSync(join(files.dir, ".env"), "utf8")).toMatch(/^API_KEY=(?!real-key-123)/);
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("API_KEY=real-key-123\n");
    files.remove();
    writeFileSync(join(dir, ".env"), "");
  });
});
