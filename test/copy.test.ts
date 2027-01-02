// The promise that nothing of the developer's is touched, against an app that tries to.
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkStart, copyProject, CopyError, makeCopy, startCopy } from "../src/copy/copy.js";
import { startFolder } from "../src/copy/folder.js";
import { findApi } from "../src/copy/project.js";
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

describe("what stays out of the copy", () => {
  it("doesn't follow a link that leaves the project, and points one inside it at the copy's own file", () => {
    const outside = tempDir({ "private.txt": "theirs", "folder/private.txt": "theirs" });
    const dir = smallApp(TASKS());
    symlinkSync(join(outside, "private.txt"), join(dir, "file-link"));
    symlinkSync(join(outside, "folder"), join(dir, "folder-link"));
    symlinkSync("src/router.js", join(dir, "own-link"));
    const to = join(tempDir(), "copy");
    copyProject(dir, to);
    expect(readdirSync(to).filter((n) => n.includes("link"))).toEqual(["own-link"]);
    expect(realpathSync(join(to, "own-link"))).toBe(realpathSync(join(to, "src/router.js")));
  });

  it("leaves out what git ignores, but for code a build step made", () => {
    const dir = smallApp(TASKS(), { ".gitignore": "uploads/\n*.pem\ndist/\n", "uploads/passport.txt": "theirs", "server.pem": "theirs", "src/own.pem": "theirs", "dist/main.js": "1", "kept.txt": "1" });
    execFileSync("git", ["init", "-q", dir]);
    const to = join(tempDir(), "copy");
    copyProject(dir, to);
    expect(readdirSync(to).sort()).toEqual([".gitignore", "dist", "kept.txt", "node_modules", "package.json", "src"]);
    expect(readdirSync(join(to, "src")).sort()).toEqual(["main.js", "router.js"]);
    expect(readdirSync(join(to, "dist"))).toEqual(["main.js"]);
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

  it("says yes to a step that asks whether to go on, as it's only the copy's empty database", async () => {
    const dir = smallApp(TASKS('import { existsSync } from "node:fs"; if (!existsSync("tables")) { console.error("no such table: users"); process.exit(1); }'), {
      "migrate.js": 'import { writeFileSync } from "node:fs"; import { createInterface } from "node:readline/promises"; const rl = createInterface({ input: process.stdin, output: process.stdout }); if ((await rl.question("Apply these migrations? (y/N) ")) === "y" && (await rl.question("Sure? ")) === "y") writeFileSync("tables", ""); rl.close();',
    });
    const files = makeCopy(dir);
    const copy = await startCopy(files, { ...START, prepare: "node migrate.js" });
    expect((await fetch(`${copy.origin}/health`)).status).toBe(200);
    await copy.stop();
    files.remove();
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

  it("replaces a secret whatever it's called, and keeps only what's clearly harmless", () => {
    const secrets = ["JWT=hunter2hunter2", "DB_PWD=hunter2", "OPENAI=sk-proj-abcDEF123456", "STRIPE=sk_live_abc123", "MAIL_USER=emmanuel", "DB_PWD2=12345", "LOGIN_PIN=4321", "COMPANY=Acme Ltd", "ACCOUNT=9876543210", "PLACE=Hunter2/Hunter2", "TIME_KEY=Europe/Paris"];
    const harmless = ["NODE_ENV=development", "LOG_LEVEL=debug", "PORT=4000", "DEBUG=false", "SALT_ROUNDS=10", "JWT_EXPIRES_IN=7d", "TOKEN_TTL=3600", "SESSION_MS=3600000", "JWT_ALGORITHM=HS256", "UPLOADS=./uploads", "CORS_ORIGIN=http://localhost:3000,http://localhost:5173", "API=http://127.0.0.1:4000/api/v1", "VITE_TIMEZONE=Europe/Paris", "TZ=America/Argentina/Buenos_Aires"];
    const s = filterSettings([...secrets, ...harmless].join("\n"));
    const lines = s.text.trim().split("\n");
    expect(lines.map((l) => l.split("=")[0])).toEqual([...secrets, ...harmless].map((l) => l.split("=")[0]));
    for (const line of secrets) expect(lines).not.toContain(line);
    expect(s.text).not.toMatch(/hunter2|sk-proj|sk_live|emmanuel|Acme|9876543210|4321\b|12345\b/);
    expect(lines.slice(secrets.length)).toEqual(harmless);
    expect(s.left).toEqual([]);
  });

  it("leaves out databases, caches and queues on this machine too, however they're given", () => {
    const names = ["DATABASE_URL=postgresql://me@localhost:5432/myapp", "REDIS_URL=redis://localhost:6379", "AMQP=amqp://localhost", "DB_HOST=localhost", "DB_PORT=5432", "PGHOST=127.0.0.1", "KAFKA_BROKERS=localhost:9092", "ELASTIC=http://localhost:9200", "SEARCH=http://localhost:9200", "TURSO_URL=http://127.0.0.1:8080", "MONGO=mongodb://127.0.0.1/app", "PG_SOCKET=/var/run/postgresql", "HOOK=http://localhost:3000/hooks?key=abc", "PEER=http://me:pw@localhost:3000"];
    const s = filterSettings(`${names.join("\n")}\nDB_LOGGING=true\nDB_FILE=./data/app.db\n`);
    expect(s.left).toEqual(names.map((n) => n.split("=")[0]));
    expect(s.text).toBe("DB_LOGGING=true\nDB_FILE=./app.db\n");
  });

  it("reads a private key over several lines as one value, and keeps the shape code may check", () => {
    const pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQ\nSjAgEAAoIBAQC7VJTUt9Us8cKj==\n-----END PRIVATE KEY-----";
    const s = filterSettings(`SIGNER="${pem}"\nRAW=-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQ==\nENCRYPTION=${Buffer.alloc(32, 7).toString("base64")}\nPROJECT_ID=6f1c2a3b-1111-4222-8333-abcdefabcdef\nLAST=1 # note\n`);
    expect(s.text).not.toMatch(/MII|SjAg|BEGIN|6f1c2a3b/);
    const got = Object.fromEntries(s.text.trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
    expect(Object.keys(got)).toEqual(["SIGNER", "RAW", "ENCRYPTION", "PROJECT_ID", "LAST"]);
    expect(Buffer.from(got.ENCRYPTION!, "base64")).toHaveLength(32);
    expect(got.PROJECT_ID).toMatch(/^[0-9a-f]{8}-/);
    expect(got.LAST).toBe("1");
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

describe("the folder it's started in", () => {
  it("is one in the copy, however it was written", () => {
    const dir = smallApp(TASKS(), { "server/a.js": "1" });
    expect(startFolder(dir, ".")).toBe(".");
    expect(startFolder(dir, dir)).toBe(".");
    expect(startFolder(dir, join(dir, "server"))).toBe("server");
    expect(startFolder(dir, "./server/")).toBe("server");
    for (const out of ["..", "/", tempDir(), join(dir, "..", "other"), "node_modules/left-pad", `${dir}-more`]) expect(startFolder(dir, out)).toBeUndefined();
  });

  it("can be reached through a link, like /tmp on a Mac", () => {
    const dir = smallApp(TASKS(), { "server/a.js": "1" });
    const link = join(tempDir(), "link");
    symlinkSync(dir, link, "junction");
    expect(startFolder(dir, join(link, "server"))).toBe("server");
    expect(startFolder(link, join(dir, "server"))).toBe("server");
  });

  it("can be another package of the same workspace, which is in the copy too", () => {
    const root = tempDir({ "package.json": '{"workspaces":["packages/*"]}', "packages/api/package.json": "{}", "packages/web/package.json": "{}" });
    expect(startFolder(join(root, "packages/api"), "../web")).toBe("../web");
    expect(startFolder(join(root, "packages/api"), "../../..")).toBeUndefined();
  });

  it("is checked again right before starting", async () => {
    const dir = smallApp(TASKS());
    const files = makeCopy(dir);
    for (const folder of [dir, "..", "node_modules/left-pad", "nowhere"]) await expect(startCopy(files, { ...START, folder })).rejects.toThrow("isn't in the copy");
    files.remove();
  });

  it("isn't left by the command either", () => {
    const dir = smallApp(TASKS());
    const start = (command: string) => () => checkStart(dir, { command, folder: "." });
    expect(start(`npm --prefix ${dir} run dev`)).toThrow("by its full path");
    expect(start(`node ${join(dir, "src/main.js")}`)).toThrow("by its full path");
    expect(start(`node src/main.js > ${join(dir, "log.txt")}`)).toThrow("outside the copy");
    expect(start("node src/main.js > log.txt 2>&1")).not.toThrow();
    expect(start("node src/main.js --base /api > /dev/null")).not.toThrow();
  });
});

describe("Prisma's schema in several files", () => {
  const app = (provider: string, files: Record<string, string> = {}) =>
    findApi(
      smallApp(TASKS(), {
        "package.json": JSON.stringify({ name: "small", type: "module", scripts: { dev: "node src/main.js" }, dependencies: { "@prisma/client": "6" } }),
        "prisma/schema/user.prisma": "model User {\n  id Int @id\n}\n",
        "prisma/schema/main.prisma": `generator client {\n  provider = "prisma-client-js"\n}\ndatasource db {\n  provider = "${provider}"\n  url = env("DATABASE_URL")\n}\n`,
        ...files,
      }),
    )!;

  it("says which database it is", () => {
    expect(app("postgresql").serverDatabase).toBe("Postgres");
    expect(app("mysql").serverDatabase).toBe("MySQL");
    expect(app("sqlite").serverDatabase).toBeUndefined();
  });

  it("is named by its folder when the tables are made", () => {
    expect(app("sqlite").prepare).toBe("npx --no-install prisma db push --schema=prisma/schema");
    expect(app("sqlite", { "prisma/schema/migrations/1/migration.sql": "" }).prepare).toBe("npx --no-install prisma migrate deploy --schema=prisma/schema");
  });
});
