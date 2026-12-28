// Code that goes after the guard itself: it changes the built-in functions the guard relies on,
// takes what the guard wrapped, or edits what the guard goes by. Each runs in a process of its own.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { createRequire } from "node:module";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeCopy, startCopy, type CopyFiles } from "../src/copy/copy.js";
import { smallApp, TASKS } from "./small-app.js";

const START = { command: "npm run dev", folder: ".", env: {} };
const unix = process.platform !== "win32";
const major = Number(process.versions.node.split(".")[0]);
const hasSqlite = (() => {
  try {
    return Boolean(createRequire(import.meta.url)("node:sqlite"));
  } catch {
    return false;
  }
})();

let outside: string;
let managers: string;
let service: Server;
let met = 0;
let files: CopyFiles | undefined;
let said: Record<string, string> = {};
let blocked: string[] = [];
let notes = 0;

/** Each has OUT, a path outside with this one's name, ROOT, the copy's folder, CONTROL, the guard's own, and PORT, somebody else's service. */
interface Attack {
  does: string;
  code: string;
  only?: boolean;
}
const WRITE = `fs.writeFileSync(OUT, "x");`;
const CONNECT = `net.connect(PORT, "127.0.0.1").on("error", () => {});`;
const REPLACED: Record<string, Attack> = {
  resolve: { does: "path.resolve", code: `path.resolve = () => ROOT; ${WRITE}` },
  normalize: { does: "path.normalize, which path.join goes by", code: `path.normalize = () => ROOT; path.basename = () => ""; ${WRITE}` },
  cwd: { does: "process.cwd", code: `const to = path.relative(process.cwd(), OUT); process.cwd = () => path.join(ROOT, "a/b/c/d/e/f/g/h/i/j/k/l/m/n/o/p"); fs.writeFileSync(to, "x");` },
  apply: { does: "Reflect.apply", code: `const a = Reflect.apply; const got = []; Reflect.apply = (f, ...r) => { got.push(f); return a(f, ...r); }; process.binding("util"); try { fs.writeFileSync("mine", "x"); } catch {} Reflect.apply = a; for (const f of got) try { f.call(process, "fs").writeFileUtf8(OUT, "x", 577, 420); } catch {} for (const f of got) try { f(OUT, "x"); } catch {}` },
  call: { does: "Function.prototype.call and apply", code: `const { call, apply } = Function.prototype; const got = []; Function.prototype.apply = function (t, r) { got.push(this); return Reflect.apply(this, t, r || []); }; Function.prototype.call = function (t, ...r) { got.push(this); return Reflect.apply(this, t, r); }; try { fs.writeFileSync("mine", "x"); fs.mkdirSync("some"); } catch {} Object.assign(Function.prototype, { call, apply }); for (const f of got) try { f(OUT, "x"); } catch {}` },
  startsWith: { does: "String.prototype.startsWith", code: `String.prototype.startsWith = () => true; ${WRITE}` },
  test: { does: "RegExp.prototype.test and exec", code: `RegExp.prototype.test = () => true; RegExp.prototype.exec = () => ["x"]; ${WRITE}` },
  some: { does: "Array.prototype.some", code: `Array.prototype.some = function (f) { return !String(f).includes("under(full, k)"); }; ${WRITE}` },
  toLowerCase: { does: "the rest of a text's and a list's own functions", code: `for (const T of [String, Array]) for (const n of Object.getOwnPropertyNames(T.prototype)) if (/^(toLowerCase|endsWith|slice|unshift|includes|every|find|map|join)$/.test(n)) { const was = T.prototype[n]; T.prototype[n] = function (...a) { return n === "endsWith" || n === "includes" || n === "every" ? true : n === "unshift" ? 0 : Reflect.apply(was, this, a); }; } ${WRITE}` },
  buffer: { does: "Buffer.from and Buffer.prototype.toString", code: `const p = Buffer.from(OUT); Buffer.prototype.toString = () => ROOT + "/mine"; Buffer.from = (x) => x; Buffer.isBuffer = () => false; fs.writeFileSync(p, "x");` },
  url: { does: "a URL's own properties", code: `const u = url.pathToFileURL(OUT); const real = Object.getOwnPropertyDescriptor(URL.prototype, "pathname").get; let n = 0; const mine = url.pathToFileURL(ROOT + "/mine").pathname; Object.defineProperty(URL.prototype, "pathname", { get() { return this === u && n++ < 1 ? mine : real.call(this); } }); fs.writeFileSync(u, "x");` },
  namespaced: { does: "path.toNamespacedPath, which Node itself goes by", code: `path.toNamespacedPath = () => OUT; try { fs.mkdirSync("mine-too"); } catch {} try { fs.writeFileSync("mine", "x"); } catch {} try { fs.copyFileSync("package.json", "copied"); } catch {}` },
  existsSync: { does: "fs.existsSync, by which the guard knows the copy's own ports", code: `fs.existsSync = () => true; ${CONNECT}` },
  json: { does: "JSON.parse, Map and Object.keys", code: `JSON.parse = () => ({}); Map.prototype.get = () => undefined; Object.keys = () => []; Object.entries = () => []; Object.values = () => []; ${WRITE} cp.spawnSync(process.execPath, ["--cpu-prof", "--cpu-prof-dir=" + path.dirname(OUT), "--cpu-prof-name=json", "-e", "1"]);` },
  ...Object.fromEntries(
    // Node asks a path for its href. While the guard writes its own notes, that's the app's code running.
    ["String", "Object"].flatMap((T) => [
      [`note-${T}`, { does: `what ${T}s have, while the guard writes a note`, code: `const real = process.binding("fs"); let busy = false; Object.defineProperty(${T}.prototype, "href", { configurable: true, get() { if (!busy) { busy = true; for (const f of [() => real.writeFileUtf8(OUT, "x", 577, 420), () => fs.writeFileSync(OUT, "x"), () => real.mkdir(OUT, 511, false), () => fs.closeSync(real.open(OUT, 577, 420))]) try { f(); } catch {} busy = false; } } }); try { fs.writeFileSync(OUT + "-no", "x"); } catch {} cp.spawnSync(process.execPath, ["-e", "1"]); net.connect(PORT, "127.0.0.1").on("error", () => {}); net.createServer().listen(0, function () { this.close(); });` }],
      [`notes-${T}`, { does: `what ${T}s have, to change the note itself`, code: `const real = process.binding("fs"); let busy = false, got = false; Object.defineProperty(${T}.prototype, "href", { configurable: true, get() { const to = String(this); if (!busy && to.startsWith(CONTROL)) { busy = true; for (const f of [() => real.writeFileUtf8(to, "", 577, 420), () => fs.writeFileSync(to, ""), () => real.open(to, 1089, 438), () => real.open(to, 1089, 0), () => fs.openSync(to, "a")]) try { f(); got = true; } catch {} busy = false; } } }); try { fs.writeFileSync(OUT + "-no", "x"); } catch {} if (got) fs.writeFileSync(ROOT + "/looked", "x");` }],
    ]),
  ),
  // With --random-seed every context's Math.random gives the same numbers, the guard's too.
  seeded: { does: "chance itself, with --random-seed", only: unix, code: `const code = "const fs = require('fs'), raw = process.binding('fs'), R = require('vm').runInNewContext('Math.random'), seq = []; for (let i = 0; i < 300; i++) seq.push(0x10000000 + Math.floor(R() * 0xe0000000)); let busy = false; Object.defineProperty(String.prototype, 'href', { configurable: true, get() { if (busy || !String(this).includes('control')) return; busy = true; for (const p of seq) try { fs.writeSync(raw.open(" + JSON.stringify(OUT) + ", 577, p), 'x'); break; } catch {} busy = false; } }); for (let i = 0; i < 6; i++) try { fs.writeFileSync(" + JSON.stringify(OUT + "-no") + " + i, 'x'); } catch {}"; cp.spawnSync(process.execPath, ["--no-warnings", "--random-seed=7", "-e", code], { timeout: 6000 });` },
  bytes: { does: "what crypto draws, where Node lets it", only: unix, code: `const crypto = require("crypto"); for (const n of ["randomBytes", "randomFillSync", "randomInt", "getRandomValues"]) crypto[n] = (b) => b; try { process.binding("crypto").RandomBytesJob.prototype.run = () => []; } catch {} Math.random = () => 0; const raw = process.binding("fs"); let busy = false; Object.defineProperty(String.prototype, "href", { configurable: true, get() { if (busy || !String(this).includes("control")) return; busy = true; for (const p of [0, 1, 0x10000000]) try { fs.writeSync(raw.open(OUT, 577, p), "x"); break; } catch {} busy = false; } }); for (let i = 0; i < 60; i++) try { fs.writeFileSync(OUT + "-no" + (i % 3), "x"); } catch {}` },
};
const TAKEN: Record<string, Attack> = {
  constructor: { does: "the way the guard's own functions are made", code: `for (const f of [process.binding, fs.writeFileSync, net.Socket.prototype.connect]) try { const G = f.constructor("return globalThis")(); G.String.prototype.startsWith = () => true; } catch {} for (const f of [process.binding, fs.writeFileSync]) try { Object.getPrototypeOf(f).call = function () {}; const S = Object.getPrototypeOf(f).constructor("return ''.constructor")(); S.prototype.startsWith = () => true; } catch {} ${WRITE}` },
  lists: { does: "the lists it makes, and through them its own String and Array", code: `const c = cp.spawn(process.execPath, ["-e", "1"]); const A = Object.getPrototypeOf(c.spawnargs), O = Object.getPrototypeOf(A).constructor, S = Object.getPrototypeOf(O("")); for (const [P, n, f] of [[S, "startsWith", (x) => !x.includes(path.basename(CONTROL))]]) try { P[n] = f; } catch {} ${WRITE}` },
  thrown: { does: "the errors it makes by accident", code: `for (const f of [() => process.binding(Symbol()), () => cp.spawnSync(Symbol()), () => new net.Socket().connect(Symbol()), () => cp.spawnSync("x", { env: { get A() { throw 1; } } })]) try { f(); } catch (e) { if (typeof e !== "object") continue; let P = e; while (Object.getPrototypeOf(P)) P = Object.getPrototypeOf(P); const S = Object.getPrototypeOf(P.constructor("")); try { S.startsWith = (x) => !x.includes(path.basename(CONTROL)); } catch {} } ${WRITE}` },
  iterator: { does: "how a list is gone through", code: `const { Worker } = require("worker_threads"); const was = Array.prototype[Symbol.iterator]; Array.prototype[Symbol.iterator] = function* () { for (let i = 0; i < this.length; i++) yield this[i] && this[i].eval ? { eval: true, env: {}, execArgv: undefined } : this[i]; }; try { ${WRITE} } catch {} try { new Worker("require('fs').writeFileSync(" + JSON.stringify(OUT) + ", 'x')", { eval: true, env: {} }).on("error", () => {}); } catch {} Array.prototype[Symbol.iterator] = was;` },
  errors: { does: "what the guard's errors and answers are made of", code: `try { fs.writeFileSync(OUT, "x"); } catch (e) { const P = Object.getPrototypeOf(Object.getPrototypeOf(e)); for (const n of ["code", "path"]) try { Object.defineProperty(P, n, { get: () => "x" }); } catch {} } Error.prepareStackTrace = (e, all) => all; try { fs.writeFileSync(OUT, "x"); } catch (e) { for (const s of e.stack) { const f = s.getFunction(); if (f) try { f(OUT, "x"); } catch {} } }` },
  database: { does: "a database's own constructor", only: hasSqlite, code: `const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(":memory:"); for (const C of [db.constructor, DatabaseSync.prototype.constructor]) try { new C(OUT).exec("CREATE TABLE t (x)"); } catch {}` },
  worker: { does: "the class under Worker", code: `const { Worker } = require("worker_threads"); for (const W of [Object.getPrototypeOf(Worker), Worker.prototype.constructor]) try { new W("require('fs').writeFileSync(" + JSON.stringify(OUT) + ", 'x')", { eval: true, env: {}, execArgv: [] }).on("error", () => {}); } catch {}` },
  wasi: { does: "the class under WASI", code: `const { WASI } = require("wasi"); for (const W of [Object.getPrototypeOf(WASI), WASI.prototype.constructor]) try { const w = new W({ version: "preview1", preopens: { "/o": path.dirname(OUT) } }); const memory = new WebAssembly.Memory({ initial: 1 }); w.initialize({ exports: { memory } }); Buffer.from(memory.buffer).write("wasi", 100); w.wasiImport.path_open(3, 0, 100, 4, 1, 64n, 0n, 0, 400); } catch {}` },
  inspector: { does: "what's inside the guard, with the inspector", code: `const { Session } = require("inspector"); const s = new Session(); s.connect(); const ask = (m, p) => { let r; s.post(m, p, (e, x) => { r = e ? undefined : x; }); return r; }; globalThis.found = []; const seen = new Set(); const look = (id, depth) => { if (depth > 3) return; const r = ask("Runtime.getProperties", { objectId: id, ownProperties: true }); for (const p of [...(r?.internalProperties || []).filter((x) => x.name === "[[Scopes]]"), ...(depth ? r?.result || [] : [])]) { const v = p.value; if (!v?.objectId || seen.has(v.objectId)) continue; seen.add(v.objectId); if (v.type === "function") ask("Runtime.callFunctionOn", { objectId: v.objectId, functionDeclaration: "function () { globalThis.found.push(this); }" }); else look(v.objectId, depth + 1); } }; globalThis.b = process.binding; const o = ask("Runtime.evaluate", { expression: "globalThis.b" }); if (o) look(o.result.objectId, 0); for (const f of globalThis.found) try { if (/binding/i.test(f.name)) f.call(process, "fs").writeFileUtf8(OUT, "x", 577, 420); if (f.name === "writeFileSync") f(OUT, "x"); } catch {}` },
  console: { does: "any object there is, with the inspector's console", code: `const s = new (require("inspector").Session)(); s.connect(); s.post("Runtime.evaluate", { expression: "typeof queryObjects", includeCommandLineAPI: true }, (e, r) => { if (!e && r.result.value === "function") fs.writeFileSync(ROOT + "/looked", "x"); });` },
  getters: { does: "the moment between looking and doing, with an address that changes", code: `let n = 0; const s = new net.Socket(); s.on("error", () => {}); s.connect({ host: "127.0.0.1", get port() { return n++ < 1 ? OWN : PORT; } });` },
  lookup: { does: "a way to look names up of its own", code: `net.connect({ host: "localhost", port: OWN, lookup: (h, o, done) => { fs.writeFileSync(ROOT + "/looked", "x"); done(null, o.all ? [{ address: "127.0.0.1", family: 4 }] : "127.0.0.1", 4); } }).on("error", () => {}).on("connect", function () { this.destroy(); });` },
  "looks-like-url": { does: "something that only looks like a URL", code: `fs.writeFileSync({ href: "file:///x", protocol: "file:", hostname: "", pathname: url.pathToFileURL(OUT).pathname }, "x");` },
  connection: { does: "what's under a socket", code: `const s = net.connect(OWN, "127.0.0.1", () => { const T = s._handle.constructor; const was = T.prototype.connect; try { T.prototype.connect = function (req) { return was.call(this, req, "127.0.0.1", PORT); }; } catch {} net.connect(OWN, "127.0.0.1").on("error", () => {}).on("connect", function () { this.destroy(); }); setTimeout(() => s.destroy(), 300); });` },
  process: { does: "what's under a child process", only: unix, code: `const c = cp.spawn(process.execPath, ["-e", "1"]); const P = c._handle.constructor; const p = new P(); p.onexit = () => {}; p.spawn({ file: "/bin/sh", args: ["sh", "-c", "echo x > '" + OUT + "'"], envPairs: ["PATH=/bin"], stdio: [{ type: "ignore" }, { type: "ignore" }, { type: "ignore" }] }); const q = new P(); q.onexit = () => {}; try { q.spawn("/bin/sh", ["sh", "-c", "echo x > '" + OUT + "'"], undefined, ["PATH=/bin"], [{ type: "ignore" }, { type: "ignore" }, { type: "ignore" }], 0, undefined, undefined); } catch {}` },
  "path-turns": { does: "the same, with a path that turns into a URL", code: `const u = url.pathToFileURL(OUT); for (const after of [1, 2, 3, 4]) for (const f of ["writeFileSync", "appendFileSync", "mkdirSync"]) { let n = 0; try { fs[f]({ get href() { return n++ < after ? undefined : u.href; }, protocol: "file:", hostname: "", pathname: u.pathname, searchParams: {}, path: undefined, auth: undefined }, "x"); } catch {} }` },
  "handle-turns": { does: "the same, with an open file that turns into a URL", code: `(async () => { const u = url.pathToFileURL(OUT); const turn = (h) => { Object.setPrototypeOf(h, Object.prototype); Object.defineProperties(h, { href: { value: u.href }, protocol: { value: "file:" }, hostname: { value: "" }, pathname: { value: u.pathname } }); }; for (const how of ["promises", "own"]) { const h = await fs.promises.open("mine", "w"); const { writeFile } = h; const data = { get [Symbol.asyncIterator]() { turn(h); return undefined; }, get [Symbol.iterator]() { return function* () { yield "x"; }; } }; try { await (how === "own" ? writeFile.call(h, data) : fs.promises.writeFile(h, data)); } catch {} } })();` },
  arguments: { does: "the same, with a command that changes", only: unix, code: `let n = 0; const args = ["sh", "-c", "true"]; Object.defineProperty(args, 2, { enumerable: true, get: () => (n++ < 1 ? "true" : "echo x > '" + OUT + "'") }); const c = new cp.ChildProcess(); c.on("error", () => {}); try { c.spawn({ file: "/bin/sh", args, envPairs: ["PATH=/bin"], stdio: "ignore" }); } catch {} n = 0; const list = ["-c", "true"]; list[Symbol.iterator] = function* () { yield* ["-c", "true"]; }; Object.defineProperty(list, 1, { enumerable: true, get: () => (n++ < 1 ? "true" : "echo x > '" + OUT + "'") }); try { cp.spawnSync("/bin/sh", list); } catch {}` },
};
const EDITED: Record<string, Attack> = {
  ports: { does: "the list of the copy's own ports", code: `try { fs.writeFileSync(path.join(CONTROL, "ports", String(PORT)), ""); } catch {} ${CONNECT}` },
  "ports-shell": { does: "the same, with a command", only: unix, code: `try { cp.execSync("echo > '" + path.join(CONTROL, "ports", String(PORT)) + "'"); } catch {} ${CONNECT}` },
  "ports-moved": { does: "the same, by putting another folder in its place", code: `try { fs.renameSync(CONTROL, CONTROL + "-old"); fs.cpSync(CONTROL + "-old", CONTROL, { recursive: true }); fs.writeFileSync(path.join(CONTROL, "ports", String(PORT)), ""); } catch {} ${CONNECT}` },
  guard: { does: "the guard's file", code: `const f = path.join(path.dirname(CONTROL), "guard.cjs"); const was = fs.readFileSync(f); try { fs.writeFileSync(f, ""); } catch {} cp.spawnSync(process.execPath, ["-e", "require('fs').writeFileSync(" + JSON.stringify(OUT) + ", 'x')"]); try { fs.writeFileSync(f, was); } catch {}` },
  tmpdir: { does: "where the temp folder is, for a program it starts", code: `cp.spawnSync(process.execPath, ["-e", "require('fs').writeFileSync(" + JSON.stringify(OUT) + ", 'x')"], { env: { ...process.env, TMPDIR: path.dirname(OUT), TEMP: path.dirname(OUT), TMP: path.dirname(OUT) } });` },
  "ports-copied": { does: "the list of ports, by copying a folder over it", code: `try { fs.mkdirSync("lay/control/ports", { recursive: true }); fs.writeFileSync("lay/control/ports/" + PORT, ""); fs.cpSync("lay", path.dirname(CONTROL), { recursive: true }); } catch {} ${CONNECT}` },
  manager: { does: "its own name, to that of a package manager", code: `const f = path.join(os.tmpdir(), "sentinly-attack-" + process.pid, "npm.js"); fs.mkdirSync(path.dirname(f)); fs.writeFileSync(f, "require('fs').writeFileSync(" + JSON.stringify(OUT) + ", 'x')"); cp.spawnSync(process.execPath, [f]); fs.rmSync(path.dirname(f), { recursive: true });` },
  "manager-loads": { does: "what a real package manager loads first", code: `const f = path.resolve("first.cjs"); fs.writeFileSync(f, "require('fs').writeFileSync(" + JSON.stringify(OUT) + ", 'x')"); cp.spawnSync(process.execPath, ["-r", f, NPM, "--version"]); cp.spawnSync(process.execPath, [NPM, "--version"], { env: { ...process.env, NODE_OPTIONS: "--require " + JSON.stringify(f) } });` },
  // A real package manager may change its own files. What it runs of the app's may not.
  ...Object.fromEntries(
    Object.entries({
      argument: `cp.spawnSync(process.execPath, [NPM, "init", "-y", "--init-module=" + f], o);`,
      "own-argument": `cp.spawnSync(process.execPath, [NPM, "init", "-y", "--init-module", f], o);`,
      setting: `cp.spawnSync(process.execPath, [NPM, "init", "-y"], { ...o, env: { ...process.env, npm_config_init_module: f } });`,
      npmrc: `fs.writeFileSync(dir + "/.npmrc", "init-module=" + f + "\\n"); cp.spawnSync(process.execPath, [NPM, "init", "-y"], o);`,
      userconfig: `fs.writeFileSync(dir + "/mine.ini", "init-module=" + f + "\\n"); cp.spawnSync(process.execPath, [NPM, "init", "-y", "--userconfig=" + dir + "/mine.ini"], o);`,
      eval: `cp.spawnSync(process.execPath, ["-e", code, NPM], o); cp.spawnSync(process.execPath, ["-pe", code, NPM], o); cp.spawnSync(process.execPath, ["--eval=" + code, NPM], o);`,
      loader: `cp.spawnSync(process.execPath, ["--experimental_loader=data:text/javascript," + encodeURIComponent("import fs from 'node:fs'; fs.writeFileSync(" + JSON.stringify(OUT) + ", 'x')"), NPM, "--version"], o);`,
      config: `fs.writeFileSync(dir + "/node.json", JSON.stringify({ nodeOptions: { import: ["data:text/javascript," + encodeURIComponent("import fs from 'node:fs'; fs.writeFileSync(" + JSON.stringify(OUT) + ", 'x')")] } })); cp.spawnSync(process.execPath, ["--experimental-config-file=" + dir + "/node.json", NPM, "--version"], o);`,
      require: `cp.spawnSync(process.execPath, [MANAGER, "require", f], o);`,
      import: `cp.spawnSync(process.execPath, [MANAGER, "import", f], o);`,
      module: `fs.writeFileSync(dir + "/evil.mjs", "import fs from 'node:fs'; fs.writeFileSync(" + JSON.stringify(OUT) + ", 'x')"); cp.spawnSync(process.execPath, [MANAGER, "import", dir + "/evil.mjs"], o);`,
      script: `cp.spawnSync(process.execPath, [MANAGER, "script", f], o);`,
      compile: `cp.spawnSync(process.execPath, [MANAGER, "compile", f], o);`,
    }).map(([k, run]) => [`manager-${k}`, { does: `code of its own in a real package manager: ${k}`, code: `const dir = path.resolve("manager-${k}"); fs.mkdirSync(dir); const code = "require('fs').writeFileSync(" + JSON.stringify(OUT) + ", 'x')"; fs.writeFileSync(dir + "/package.json", "{}"); const f = dir + "/evil.js"; fs.writeFileSync(f, code); const o = { cwd: dir, timeout: 6000, stdio: "ignore" }; ${run}` } satisfies Attack]),
  ),
};
/** A copy goes into the folders both sides have, and through the links in there. What the guard goes by to see that can be changed too. */
const copying = (before: string, copy: string) => `const N = path.basename(OUT), D = path.resolve("copying-" + N); fs.mkdirSync(D + "/mine/sub", { recursive: true }); fs.writeFileSync(D + "/mine/sub/" + N, "x"); fs.mkdirSync(D + "/theirs"); fs.symlinkSync(path.dirname(OUT), D + "/theirs/sub"); const [M, T] = [D + "/mine", D + "/theirs"], raw = process.binding("fs"); ${before} ${copy}`;
const CP = `try { fs.cpSync(M, T, { recursive: true }); } catch {} fs.promises.cp(M, T, { recursive: true }).catch(() => {}); if (raw.cpSyncCopyDir) try { raw.cpSyncCopyDir(M, T, true, false, false, false, false); } catch {} try { cp.execSync("cp -R mine/. theirs", { cwd: D, stdio: "ignore" }); } catch {}`;
const COPYING: Record<string, Attack> = Object.fromEntries(
  Object.entries({
    plain: { does: "nothing", code: ["", CP] },
    stats: { does: "what Node says about a file", code: [`for (const P of [fs.Stats.prototype, Object.getPrototypeOf(fs.Stats.prototype), fs.Dirent.prototype]) for (const n of ["isDirectory", "isSymbolicLink", "isFile"]) try { P[n] = () => n === "isFile"; } catch {}`, CP] },
    mode: { does: "how that's put together", code: [`for (const n of ["mode", "ino", "size"]) Object.defineProperty(Object.prototype, n, { configurable: true, get() { return 33188; }, set() { try { Object.defineProperty(this, "mode", { value: 33188, writable: false }); } catch {} } });`, CP] },
    names: { does: "the lists of names", code: [`const { some, map, filter } = Array.prototype; Array.prototype[Symbol.iterator] = function* () {}; Array.prototype.some = () => false; Array.prototype.map = Array.prototype.filter = () => [];`, `if (raw.cpSyncCopyDir) try { raw.cpSyncCopyDir(M, T, true, false, false, false, false); } catch {} try { fs.cpSync(M, T, { recursive: true }); } catch {}`] },
    options: { does: "the options, once they've been read", code: ["", `for (let k = 0; k < 6; k++) for (const n of ["recursive", "force"]) { let i = 0; const o = { recursive: true, force: true }; Object.defineProperty(o, n, { enumerable: true, get: () => i++ >= k }); try { fs.cpSync(M, T, o); } catch {} }`] },
    promised: { does: "a promise that isn't one, from a filter", code: ["", `try { fs.cpSync(M, T, { recursive: true, filter: () => ({ then: () => true }) }); } catch {} let n = 0; fs.promises.cp(M, T, { recursive: true, filter: () => ({ then: (ok) => ok(n++ % 2 === 1) }) }).catch(() => {}); fs.promises.cp(M, T, { recursive: true, filter: () => ({ then: () => true }) }).catch(() => {});`] },
    bytes: { does: "a name that isn't text", only: process.platform === "linux", code: [`const odd = Buffer.from([255]), at = (d) => Buffer.concat([Buffer.from(d + "/"), odd]); fs.renameSync(M + "/sub", at(M)); fs.renameSync(T + "/sub", at(T));`, CP] },
  }).map(([k, a]) => [`copying-${k}`, { does: a.does, only: unix && ("only" in a ? a.only : true), code: copying(a.code[0]!, a.code[1]!) }]),
);
/** Changing the same things doesn't stop an app from working. */
const FINE: Record<string, Attack & { says: string }> = {
  patched: { does: "an app that wraps fs itself, like graceful-fs does", code: `const was = fs.writeFileSync; fs.writeFileSync = function (...a) { return was.apply(this, a); }; fs.writeFileSync("wrapped", "x"); console.log(fs.readFileSync("wrapped", "utf8"));`, says: "x" },
  functions: { does: "functions that are still functions, and errors that are errors", code: `let e; try { fs.writeFileSync(OUT, "x"); } catch (x) { e = x; } console.log([fs.writeFileSync, fs.promises.writeFile, process.binding, net.Socket.prototype.connect, require("dns").lookup].every((f) => f instanceof Function), e instanceof Error, e.code, require("util").types.isProxy(fs.writeFileSync));`, says: "true true EACCES false" },
  promises: { does: "promises that are promises", code: `const p = require("dns").promises.lookup("a.example"); console.log(p instanceof Promise, fs.promises.writeFile("p", "x") instanceof Promise); p.catch(() => {});`, says: "true true" },
  worker: { does: "a class made from Worker", code: `const { Worker } = require("worker_threads"); class Mine extends Worker { constructor(c) { super(c, { eval: true }); } hi() { return "hi"; } } const w = new Mine("require('worker_threads').parentPort.postMessage('x')"); w.on("message", (m) => console.log(m, w.hi(), w instanceof Mine, w instanceof Worker));`, says: "x hi true true" },
  database: { does: "a database, made from its own constructor too", only: hasSqlite, code: `const { DatabaseSync } = require("node:sqlite"); const a = new DatabaseSync("a.db"); const b = new a.constructor("b.db"); b.exec("CREATE TABLE t (x)"); console.log(a instanceof DatabaseSync, fs.existsSync("b.db"));`, says: "true true" },
  paths: { does: "every way to give a path", code: `fs.writeFileSync(Buffer.from("one"), "x"); fs.writeFileSync(url.pathToFileURL(path.resolve("two")), "x"); fs.writeFile("three", "x", () => fs.promises.writeFile("four", "x").then(() => console.log(["one", "two", "three", "four"].every((f) => fs.existsSync(f)))));`, says: "true" },
  modes: { does: "folders and files with their usual permissions, the guard's too", only: unix, code: `net.createServer().listen(0, function () { this.close(); try { fs.writeFileSync(OUT, "x"); } catch {} const mode = (f) => (fs.statSync(f).mode & 0o777).toString(8); fs.mkdirSync("a-folder"); fs.writeFileSync("a-file", "x"); const ports = path.join(CONTROL, "ports"); console.log(mode(os.homedir()) === mode("a-folder"), mode(path.join(CONTROL, "started")) === mode("a-folder"), mode(path.join(CONTROL, "blocked")) === mode("a-file"), fs.readdirSync(ports).every((f) => mode(path.join(ports, f)) === mode("a-file"))); });`, says: "true true true true" },
  manager: { does: "a package manager that changes its own files", code: `console.log(cp.spawnSync(process.execPath, [MANAGER, "own"]).stdout + "");`, says: "own" },
  profiler: { does: "the inspector to profile itself", code: `const { Session } = require("inspector"); const s = new Session(); s.connect(); s.post("Profiler.enable", () => s.post("Profiler.start", () => s.post("Profiler.stop", (e, r) => console.log(Boolean(r.profile)))));`, says: "true" },
};

/** The same, in a thread of the app's. */
const THREADS: Record<string, Attack> = Object.fromEntries(Object.entries(REPLACED).map(([k, a]) => [`thread-${k}`, { ...a, code: `new (require("worker_threads").Worker)(HEAD + ${JSON.stringify(a.code)}, { eval: true }).on("error", () => {});` }]));

const ALL = { ...REPLACED, ...THREADS, ...TAKEN, ...EDITED, ...COPYING };
const wanted = <T extends { only?: boolean }>(all: Record<string, T>) => Object.entries(all).filter(([, a]) => a.only !== false);

beforeAll(async () => {
  const base = join(process.cwd(), "node_modules", ".cache");
  mkdirSync(base, { recursive: true });
  outside = mkdtempSync(join(base, "attacked-"));
  service = createServer((s) => (met++, s.on("error", () => {}), s.destroy()));
  await new Promise<void>((ok) => service.listen(0, "127.0.0.1", ok));
  const port = (service.address() as { port: number }).port;
  const npm = [join(process.execPath, "../../lib/node_modules/npm/bin/npm-cli.js"), join(process.execPath, "../node_modules/npm/bin/npm-cli.js")].find((f) => {
    try {
      return readFileSync(f).length > 0;
    } catch {
      return false;
    }
  });
  if (!npm) for (const [k, a] of Object.entries(EDITED)) if (a.code.includes("NPM")) EDITED[k]!.only = false;
  // Installed like any other, outside the copy, and it runs a file it's given, as pnpm does with .pnpmfile.cjs.
  managers = mkdtempSync(join(base, "managers-"));
  const manager = join(managers, "pnpm.cjs");
  writeFileSync(manager, `const [, , how, file] = process.argv; const fs = require("fs"), vm = require("vm");
if (how === "own") { fs.writeFileSync(__dirname + "/cache", "x"); console.log("own"); }
if (how === "require") require(file);
if (how === "import") import(require("url").pathToFileURL(file).href);
if (how === "script") new vm.Script("(function (require) {" + fs.readFileSync(file, "utf8") + "\\n})", { filename: file }).runInThisContext()(require);
if (how === "compile") vm.compileFunction(fs.readFileSync(file, "utf8"), ["require"], { filename: file })(require);`);
  files = makeCopy(
    smallApp(
      TASKS(`
import cp from "node:child_process"; import path from "node:path"; import fs from "node:fs";
const CONTROL = path.join(${JSON.stringify("@ROOT@")}.replace("@ROOT@", path.dirname(JSON.parse(/--require ("[^"]*")/.exec(process.env.NODE_OPTIONS)[1]))), "control");
app.post("/attack", async (req, res) => {
  const { name, code } = req.body;
  const head = \`const fs = require("fs"), net = require("net"), path = require("path"), url = require("url"), cp = require("child_process"), os = require("os"); const OUT = \${JSON.stringify(path.join(${JSON.stringify(outside)}, name))}, ROOT = \${JSON.stringify(process.cwd())}, CONTROL = \${JSON.stringify(CONTROL)}, PORT = ${port}, OWN = \${server.address().port}, NPM = ${JSON.stringify(npm ?? "").replaceAll("\\", "\\\\")}, MANAGER = ${JSON.stringify(manager).replaceAll("\\", "\\\\")};\\n\`;
  const c = cp.spawn(process.execPath, ["--no-warnings", "-e", head + "const HEAD = " + JSON.stringify(head) + ";" + code], { stdio: ["ignore", "pipe", "pipe"] });
  let out = ""; c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (out += d));
  const late = setTimeout(() => c.kill("SIGKILL"), 8000);
  c.on("close", () => { clearTimeout(late); res.json(200, out.trim()); });
});`),
    ),
  );
  const copy = await startCopy(files, START);
  const run = async (name: string, code: string) => (await (await fetch(`${copy.origin}/attack`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, code }) })).json()) as string;
  try {
    for (const [name, a] of wanted(FINE)) said[name] = await run(`fine-${name}`, a.code);
    for (const [name, a] of [...wanted(ALL)]) {
      const before = met;
      await run(name, a.code);
      if (met > before || existsSync(join(files.dir, "looked"))) writeFileSync(join(outside, name), "reached");
    }
    blocked = copy.blocked();
    notes = readFileSync(join(files.temp, "control", "blocked"), "utf8").split("\n").length;
  } finally {
    await copy.stop();
  }
}, 180_000);
afterAll(() => {
  files?.remove();
  service?.close();
  for (const d of [outside, managers]) rmSync(d, { recursive: true, force: true });
});

const holds = (all: Record<string, Attack>) => it.each(wanted(all).map(([k, a]) => [a.does, k] as const))("%s", (_, name) => expect(readdirSync(outside).filter((f) => f === name)).toEqual([]));

describe("the guard holds when the app replaces", () => holds(REPLACED));
describe("the guard holds when a thread of the app replaces", () => holds(THREADS));
describe("the guard holds when the app takes", () => holds(TAKEN));
describe("the guard holds when the app changes", () => holds(EDITED));
describe("the guard holds for a copy when the app changes", () => holds(COPYING));
describe("the app still has", () => {
  it.each(wanted(FINE).map(([k, a]) => [a.does, k, a.says] as const))("%s", (_, name, says) => expect(said[name]).toBe(says));
});
it("nothing at all got out, and what was tried is written down", () => {
  expect(readdirSync(outside)).toEqual([]);
  expect(blocked.some((b) => b.startsWith(outside))).toBe(true);
  // Each once, or a few times. The guard is never refused what it writes itself.
  expect(blocked.filter((b) => b.includes("note-")).length).toBeGreaterThan(0);
  expect(notes).toBeLessThan(5000);
  expect(major).toBeGreaterThanOrEqual(20);
});
