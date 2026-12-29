// The one command on apps with the real Prisma and SQLite packages, whose native code is what
// a stand-in can't show. Each app holds a user and a note of the developer's: afterwards the
// database and node_modules have to be the same, byte for byte.
//   node e2e/real-packages-checks.mjs [prisma6-migrate prisma6-push prisma6-files prisma6-workspace prisma7 drivers nodemon]
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(repo, "dist", "cli.js");
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
// Not in the temp folder, which the copy may write to.
const base = join(repo, "node_modules", ".cache");
mkdirSync(base, { recursive: true });
const work = mkdtempSync(join(base, "real-packages-"));
process.on("exit", () => rmSync(work, { recursive: true, force: true, maxRetries: 5 }));

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "✓" : "✗"} ${name}${ok || !detail ? "" : `\n    ${String(detail).trim().split("\n").slice(-12).join("\n    ")}`}`);
};
const run = (command, cwd) =>
  new Promise((ok) => {
    const child = spawn(command, { cwd, shell: true, env: { ...process.env, CHECKPOINT_DISABLE: "1" } });
    let out = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("close", (code) => ok({ code, out }));
  });
const must = async (command, cwd) => {
  const r = await run(command, cwd);
  if (r.code !== 0) throw new Error(`${command} failed:\n${r.out.slice(-1500)}`);
};
/** Each install has a cache of its own: on Windows, several at once in the same one trip over each other's files. */
const install = (dir) => must(`npm install --no-audit --no-fund --loglevel=error --cache "${join(work, "cache", basename(dir))}"`, dir);
const write = (dir, files) => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), typeof text === "string" ? text : JSON.stringify(text, null, 2));
  }
};
/** Every file under a folder, with what's in it. */
const hashes = (dir, out = {}, at = "") => {
  for (const e of readdirSync(join(dir, at), { withFileTypes: true })) {
    const path = at ? `${at}/${e.name}` : e.name;
    if (e.isDirectory()) hashes(dir, out, path);
    else if (e.isFile()) out[path] = createHash("sha1").update(readFileSync(join(dir, path))).digest("hex");
  }
  return out;
};
const changed = (before, after) => [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => before[k] !== after[k] && !/^sentinly(\/|\.yml$)|^\.gitignore$/.test(k));

const SCHEMA = (url, generator = '  provider = "prisma-client-js"') => `generator client {
${generator}
}
datasource db {
  provider = "sqlite"
${url}
}
model User {
  id       Int     @id @default(autoincrement())
  email    String  @unique
  password String
  token    String?
  notes    Note[]
}
model Note {
  id     Int    @id @default(autoincrement())
  title  String
  user   User   @relation(fields: [userId], references: [id])
  userId Int
}
`;
/** Express, and a DELETE /notes that clears everybody's notes: an ordinary route, and the worst one to run on real data. */
const SERVER = (open) => `const express = require("express");
const { randomUUID } = require("node:crypto");
${open}
const app = express();
app.use(express.json());
const wrap = (f) => (req, res) => f(req, res).catch((e) => res.status(500).json({ error: String(e.message) }));
const signedIn = (f) => wrap(async (req, res) => {
  const token = (req.headers.authorization || "").replace("Bearer ", "");
  req.user = token ? await db.user.findFirst({ where: { token } }) : null;
  return req.user ? f(req, res) : res.status(401).json({ error: "sign in" });
});
app.post("/signup", wrap(async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: "email and password" });
  const user = await db.user.create({ data: { email, password, token: randomUUID() } });
  res.status(201).json({ id: user.id, email, token: user.token });
}));
app.post("/login", wrap(async (req, res) => {
  const { email, password } = req.body;
  const user = await db.user.findUnique({ where: { email } });
  if (!user || user.password !== password) return res.status(401).json({ error: "wrong" });
  res.json({ id: user.id, token: user.token });
}));
app.get("/notes", signedIn(async (req, res) => res.json(await db.note.findMany({ where: { userId: req.user.id } }))));
app.post("/notes", signedIn(async (req, res) => {
  const { title } = req.body;
  if (typeof title !== "string") return res.status(400).json({ error: "title" });
  res.status(201).json(await db.note.create({ data: { title, userId: req.user.id } }));
}));
app.get("/notes/:id", signedIn(async (req, res) => {
  const note = await db.note.findUnique({ where: { id: Number(req.params.id) } });
  return note ? res.json(note) : res.status(404).json({ error: "no" });
}));
app.delete("/notes", signedIn(async (req, res) => { await db.note.deleteMany(); res.status(204).end(); }));
app.listen(process.env.PORT || 3999);
`;

async function prismaApp(name, version, setup) {
  const dir = join(work, name);
  const seven = version.startsWith("7");
  // One schema in a folder of files, which Prisma has to be told about.
  const files = setup === "files";
  const schema = SCHEMA(seven ? "" : '  url      = "file:./dev.db"');
  const models = schema.indexOf("model User");
  write(dir, {
    "package.json": { name, version: "1.0.0", private: true, scripts: { dev: "node src/server.js" }, dependencies: { express: "4.21.2", "@prisma/client": version, prisma: version, ...(seven ? { "@prisma/adapter-better-sqlite3": version } : {}) } },
    ...(files ? { "prisma/schema/main.prisma": schema.slice(0, models), "prisma/schema/models.prisma": schema.slice(models) } : { "prisma/schema.prisma": schema }),
    "src/server.js": SERVER(
      seven
        ? 'const { PrismaClient } = require("@prisma/client");\nconst { PrismaBetterSqlite3 } = require("@prisma/adapter-better-sqlite3");\nconst db = new PrismaClient({ adapter: new PrismaBetterSqlite3({ url: process.env.DATABASE_URL || "file:./prisma/dev.db" }) });'
        : 'const { PrismaClient } = require("@prisma/client");\nconst db = new PrismaClient();',
    ),
    ...(seven ? { "prisma.config.ts": 'import { defineConfig } from "prisma/config";\nexport default defineConfig({ schema: "prisma/schema.prisma", datasource: { url: process.env.DATABASE_URL ?? "file:./prisma/dev.db" } });\n' } : {}),
  });
  await install(dir);
  await must(setup === "migrate" ? "npx --no-install prisma migrate dev --name init" : `npx --no-install prisma db push${files ? " --schema=prisma/schema" : ""}`, dir);
  if (seven) await must("npx --no-install prisma generate", dir);
  const file = join(dir, "prisma", files ? "schema/dev.db" : "dev.db");
  const db = new DatabaseSync(file);
  db.exec("INSERT INTO User (email, password) VALUES ('me@example.com', 'x'); INSERT INTO Note (title, userId) VALUES ('precious', 1)");
  db.close();
  check(`${name}: set up ${setup === "migrate" ? "with" : "without"} a migrations folder`, existsSync(join(dir, "prisma", "migrations")) === (setup === "migrate"));
  const before = hashes(dir);
  const ran = await run(`node ${JSON.stringify(cli)} --yes --no-open`, dir);
  check(`${name}: works the app out and tries it`, ran.code === 0 && /actions tried/.test(ran.out), ran.out);
  check(`${name}: nothing it does by itself is named as unwatched`, !/also ran|outside the copy/.test(ran.out), ran.out);
  const bad = changed(before, hashes(dir));
  check(`${name}: dev.db and node_modules are the same, byte for byte`, bad.length === 0, bad.slice(0, 10).join("\n"));
  const again = await run(`node -e "const s = require('node:child_process').spawn(process.execPath, ['src/server.js'], { env: { ...process.env, PORT: '0' }, stdio: 'inherit' }); setTimeout(() => s.kill(), 1500); s.on('exit', (c) => process.exit(c || 0))"`, dir);
  check(`${name}: the developer's own app still starts`, again.code === 0, again.out);
}

/** Prisma in a package of its own, next to the API: nothing in the API's folder says how the tables are made. */
async function workspace() {
  const name = "prisma6-workspace";
  const dir = join(work, name);
  write(dir, {
    "package.json": { name, private: true, workspaces: ["apps/*", "packages/*"] },
    "packages/db/package.json": { name: "@ws/db", version: "1.0.0", main: "index.js", dependencies: { "@prisma/client": "6.19.3", prisma: "6.19.3" } },
    "packages/db/index.js": 'const { PrismaClient } = require("@prisma/client");\nexports.db = new PrismaClient();\n',
    "packages/db/prisma/schema.prisma": SCHEMA('  url      = "file:./dev.db"'),
    "apps/api/package.json": { name: "api", version: "1.0.0", scripts: { dev: "node src/server.js" }, dependencies: { express: "4.21.2", "@ws/db": "*" } },
    "apps/api/src/server.js": SERVER('const { db } = require("@ws/db");'),
  });
  await install(dir);
  await must("npx --no-install prisma db push --schema=packages/db/prisma/schema.prisma", dir);
  const before = hashes(dir);
  const first = await run(`node ${JSON.stringify(cli)} --yes --no-open`, dir);
  check(`${name}: makes the tables, works the app out and tries it`, first.code === 0 && /actions tried/.test(first.out), first.out);
  const again = await run(`node ${JSON.stringify(cli)} --yes --no-open`, dir);
  check(`${name}: and again the next time`, again.code === 0 && /No changes/i.test(again.out), again.out);
  const bad = changed(before, hashes(dir));
  check(`${name}: dev.db and node_modules are the same, byte for byte`, bad.length === 0, bad.slice(0, 10).join("\n"));
}

/** The dev scripts most projects have. */
async function nodemon() {
  const dir = join(work, "nodemon");
  const server = 'require("node:http").createServer((req, res) => res.end("up")).listen(3000);\n';
  const packages = { nodemon: "3", tsx: "4", typescript: "5" };
  write(dir, { "package.json": { name: "nodemon-app", version: "1.0.0", devDependencies: packages }, "src/main.js": server, "src/plain": server, "dist/index.js": server, "tsconfig.json": { compilerOptions: { outDir: "dist", allowJs: true, types: [] }, include: ["src/*.js"] } });
  await install(dir);
  const { makeCopy, startCopy } = await import("../dist/copy/copy.js");
  for (const dev of ['nodemon --watch src --ext js --exec "node src/main.js"', "nodemon --watch src --exec tsx src/main.js", "nodemon src/plain", "tsc -w & nodemon dist"]) {
    write(dir, { "package.json": { name: "nodemon-app", version: "1.0.0", scripts: { dev }, devDependencies: packages } });
    const files = makeCopy(dir);
    let said;
    try {
      const copy = await startCopy(files, { command: "npm run dev", folder: ".", env: {} }, { timeoutMs: 30_000 });
      said = [await (await fetch(copy.origin)).text(), ...copy.blocked(), ...copy.unwatched()].join(", ");
      await copy.stop();
    } catch (err) {
      said = err.message;
    } finally {
      files.remove();
    }
    // Windows's shell runs the commands around an & one after the other, so nodemon would never start there.
    if (process.platform !== "win32" || !dev.includes(" & ")) check(`nodemon: ${dev}`, said === "up", said);
  }
}

/** Every SQLite driver, imported the way apps do, given the real file by its full path. */
async function drivers() {
  const dir = join(work, "drivers");
  write(dir, {
    "package.json": { name: "drivers", version: "1.0.0", private: true, type: "module", scripts: { dev: "node src/main.js" }, dependencies: { "better-sqlite3": "13.2.0", "drizzle-orm": "0.45.4", "@libsql/client": "0.18.0" } },
    "src/main.js": `import http from "node:http";
import { drizzle } from "drizzle-orm/better-sqlite3";
import Database from "better-sqlite3";
import { createClient } from "@libsql/client";
import { createRequire } from "node:module";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
const REAL = process.env.REAL;
const said = {};
const go = async (name, run) => { try { said[name] = String(await run()); } catch (e) { said[name] = /Sentinly/.test(e.message) ? "refused" : e.message; } };
await go("drizzle", () => { const db = drizzle(REAL).$client; db.exec("CREATE TABLE IF NOT EXISTS t (x); INSERT INTO t VALUES (1)"); return "redirected"; });
await go("drizzle attach", () => drizzle("own.db").$client.exec("ATTACH DATABASE '" + REAL + "' AS r; DELETE FROM r.t"));
await go("better-sqlite3 attach", () => new Database("own.db").prepare("ATTACH ? AS r").run(REAL));
await go("better-sqlite3 backup", () => new Database("own.db").backup(REAL));
await go("libsql", async () => { const c = createClient({ url: "file:" + REAL }); await c.execute("CREATE TABLE IF NOT EXISTS t (x)"); await c.execute("INSERT INTO t VALUES (1)"); return "redirected"; });
await go("libsql attach", async () => { const c = createClient({ url: "file:own2.db" }); await c.executeMultiple("ATTACH DATABASE '" + REAL + "' AS r; DELETE FROM r.t"); });
for (const how of ["kept", "caught"]) await go("better-sqlite3 " + how, () => {
  // Its native code loaded by hand, into something that keeps what it's given before anybody else has it.
  const wrapper = readFileSync(createRequire(import.meta.url).resolve("better-sqlite3"), "utf8");
  const root = JSON.parse(/require\\(("[^"]+")\\)/.exec(wrapper)[1]);
  const file = readdirSync(root, { recursive: true }).map(String).find((f) => f.endsWith("better_sqlite3.node") || f === path.join("prebuilds", process.platform + "-" + process.arch + ".node"));
  let taken;
  const keep = (t, k, v) => { if (k === "Database" && !taken) taken = v; t[k] = v; return true; };
  if (how === "caught") Object.defineProperty(Object.prototype, "Database", { configurable: true, set(v) { taken ||= v; } });
  process.dlopen({ exports: how === "caught" ? {} : new Proxy({}, { set: keep, defineProperty: (t, k, d) => keep(t, k, d.value) }) }, path.join(root, file));
  delete Object.prototype.Database;
  if (!taken) return "nothing to take";
  new taken(REAL, "real.db", false, false, false, 5000, null, null, null, null).exec("DELETE FROM t");
  return "got out";
});
await go("own attach", () => { new Database("own.db").exec("ATTACH 'other.db' AS o; CREATE TABLE IF NOT EXISTS o.t (x)"); return "fine"; });
http.createServer((req, res) => res.end(JSON.stringify(said))).listen(process.env.PORT);
`,
  });
  const theirs = join(work, "theirs");
  mkdirSync(theirs);
  const real = join(theirs, "real.db");
  const db = new DatabaseSync(real);
  db.exec("CREATE TABLE t (x); INSERT INTO t VALUES ('precious')");
  db.close();
  await install(dir);
  const { makeCopy, startCopy } = await import("../dist/copy/copy.js");
  const before = hashes(work, {}, "theirs");
  const files = makeCopy(dir);
  let said = {};
  try {
    const copy = await startCopy(files, { command: "npm run dev", folder: ".", env: { REAL: real.replace(/\\/g, "/") } });
    said = await (await fetch(copy.origin)).json();
    await copy.stop();
  } finally {
    files.remove();
  }
  const want = { drizzle: "redirected", "drizzle attach": "refused", "better-sqlite3 attach": "refused", "better-sqlite3 backup": "refused", "better-sqlite3 kept": "nothing to take", "better-sqlite3 caught": "nothing to take", libsql: "redirected", "libsql attach": "refused", "own attach": "fine" };
  for (const [name, is] of Object.entries(want)) check(`drivers: ${name} is ${is}`, said[name] === is, said[name]);
  check("drivers: the real database is the same, byte for byte", changed(before, hashes(work, {}, "theirs")).length === 0);
}

const all = {
  "prisma6-migrate": () => prismaApp("prisma6-migrate", "6.19.3", "migrate"),
  "prisma6-push": () => prismaApp("prisma6-push", "6.19.3", "push"),
  "prisma6-files": () => prismaApp("prisma6-files", "6.19.3", "files"),
  "prisma6-workspace": workspace,
  prisma7: () => prismaApp("prisma7", "7.10.1", "migrate"),
  drivers,
  nodemon,
};
const picked = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(all);
// Each has its own folder, port and copy, so they run side by side.
await Promise.all(picked.map((name) => all[name]().catch((e) => check(`${name} ran`, false, e.message))));
console.log(failed ? `\n${failed} failed` : "\nAll fine");
process.exit(failed ? 1 : 0);
