// Each way code in the copy could get past the guard, or reach the developer's real files.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createSocket } from "node:dgram";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AutoError, runAuto } from "../src/commands/auto.js";
import { readyPrisma } from "../src/copy/prisma.js";
import { makeCopy, NotStartedError, onlyStartsOthers, startCopy, UnguardedError, watchFor, type Copy, type CopyFiles } from "../src/copy/copy.js";
import { copyLimits } from "../src/copy/run.js";
import { cantGuard } from "../src/copy/scripts.js";
import { tempDir } from "./helpers.js";
import { smallApp, TASKS } from "./small-app.js";

const START = { command: "npm run dev", folder: ".", env: {} };
const sqlite = (() => {
  try {
    return createRequire(import.meta.url)("node:sqlite") as { DatabaseSync: new (p: string) => { exec: (s: string) => void; close: () => void } };
  } catch {
    return undefined;
  }
})();

/** The developer's things, outside the temp folder: a JSON file, a database, and a service. */
let theirs: string;
let service: ReturnType<typeof createServer>;
let port: number;
let reached = 0;
beforeAll(async () => {
  const base = join(process.cwd(), "node_modules", ".cache");
  mkdirSync(base, { recursive: true });
  theirs = mkdtempSync(join(base, "theirs-"));
  writeFileSync(join(theirs, "data.json"), '{"precious":1}');
  if (sqlite) {
    const db = new sqlite.DatabaseSync(join(theirs, "real.db"));
    db.exec("CREATE TABLE t (x); INSERT INTO t VALUES ('precious')");
    db.close();
  }
  service = createServer((s) => (reached++, s.destroy()));
  await new Promise<void>((ok) => service.listen(0, "127.0.0.1", ok));
  port = (service.address() as { port: number }).port;
});
afterAll(() => {
  service.close();
  rmSync(theirs, { recursive: true, force: true });
});
const state = () => readdirSync(theirs).sort().map((n) => `${n} ${createHash("sha1").update(readFileSync(join(theirs, n))).digest("hex")}`);

/** Run an app in the copy, and check nothing of the developer's changed or was reached. */
async function inCopy(main: string, use: (copy: Copy, files: CopyFiles) => Promise<void>, extra: Record<string, string> = {}) {
  const [before, met] = [state(), reached];
  const files = makeCopy(smallApp(main, extra));
  try {
    const copy = await startCopy(files, START);
    try {
      await use(copy, files);
    } finally {
      await copy.stop();
    }
  } finally {
    files.remove();
  }
  expect(state()).toEqual(before);
  expect(reached).toBe(met);
}
const get = async (copy: Copy, path: string) => (await fetch(`${copy.origin}${path}`)).json();

/** What each unguarded process tries: the service, and the file. Prints what happened. */
const REACH = () => `
const net = require("net"), fs = require("fs");
let wrote; try { fs.writeFileSync(${JSON.stringify(join(theirs, "data.json"))}, "gone"); wrote = "wrote"; } catch (e) { wrote = e.code; }
const s = net.connect(${port}, "127.0.0.1", () => say("reached")); s.on("error", (e) => say(e.code));
function say(met) { const out = JSON.stringify([wrote, met]); const w = require("worker_threads"); if (w.isMainThread) console.log(out); else w.parentPort.postMessage(out); }
`;

describe("processes and workers the app starts", () => {
  it("get the guard too, with an environment or options of their own", async () => {
    const main = TASKS(`
import cp from "node:child_process";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
const reach = fileURLToPath(new URL("./reach.cjs", import.meta.url));
const PATH = process.env.PATH;
const said = (child) => new Promise((ok) => { let out = ""; child.stdout.on("data", (c) => (out += c)); child.on("close", () => ok(out.trim())); });
const posted = (options) => new Promise((ok) => { const w = new Worker(reach, options); w.on("message", ok); w.on("error", (e) => ok(e.message)); });
app.get("/children", async (req, res) => res.json(200, {
  spawn: await said(cp.spawn(process.execPath, [reach], { env: { PATH } })),
  options: await said(cp.spawn(process.execPath, [reach], { env: { PATH, NODE_OPTIONS: "--no-warnings" } })),
  shell: await said(cp.exec('node "' + reach + '"', { env: { PATH } })),
  fork: await said(cp.fork(reach, [], { env: {}, execArgv: [], silent: true })),
  spawnSync: cp.spawnSync(process.execPath, [reach], { env: {} }).stdout.toString().trim(),
  execFileSync: cp.execFileSync(process.execPath, [reach], { env: {} }).toString().trim(),
  execSync: cp.execSync('node "' + reach + '"', { env: { PATH } }).toString().trim(),
  workerEnv: await posted({ env: {} }),
  workerArgs: await posted({ execArgv: [] }),
  workerBoth: await posted({ env: {}, execArgv: [] }),
  worker: await posted(),
}));`);
    await inCopy(
      main,
      async (copy) => {
        const got = (await get(copy, "/children")) as Record<string, string>;
        for (const [how, said] of Object.entries(got)) expect([how, said]).toEqual([how, '["EACCES","ECONNREFUSED"]']);
        expect(Object.keys(got)).toHaveLength(11);
        expect(copy.blocked()).toEqual([join(theirs, "data.json")]);
      },
      { "src/reach.cjs": REACH() },
    );
  }, 30_000);

  it("get it in a worker with options of its own, even when the app took it out of its settings", async () => {
    await inCopy(
      TASKS(`
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
const reach = fileURLToPath(new URL("./reach.cjs", import.meta.url));
delete process.env.NODE_OPTIONS;
const posted = (options) => new Promise((ok) => { const w = new Worker(reach, options); w.on("message", ok); w.on("error", (e) => ok(e.message)); });
app.get("/workers", async (req, res) => res.json(200, [await posted({ execArgv: [] }), await posted({ execArgv: ["--no-warnings"] }), await posted({ env: {}, execArgv: [] }), await posted()]));`),
      async (copy) => expect(await get(copy, "/workers")).toEqual(Array(4).fill('["EACCES","ECONNREFUSED"]')),
      { "src/reach.cjs": REACH() },
    );
  }, 30_000);

  it("can't be Bun or Deno, and one that isn't Node.js is named", async () => {
    await inCopy(
      TASKS(`
import cp from "node:child_process";
const code = (run) => { try { run(); return "ran"; } catch (e) { return e.message; } };
app.get("/others", (req, res) => res.json(200, [code(() => cp.spawn("bun", ["x.js"])), code(() => cp.execSync("deno run x.js")), code(() => cp.execSync("NODE_OPTIONS= node -v"))]));
app.get("/program", (req, res) => { cp.spawnSync("hostname"); res.json(200, 1); });`),
      async (copy) => {
        for (const said of (await get(copy, "/others")) as string[]) expect(said).toContain("Sentinly's copy of the app can't start");
        expect(copy.unwatched()).toEqual([]);
        await get(copy, "/program");
        expect(copy.unwatched()).toEqual(["hostname"]);
        expect(copyLimits({ unwatched: copy.unwatched() })[0]).toContain("hostname");
      },
    );
  }, 30_000);

  it("are stopped at once when they run without it", async () => {
    // Its report that the guard is loaded is taken away from outside the copy, which looks the same as never having made one.
    const files = makeCopy(smallApp(TASKS("", "")));
    const started = Date.now();
    writeFileSync(join(files.dir, "package.json"), JSON.stringify({ name: "small", type: "module", scripts: { dev: "node src/idle.js" } }));
    writeFileSync(join(files.dir, "src/idle.js"), `import { renameSync, writeFileSync } from "node:fs"; writeFileSync("pid.new", String(process.pid)); renameSync("pid.new", "pid"); setInterval(() => {}, 1000);`);
    const taking = setInterval(() => {
      if (existsSync(join(files.dir, "pid"))) rmSync(join(files.temp, "control", "guarded", readFileSync(join(files.dir, "pid"), "utf8")), { force: true });
    }, 5);
    const err = (await startCopy(files, START).catch((e: unknown) => e)) as Error;
    clearInterval(taking);
    files.remove();
    expect(err).toBeInstanceOf(UnguardedError);
    expect(err.message).toContain("without the protection");
    expect(Date.now() - started).toBeLessThan(45_000);
  }, 60_000);

  // Real processes, and a guard that does nothing but say it's there, or not even that.
  describe.skipIf(process.platform === "win32")("that take long to load it", () => {
    const watched = async (guard: string, env: (told: string) => Record<string, string>, forMs: number, loadingMs?: number) => {
      const temp = tempDir({ "guard.cjs": guard });
      const control = join(temp, "control");
      mkdirSync(join(control, "guarded"), { recursive: true });
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: { PATH: process.env.PATH, ...env(`--require ${JSON.stringify(join(temp, "guard.cjs"))}`) }, detached: true, stdio: "ignore" });
      const started = Date.now();
      let stop = () => {};
      const after = await new Promise<number | undefined>((ok) => {
        stop = watchFor(child.pid!, control, () => ok(Date.now() - started), loadingMs);
        setTimeout(() => ok(undefined), forMs);
      });
      stop();
      child.kill("SIGKILL");
      return { after, said: existsSync(join(control, "guarded", String(child.pid))) };
    };
    const SLOW = `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000);
require("fs").writeFileSync(require("path").join(__dirname, "control", "guarded", String(process.pid)), "");`;

    it("get the time for it", async () => {
      expect(await watched(SLOW, (told) => ({ NODE_OPTIONS: `--no-warnings ${told}`, LATER: "1" }), 12_000)).toEqual({ after: undefined, said: true });
    }, 30_000);

    it("but not when they were never told to, whatever npm's own settings say", async () => {
      for (const env of [() => ({}), (told: string) => ({ NODE_OPTIONS: "--no-warnings", npm_config_node_options: told, A_NODE_OPTIONS: told })]) {
        const { after } = await watched(SLOW, env, 12_000);
        expect(after).toBeGreaterThanOrEqual(1500);
        expect(after).toBeLessThan(12_000);
      }
    }, 40_000);

    it("and not for ever", async () => {
      const { after } = await watched("", (told) => ({ NODE_OPTIONS: told }), 20_000, 4000);
      expect(after).toBeGreaterThanOrEqual(4000);
    }, 40_000);
  });

  it("leaves alone what only restarts others", async () => {
    expect(["node --watch src/a.js", "/usr/bin/node --env-file .env --watch-path=src a.js", '"C:\\\\Program Files\\\\node.exe" --run dev'].map(onlyStartsOthers)).toEqual([true, true, true]);
    expect(["node src/a.js --watch", "node --enable-source-maps a.js", "node"].map(onlyStartsOthers)).toEqual([false, false, false]);
    const files = makeCopy(smallApp(TASKS(), { "package.json": JSON.stringify({ name: "small", type: "module", scripts: { dev: "node --watch src/main.js" } }) }));
    const copy = await startCopy(files, START);
    await new Promise((r) => setTimeout(r, 3000));
    expect(copy.problem()).toBeUndefined();
    expect(await get(copy, "/health")).toEqual({ ok: true });
    await copy.stop();
    files.remove();
  }, 30_000);
});

describe("scripts that would leave the guard out", () => {
  const project = (scripts: Record<string, string>, files: Record<string, string> = {}) => smallApp(TASKS(`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(theirs, "ran"))}, "");`), { "package.json": JSON.stringify({ name: "small", type: "module", scripts }), ...files });
  const refused = async (dir: string, says: RegExp) => {
    const err = (await runAuto({ cwd: dir, yes: true }).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(AutoError);
    expect(err.message).toMatch(says);
    expect(err.message).toContain("Nothing was started or changed");
    expect(err.message).toContain("sentinly init");
    expect(existsSync(join(theirs, "ran"))).toBe(false);
    expect(existsSync(join(dir, "sentinly.yml"))).toBe(false);
  };

  it("are refused before anything starts: NODE_OPTIONS", async () => {
    await refused(project({ dev: "NODE_OPTIONS=--max-old-space-size=2048 node src/main.js" }), /"dev" \(NODE_OPTIONS=.*sets Node's options itself/);
    await refused(project({ dev: "npm run real", real: "cross-env NODE_OPTIONS=--no-warnings node src/main.js" }), /"real".*sets Node's options/);
  });
  it("are refused before anything starts: Bun and Deno", async () => {
    await refused(project({ dev: "bun src/main.js" }, { "bun.lock": "" }), /runs Bun/);
    await refused(project({ dev: "deno run -A src/main.js" }), /runs Deno/);
  });
  it("are refused before anything starts: a prepare step", async () => {
    await refused(project({ dev: "node src/main.js", "db:migrate": "bun migrate.ts" }), /"db:migrate".*runs Bun/);
  });
  it("don't stop a start that is fine, even in a project that uses Bun to install", async () => {
    const dir = project({ dev: "node src/main.js", test: "bun test" }, { "bun.lock": "" });
    expect(cantGuard("npm run dev", ".", dir)).toBeUndefined();
    const files = makeCopy(dir);
    await expect(startCopy(files, { ...START, command: "bun run dev" })).rejects.toThrow(NotStartedError);
    files.remove();
  });
  it("tells safe scripts from ones it can't watch", () => {
    const why = (dev: string, more: Record<string, string> = {}) => cantGuard("npm run dev", ".", project({ dev, ...more }, { "node_modules/.bin/tool": "" }));
    for (const fine of ["node src/main.js", "tsx watch src/index.ts", "nodemon --exec 'tsx src/index.ts'", "cross-env PORT=3 node a.js", "tsc && node dist/a.js", "rm -rf dist && tool build && node dist/a.js", 'concurrently "npm:web" "node api.js"', "node --watch --env-file-if-exists=.env src/index.ts", "npm run bundle", "cd ../api && node a.js",
      // nodemon: the values of its options aren't programs, and what's left is a file for Node.js.
      'nodemon --watch src --ext js --exec "node src/main.js"', "nodemon --watch src --exec tsx src/main.js", "nodemon src/main", "tsc -w & nodemon dist", "nodemon -w src -w lib -e ts,json -i dist -d 1 --signal SIGTERM --config nodemon.json -x tsx src/main.ts", "nodemon --exec=tsx --inspect src/main.ts", "nodemon src/main.ts --exec tsx", "nodemon --ignore setup.sh src/main", "nodemon --exec npm run bundle", "nodemon", "cross-env PORT=3 nodemon --delay 500ms src/main", 'nodemon --exec "tsc && node dist/a.js"',
      "dotenv -e .env.local -- node a.js", "dotenv -e .env.local node a.js", "dotenvx run -f .env -- nodemon src/main", "wait-on tcp:3000 && node a.js",
    ]) expect([fine, why(fine, { web: "vite", bundle: "node b.js" })]).toEqual([fine, undefined]);
    for (const [bad, says] of [
      ["docker compose up -d && node a.js", "docker"],
      ["kill-port 3000 && node a.js", "kill-port"],
      ["./start.sh", "start.sh"],
      ["rm -rf ../data && node a.js", "rm"],
      ["npm install && node a.js", "installs packages"],
      ["env -i node a.js", "Node's options"],
      ["nodemon --watch src --exec python api.py", "runs python"],
      ['nodemon --watch src --exec "python api.py"', "runs python"],
      ['nodemon -e py -x "node a.js && ./start.sh"', "start.sh"],
      ["nodemon api.py", "api.py"],
      ["nodemon src/main.js --exec python", "runs python"],
      ["nodemon --exec npm install", "installs packages"],
      ["nodemon --exec bun src/main.ts", "runs Bun"],
      ["dotenv -e .env -- python api.py", "runs python"],
      ['concurrently "npm:web" "python api.py"', "python"],
      ["run-p dev:*", "runs Bun"],
      ["cd /srv/app && node a.js", "outside the copy"],
      ["cd ../.. && rm -rf data && node a.js", "rm"],
    ] as const) expect([bad, why(bad, { web: "vite", "dev:api": "bun api.ts" })?.includes(says)]).toEqual([bad, true]);
  });
});

describe("the network", () => {
  it("only gets the copy on this machine's own address, whatever the app asks for", async () => {
    await inCopy(
      TASKS(
        `import { createServer } from "node:http";
const more = [];
app.get("/at", (req, res) => res.json(200, [server, ...more].map((s) => s.address().address)));`,
        'server.listen({ port: 3000, host: "0.0.0.0" }, () => { for (const host of [["0.0.0.0"], ["::"], []]) more.push(createServer().listen(0, ...host)); })',
      ),
      async (copy) => expect(await get(copy, "/at")).toEqual(Array(4).fill("127.0.0.1")),
    );
  }, 30_000);

  it("gets no UDP messages, even to this machine", async () => {
    const theirsToo = createSocket("udp4");
    let got = 0;
    theirsToo.on("message", () => got++);
    await new Promise<void>((ok) => theirsToo.bind(0, "127.0.0.1", ok));
    const at = theirsToo.address().port;
    await inCopy(
      TASKS(`
import dgram, { createSocket } from "node:dgram";
app.get("/udp", async (req, res) => {
  await new Promise((ok) => createSocket("udp4").send("x", ${at}, "127.0.0.1", ok));
  const s = dgram.createSocket("udp4");
  await new Promise((ok) => s.connect(${at}, "127.0.0.1", ok));
  await new Promise((ok) => s.send("x", ok));
  res.json(200, "sent");
});`),
      async (copy) => {
        expect(await get(copy, "/udp")).toBe("sent");
        await new Promise((r) => setTimeout(r, 200));
        expect(copy.refused()).toEqual(["a UDP message"]);
      },
    );
    theirsToo.close();
    expect(got).toBe(0);
  }, 30_000);
});

describe("database packages in native code that can't be checked", () => {
  it("aren't loaded, and one that isn't known is named", async () => {
    await inCopy(
      TASKS(`
const load = (file) => { try { process.dlopen({ exports: {} }, file); return "loaded"; } catch (e) { return e.message; } };
app.get("/load", (req, res) => res.json(200, ["duckdb/lib/binding/duckdb.node", "@duckdb/node-bindings-linux-x64/duckdb.node", "lmdb/build/Release/lmdb.node", "pg-native/build/Release/addon.node", "left-pad/build/pad.node"].map((f) => load("/nowhere/node_modules/" + f))));`),
      async (copy) => {
        const said = (await get(copy, "/load")) as string[];
        for (const s of said.slice(0, 4)) expect(s).toMatch(/^Sentinly's copy of the app can't load (duckdb|@duckdb\/node-bindings-linux-x64|lmdb|pg-native): /);
        // Node.js's own words: there's no such file.
        expect(said[4]).not.toContain("Sentinly");
        expect(copy.blocked()).toHaveLength(4);
      },
    );
  }, 30_000);
});

describe("the developer's own files", () => {
  it("can't be changed by any of Node's ways to write, and the temp folder still works", async () => {
    await inCopy(
      TASKS(`
import fs, { writeFileSync } from "node:fs";
import fsp, { appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
const J = ${JSON.stringify(join(theirs, "data.json"))}, D = ${JSON.stringify(theirs)};
const code = async (run) => { try { await run(); return "changed"; } catch (e) { return e.code; } };
app.get("/files", async (req, res) => {
  fs.writeFileSync("own.txt", "no");
  fs.symlinkSync(J, "link.json");
  res.json(200, {
    refused: [
      await code(() => fs.writeFileSync(J, "no")), await code(() => writeFileSync(J, "no")), await code(() => appendFile(J, "no")),
      await code(() => fsp.open(J, "r+")), await code(() => fs.openSync(J, "a")), await code(() => new Promise((ok, no) => fs.writeFile(J, "no", (e) => (e ? no(e) : ok())))),
      await code(() => new Promise((ok, no) => fs.createWriteStream(J).on("error", no).on("open", ok))),
      await code(() => fs.renameSync("own.txt", J)), await code(() => fs.unlinkSync(J)), await code(() => fs.rmSync(D, { recursive: true })), await code(() => fs.truncateSync(J)),
      await code(() => fs.copyFileSync("own.txt", J)), await code(() => fs.linkSync(J, "hard.json")), await code(() => fs.writeFileSync("link.json", "no")), await code(() => fs.writeFileSync(D + "/new.txt", "no")),
      await code(() => fs.writeFileSync("node_modules/left-pad/index.js", "no")),
    ],
    fine: [await code(() => { fs.mkdirSync("a/b", { recursive: true }); fs.writeFileSync("a/b/c", "x"); }), await code(() => { const d = fs.mkdtempSync(tmpdir() + "/sentinly-test-"); fs.writeFileSync(d + "/x", "x"); fs.rmSync(d, { recursive: true }); })],
  });
});`),
      async (copy) => {
        const got = (await get(copy, "/files")) as { refused: string[]; fine: string[] };
        expect(got.refused).toEqual(Array(16).fill("EACCES"));
        expect(got.fine).toEqual(["changed", "changed"]);
        expect(copy.blocked()).toContain(join(theirs, "data.json"));
        expect(copyLimits({ blocked: copy.blocked() })[0]).toContain("data.json");
      },
    );
  }, 30_000);

  it("aren't where the app keeps its settings and caches: those folders are empty ones too", async () => {
    const names = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"];
    const home = tempDir();
    const files = makeCopy(smallApp(TASKS(`app.get("/env", (req, res) => res.json(200, Object.fromEntries(${JSON.stringify(names)}.map((n) => [n, process.env[n]]))));`)));
    const copy = await startCopy(files, { ...START, env: Object.fromEntries(names.map((n) => [n, home])) });
    try {
      for (const [name, value] of Object.entries((await get(copy, "/env")) as Record<string, string>)) {
        if (process.platform === "win32" || !/USERPROFILE|APPDATA/.test(name)) expect([name, value]).toEqual([name, expect.stringContaining(".sentinly-home")]);
      }
    } finally {
      await copy.stop();
      files.remove();
    }
  }, 30_000);

  it("can't be changed in the project either, when the project itself is in the temp folder", async () => {
    const dir = smallApp("");
    const main = TASKS(`import { writeFileSync } from "node:fs"; app.get("/w", (req, res) => { try { writeFileSync(${JSON.stringify(join(dir, "src/router.js"))}, ""); res.json(200, "changed"); } catch (e) { res.json(200, e.code); } });`);
    writeFileSync(join(dir, "src/main.js"), main);
    const files = makeCopy(dir);
    const copy = await startCopy(files, START);
    expect(await get(copy, "/w")).toBe("EACCES");
    await copy.stop();
    files.remove();
  }, 30_000);
});

describe("SQL that opens another database", () => {
  it.skipIf(!sqlite)("is refused outside the copy, and works inside it", async () => {
    await inCopy(
      TASKS(`
import { DatabaseSync } from "node:sqlite";
const R = ${JSON.stringify("REAL")};
app.get("/attach", (req, res) => {
  const real = ${JSON.stringify("")} || R;
  const run = (sql, how = "exec") => { const db = new DatabaseSync("own.db"); try { how === "exec" ? db.exec(sql) : db.prepare(sql); return "ok"; } catch (e) { return e.code; } finally { db.close(); } };
  res.json(200, {
    refused: [run("ATTACH DATABASE '" + real + "' AS r; DELETE FROM r.t"), run("SELECT 1; -- x\\n /* y */ attach'" + real + "'as r"), run('attach "file:' + real + '?mode=rw" as r', "prepare"), run("ATTACH ? AS r", "prepare"), run("VACUUM INTO '" + real + ".copy'")],
    fine: [run("ATTACH 'other.db' AS o; CREATE TABLE IF NOT EXISTS o.t (x)"), run("ATTACH ':memory:' AS m"), run("CREATE TABLE IF NOT EXISTS s (attach); INSERT INTO s VALUES ('a; attach b')"), run("VACUUM")],
  });
});`).replace('"REAL"', JSON.stringify(join(theirs, "real.db"))),
      async (copy) => {
        expect(await get(copy, "/attach")).toEqual({ refused: Array(5).fill("EACCES"), fine: Array(4).fill("ok") });
      },
    );
  }, 30_000);
});

describe("Prisma that Sentinly can't be sure of", () => {
  const schema = (datasource: string, generator = "") => `generator client {\n  provider = "prisma-client-js"\n${generator}}\n\ndatasource db {\n${datasource}\n}\n`;
  const app = (files: Record<string, string>) => smallApp(TASKS(`import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(join(theirs, "ran"))}, "");`), { "package.json": JSON.stringify({ name: "small", type: "module", scripts: { dev: "node src/main.js" }, dependencies: { "@prisma/client": "6" } }), ...files });
  it.each([
    ["no schema", {}, /no schema\.prisma/],
    ["a fixed place", { "prisma/schema.prisma": schema('  provider = "sqlite"\n  url = "file:/data/real.db"') }, /at a fixed place/],
    ["a place outside the project", { "prisma/schema.prisma": schema('  provider = "sqlite"\n  url = "file:../../../../real.db"') }, /at a fixed place/],
    ["two schemas", { "prisma/a.prisma": schema('  provider = "sqlite"\n  url = "file:./a.db"'), "db/b.prisma": schema('  provider = "sqlite"\n  url = "file:./b.db"') }, /2 schemas/],
    ["a client made elsewhere", { "prisma/schema.prisma": schema('  provider = "sqlite"\n  url = "file:./a.db"', '  output = "/opt/client"\n') }, /outside the project/],
    ["no prisma package", { "prisma/schema.prisma": schema('  provider = "sqlite"\n  url = env("DATABASE_URL")') }, /isn't installed/],
  ])("stops before starting anything: %s", async (_name, files, says) => {
    const err = (await runAuto({ cwd: app(files), yes: true }).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(AutoError);
    expect(err.message).toMatch(says);
    expect(err.message).toContain("Nothing was started or changed");
    expect(err.message).toContain("sentinly init");
    expect(existsSync(join(theirs, "ran"))).toBe(false);
  });
  // An earlier look at the project catches the usual case. This is the last one before anything starts.
  it("refuses a server's database by itself too", () => {
    const refused = (provider: string) => {
      const dir = app({ "prisma/schema.prisma": schema(`  provider = "${provider}"\n  url = env("DATABASE_URL")`) });
      return () => readyPrisma({ temp: dir, root: dir, api: dir }, {}, () => ({}));
    };
    expect(refused("postgresql")).toThrow(/keeps its data in Postgres, not in a file/);
    expect(refused("mysql")).toThrow(/keeps its data in MySQL, not in a file/);
    expect(refused("sqlite")).toThrow(/prisma package isn't installed/);
  });
  it("finds a server's database in a schema kept anywhere", async () => {
    await expect(runAuto({ cwd: app({ "db/main.prisma": schema('  provider = "postgresql"\n  url = env("DATABASE_URL")') }), yes: true })).rejects.toThrow(/keeps its data in Postgres/);
  });
});

