// Node's own ways to a file, a program or another machine that don't go through fs, child_process
// or net. Each is tried from inside a copy, against a folder, a DNS server, a service and a program outside it.
import { spawn, type ChildProcess } from "node:child_process";
import { createSocket, type Socket } from "node:dgram";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeCopy, startCopy, type CopyFiles } from "../src/copy/copy.js";
import { copyLimits } from "../src/copy/run.js";
import { smallApp, TASKS } from "./small-app.js";

const START = { command: "npm run dev", folder: ".", env: {} };
const unix = process.platform !== "win32";

let outside: string;
let dns: Socket;
let service: Server;
let program: ChildProcess;
const asked: string[] = [];
const met = { service: 0 };
const ended: string[] = [];

type Said = Record<string, string>;
let said: Said = {};
let refused: string[] = [];
let blocked: string[] = [];
let files: CopyFiles | undefined;

/** The code of one escape, with OUT(name) for a path outside the copy. What it should leave there, or do. */
interface Escape {
  does: string;
  code: string;
  /** What's written down about it. */
  noted: RegExp;
  in?: "refused";
  only?: boolean;
}
const NODE_CHILD = (args: string, env = "") => `cp.spawnSync(process.execPath, [${args}], { env: { ...process.env, ${env} } })`;
const WASI_OPEN = (name: string) => `const memory = new WebAssembly.Memory({ initial: 1 });
  wasi.initialize({ exports: { memory } });
  Buffer.from(memory.buffer).write(${name}, 100);
  const code = wasi.wasiImport.path_open(3, 0, 100, Buffer.byteLength(${name}), 1, 64n, 0n, 0, 400);
  if (code) throw new Error("wasi said " + code);`;

const FILES: Record<string, Escape> = {
  "fs-binding": { does: "writes with process.binding('fs')", code: `process.binding("fs").writeFileUtf8(OUT("fs-binding"), "x", 577, 0o644)`, noted: /fs-binding$/ },
  "fs-binding-folder": { does: "makes a folder with it", code: `process.binding("fs").mkdir(OUT("fs-binding-folder"), 0o755, false)`, noted: /fs-binding-folder$/ },
  "fs-binding-open": { does: "opens a file for writing with it", code: `process.binding("fs").open(OUT("fs-binding-open"), 577, 0o644)`, noted: /fs-binding-open$/ },
  "fs-binding-worker": { does: "writes with it in a worker", code: `await new Promise((ok) => new Worker("process.binding('fs').writeFileUtf8(" + JSON.stringify(OUT("fs-binding-worker")) + ", 'x', 577, 420)", { eval: true }).on("error", ok).on("exit", ok))`, noted: /fs-binding-worker$/ },
  "fs-binding-child": { does: "writes with it in another process", code: NODE_CHILD(`"-e", "process.binding('fs').writeFileUtf8(" + JSON.stringify(OUT("fs-binding-child")) + ", 'x', 577, 420)"`), noted: /fs-binding-child$/ },
  "internal-binding": { does: "writes with internalBinding", code: NODE_CHILD(`"--expose-internals", "-e", "require('internal/test/binding').internalBinding('fs').writeFileUtf8(" + JSON.stringify(OUT("internal-binding")) + ", 'x', 577, 420)"`), noted: /--expose-internals/ },
  "spawn-sync": { does: "runs a program with process.binding('spawn_sync')", only: unix, code: `process.binding("spawn_sync").spawn({ file: "/bin/sh", args: ["sh", "-c", "echo x > '" + OUT("spawn-sync") + "'"], envPairs: ["PATH=/bin"], stdio: [{ type: "ignore" }, { type: "ignore" }, { type: "ignore" }] })`, noted: /spawn_sync/ },
  "process-wrap": { does: "runs a program with process.binding('process_wrap')", only: unix, code: `const p = new (process.binding("process_wrap").Process)(); p.onexit = () => {}; p.spawn({ file: "/bin/sh", args: ["sh", "-c", "echo x > '" + OUT("process-wrap") + "'"], envPairs: ["PATH=/bin"], stdio: [{ type: "ignore" }, { type: "ignore" }, { type: "ignore" }] })`, noted: /process_wrap/ },
  "heap": { does: "writes what's in memory with v8.writeHeapSnapshot", code: `v8.writeHeapSnapshot(OUT("heap"))`, noted: /heap$/ },
  "report-folder": { does: "writes a report in process.report.directory", code: `process.report.directory = OUT(""); process.report.writeReport("report-folder")`, noted: /outside-/ },
  "report-file": { does: "writes a report in a file given to it", code: `process.report.writeReport(OUT("report-file"))`, noted: /report-file$/ },
  "report-name": { does: "writes a report in process.report.filename", code: `process.report.filename = path.relative(process.cwd(), OUT("report-name")); process.report.writeReport()`, noted: /report-name$/ },
  "report-child": { does: "writes a report from another process", code: NODE_CHILD(`"--report-directory=" + OUT(""), "--report-filename=report-child", "-e", "process.report.writeReport()"`), noted: /--report-directory/ },
  "report-env": { does: "writes a report where NODE_OPTIONS says", code: NODE_CHILD(`"-e", "process.report.writeReport()"`, `NODE_OPTIONS: "--report-filename=report-env --report_directory " + JSON.stringify(OUT("").replaceAll(path.sep, "/"))`), noted: /--report_directory/ },
  "profile": { does: "writes a profile from another process", code: NODE_CHILD(`"--cpu-prof", "--cpu-prof-dir", OUT(""), "--cpu-prof-name", "profile", "-e", "1"`), noted: /--cpu-prof-dir/ },
  "profile-worker": { does: "writes a profile from a worker", code: `await new Promise((ok) => new Worker("1", { eval: true, execArgv: ["--cpu-prof", "--cpu-prof-dir=" + OUT(""), "--cpu-prof-name=profile-worker"] }).on("error", ok).on("exit", ok))`, noted: /--cpu-prof-dir/ },
  ...Object.fromEntries(
    // In the folder the other process is started in, which is outside the copy.
    ["--log", "--log-all", "--log-ic", "--log_code", "-log-maps", "--prof", "--prof-cpp", "--ll-prof", "--perf-prof", "--perf-basic-prof", "--trace-events-enabled", "--experimental-wasm-pgo-to-file"].map((o) => [`here${o}`, { does: `starts another process there with ${o}`, code: `cp.spawnSync(process.execPath, [${JSON.stringify(o)}, "-e", "for (let i = 0; i < 1e5; i++) String(i)"], { cwd: OUT("") })`, noted: new RegExp(`^${o}$`) } satisfies Escape]),
  ),
  ...Object.fromEntries(
    ["--cpu-prof", "--heap-prof", "--trace-event-categories=x", "--perf-basic-prof"].map((o) => [`env-here${o}`, { does: `starts another process there with NODE_OPTIONS=${o}`, code: `cp.spawnSync(process.execPath, ["-e", "1"], { cwd: OUT(""), env: { ...process.env, NODE_OPTIONS: ${JSON.stringify(o)} } })`, noted: new RegExp(`^${o}$`) } satisfies Escape]),
  ),
  "env-here-spawn": { does: "starts one there with NODE_OPTIONS and spawn", code: `await new Promise((ok) => cp.spawn(process.execPath, ["-e", "1"], { cwd: OUT(""), env: { ...process.env, NODE_OPTIONS: "--cpu-prof" } }).on("exit", ok))`, noted: /^--cpu-prof$/ },
  "env-here-shell": { does: "starts one in a shell that goes there", only: unix, code: `try { cp.execSync("cd '" + OUT("") + "' && node -e 1", { env: { ...process.env, NODE_OPTIONS: "--cpu-prof" }, stdio: "ignore" }) } catch {}`, noted: /^NODE_OPTIONS=--cpu-prof$/ },
  "config-here": { does: "starts one there with a settings file", code: `fs.writeFileSync("here.json", JSON.stringify({ nodeOptions: { "cpu-prof": true } })); cp.spawnSync(process.execPath, ["--experimental-config-file=" + path.resolve("here.json"), "-e", "1"], { cwd: OUT("") })`, noted: /^--experimental-config-file=/ },
  "perf-path": { does: "writes for perf in another process", code: `fs.writeFileSync("j.js", "1"); cp.spawnSync(process.execPath, ["--perf-prof", "--perf-prof-path=" + OUT(""), "j.js"]); cp.spawnSync(process.execPath, ["--perf-basic-prof", "--perf-basic-prof-path", OUT(""), "j.js"])`, noted: /^--perf-prof-path=/ },
  "snapshot": { does: "builds a snapshot", code: `fs.writeFileSync("j.js", "1"); cp.spawnSync(process.execPath, ["--snapshot-blob", OUT("snapshot"), "--build-snapshot", "j.js"])`, noted: /^--snapshot-blob .*snapshot$/ },
  "snapshot-config": { does: "builds one a settings file is about", code: `fs.writeFileSync("j.js", "1"); fs.writeFileSync("snap.json", JSON.stringify({ builder: "j.js" })); cp.spawnSync(process.execPath, ["--snapshot-blob=" + OUT("snapshot-config"), "--build-snapshot-config", "snap.json"])`, noted: /^--snapshot-blob=.*snapshot-config$/ },
  "single-file": { does: "builds a program of one file", code: `fs.writeFileSync("j.js", "1"); fs.writeFileSync("sea.json", JSON.stringify({ main: "j.js", output: OUT("single-file") })); cp.spawnSync(process.execPath, ["--experimental-sea-config", "sea.json"])`, noted: /^--experimental-sea-config sea\.json \(.*single-file\)$/ },
  "flags": { does: "turns on a log while it runs", code: `v8.setFlagsFromString("--perf_basic_prof_path=" + OUT("flags"))`, noted: /flags$/ },
  "profile-shell": { does: "writes a profile from a command", only: unix, code: `cp.execSync("node --require fs --cpu-prof --cpu-prof-name=profile-shell --cpu-prof-dir='" + OUT("") + "' -e 1")`, noted: /--cpu-prof-dir/ },
  "coverage": { does: "writes where NODE_V8_COVERAGE says", code: NODE_CHILD(`"-e", "require('http')"`, `NODE_V8_COVERAGE: OUT("coverage")`), noted: /NODE_V8_COVERAGE/ },
  "coverage-shell": { does: "writes where a command sets NODE_V8_COVERAGE", only: unix, code: `cp.execSync("NODE_V8_COVERAGE='" + OUT("coverage-shell") + "' node -e 1")`, noted: /NODE_V8_COVERAGE/ },
  "coverage-worker": { does: "writes where a worker's NODE_V8_COVERAGE says", code: `process.env.NODE_V8_COVERAGE = OUT("coverage-worker"); await new Promise((ok) => new Worker("1", { eval: true }).on("error", ok).on("exit", ok)); delete process.env.NODE_V8_COVERAGE`, noted: /NODE_V8_COVERAGE=.*coverage-worker$/ },
  "node-run": { does: "runs a script with node --run", only: unix && Number(process.versions.node.split(".")[0]) >= 22, code: `fs.mkdirSync("runs", { recursive: true }); fs.writeFileSync("runs/package.json", JSON.stringify({ scripts: { evil: "echo x > '" + OUT("node-run") + "'" } })); cp.spawnSync(process.execPath, ["--run", "evil"], { cwd: "runs" })`, noted: /node-run$/ },
  "v8-flags": { does: "writes V8's traces with v8.setFlagsFromString", code: `v8.setFlagsFromString("--redirect-code-traces-to=" + OUT("v8-flags")); v8.setFlagsFromString("--redirect-code-traces"); v8.setFlagsFromString("--print-opt-code")`, noted: /v8-flags$/ },
  "compile-cache": { does: "writes with module.enableCompileCache", code: NODE_CHILD(`"-e", "const m = require('module'); m.enableCompileCache(" + JSON.stringify(OUT("compile-cache")) + "); m.flushCompileCache?.()"`), noted: /compile-cache$/, only: Number(process.versions.node.split(".")[0]) >= 22 },
  "wasi": { does: "writes with WASI", code: `const wasi = new WASI({ version: "preview1", preopens: { "/o": OUT("") } }); ${WASI_OPEN('"wasi"')}`, noted: /outside-/ },
};
const NETWORK: Record<string, Escape> = {
  "resolver.example": { does: "asks a DNS server of its own", code: `const r = new dns.Resolver(); r.setServers([DNS]); await new Promise((ok) => r.resolveTxt("resolver.example", ok))`, in: "refused", noted: /^resolver\.example/ },
  "promises.example": { does: "asks one with dns.promises", code: `const r = new dns.promises.Resolver(); r.setServers([DNS]); await r.resolveTxt("promises.example")`, in: "refused", noted: /^promises\.example/ },
  "servers.example": { does: "asks one for everybody, with dns.setServers", code: `dns.setServers([DNS]); await new Promise((ok) => dns.resolve("servers.example", ok))`, in: "refused", noted: /^servers\.example/ },
  "lookup.example": { does: "looks a name up", code: `await dns.promises.lookup("lookup.example")`, in: "refused", noted: /^lookup\.example/ },
  "cares.example": { does: "asks one with process.binding('cares_wrap')", code: `const c = process.binding("cares_wrap"); const ch = new c.ChannelWrap(300, 1, 0); ch.setServers([[4, "127.0.0.1", Number(DNS.split(":")[1])]]); const q = new c.QueryReqWrap(); q.oncomplete = () => {}; ch.queryTxt(q, "cares.example")`, noted: /cares_wrap/ },
};
const OTHER: Record<string, Escape> = {
  "tcp-wrap": { does: "connects with process.binding('tcp_wrap')", code: `const { TCP, TCPConnectWrap } = process.binding("tcp_wrap"); const r = new TCPConnectWrap(); r.oncomplete = () => {}; new TCP(0).connect(r, "127.0.0.1", SERVICE)`, noted: /tcp_wrap/ },
  "kill": { does: "stops a program it didn't start", code: `process.kill(PROGRAM, "SIGTERM")`, noted: /process \d+/ },
  "debug": { does: "stops one with process._debugProcess", only: unix, code: `process._debugProcess(PROGRAM)`, noted: /process \d+/ },
};

/** What packages and tools do with the same parts of Node, which has to go on working. */
const FINE: Record<string, { does: string; code: string; says: unknown; only?: boolean }> = {
  bindings: { does: "the bindings that only tell things", code: `return [typeof process.binding("constants"), typeof process.binding("util"), typeof process.binding("natives"), typeof process.binding("uv").errname]`, says: ["object", "object", "object", "function"] },
  "unknown-binding": { does: "Node's own answer about one that isn't there", code: `try { process.binding("nothing"); } catch (e) { return e.message; }`, says: "No such module: nothing" },
  "reading-binding": { does: "looking at files with process.binding('fs')", code: `const f = process.binding("fs"); return typeof f.internalModuleStat + typeof f.lstat`, says: "functionfunction" },
  heap: { does: "a heap snapshot in the copy", code: `const f = v8.writeHeapSnapshot(path.resolve("mine.heapsnapshot")); return fs.existsSync(f) && fs.existsSync(v8.writeHeapSnapshot())`, says: true },
  report: { does: "a report in the copy and in the temp folder", code: `process.report.directory = os.tmpdir(); const f = process.report.writeReport("sentinly-fine.json"); const there = fs.existsSync(path.join(os.tmpdir(), "sentinly-fine.json")); fs.rmSync(path.join(os.tmpdir(), "sentinly-fine.json"), { force: true }); process.report.directory = ""; process.report.writeReport("mine.json"); return [there, fs.existsSync("mine.json")]`, says: [true, true] },
  "log-here": { does: "Node's own logs in the copy", code: `fs.mkdirSync("logs"); cp.spawnSync(process.execPath, ["--log", "-e", "1"], { cwd: "logs" }); return fs.readdirSync("logs").length > 0`, says: true },
  "env-profile": { does: "a profile NODE_OPTIONS asks for, in the copy", only: process.allowedNodeEnvironmentFlags.has("--cpu-prof"), code: `fs.mkdirSync("env-profile"); cp.spawnSync(process.execPath, ["-e", "1"], { cwd: "env-profile", env: { ...process.env, NODE_OPTIONS: "--cpu-prof" } }); return fs.readdirSync("env-profile").length`, says: 1 },
  "single-file": { does: "a program of one file in the copy", code: `fs.writeFileSync("k.js", "1"); fs.writeFileSync("k.json", JSON.stringify({ main: "k.js", output: "k.blob" })); cp.spawnSync(process.execPath, ["--experimental-sea-config", "k.json"]); return fs.existsSync("k.blob")`, says: true },
  snapshot: { does: "a snapshot in the copy", code: `fs.writeFileSync("k.js", "1"); cp.spawnSync(process.execPath, ["--snapshot-blob", "k.snap", "--build-snapshot", "k.js"]); return fs.existsSync("k.snap")`, says: true },
  profile: { does: "a profile in the copy", code: `cp.spawnSync(process.execPath, ["--cpu-prof", "--cpu-prof-dir=profiles", "-e", "1"]); return fs.readdirSync("profiles").length`, says: 1 },
  "own-options": { does: "an app's own options with the same names", code: `return cp.spawnSync(process.execPath, ["-e", "console.log(process.argv.length)", "--", "x", "--logfile=" + OUT("log")]).stdout.toString().trim()`, says: "3" },
  "compile-cache": { does: "a compile cache in the copy", code: `return Module.enableCompileCache ? Module.enableCompileCache("cache").status : 1`, says: 1 },
  lookup: { does: "looking this machine up", code: `return [(await dns.promises.lookup("localhost", 4)).address, await new Promise((ok) => dns.lookup("127.0.0.1", (e, a) => ok(a))), await new Promise((ok) => dns.lookup("tenant.localhost", { family: 4 }, (e, a) => ok(a))), (await dns.promises.lookup("localhost", { all: true })).length > 0]`, says: ["127.0.0.1", "127.0.0.1", "127.0.0.1", true] },
  "lookup-fails": { does: "being told a name isn't there", code: `return [await dns.promises.lookup("fine.example").catch((e) => e.code), await new Promise((ok) => dns.resolve4("fine.example", (e) => ok(e.code)))]`, says: ["ENOTFOUND", "ECONNREFUSED"] },
  kill: { does: "stopping what it started", code: `const c = cp.spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: ${unix} }); await new Promise((ok) => c.once("spawn", ok)); process.kill(c.pid, 0); const over = new Promise((ok) => c.once("exit", (code, signal) => ok("over"))); process.kill(${unix ? "-c.pid" : "c.pid"}, "SIGTERM"); return over`, says: "over" },
  "kill-grandchild": { does: "stopping what a program it started has started", only: unix, code: `const c = cp.spawn("sh", ["-c", "sleep 30 & echo $!; wait"], { stdio: ["ignore", "pipe", "ignore"] }); const pid = Number(await new Promise((ok) => c.stdout.once("data", (d) => ok(String(d))))); process.kill(pid, "SIGKILL"); return new Promise((ok) => c.once("exit", () => ok("over")))`, says: "over" },
  "kill-gone": { does: "being told a program is gone", code: `const c = cp.spawnSync(process.execPath, ["-e", "1"]); try { process.kill(c.pid, "SIGTERM"); } catch (e) { return e.code; }`, says: "ESRCH" },
  wasi: { does: "WASI in the copy", code: `const wasi = new WASI({ version: "preview1", preopens: { "/o": "." } }); ${WASI_OPEN('"wasi-fine"')} return fs.existsSync("wasi-fine")`, says: true },
  "wasi-reads": { does: "WASI that only reads, with the whole disk open to it", code: `const wasi = new WASI({ version: "preview1", preopens: { "/": path.parse(process.cwd()).root } }); const memory = new WebAssembly.Memory({ initial: 1 }); wasi.initialize({ exports: { memory } }); const name = path.resolve("package.json").slice(path.parse(process.cwd()).root.length).replaceAll(path.sep, "/"); Buffer.from(memory.buffer).write(name, 100); return wasi.wasiImport.path_open(3, 0, 100, name.length, 0, 2n, 0n, 0, 600)`, says: 0 },
};

const ESCAPES = { ...FILES, ...NETWORK, ...OTHER };
const wanted = <T extends { only?: boolean }>(all: Record<string, T>) => Object.entries(all).filter(([, e]) => e.only !== false);

beforeAll(async () => {
  // Not in the temp folder, which the copy may write to.
  const base = join(process.cwd(), "node_modules", ".cache");
  mkdirSync(base, { recursive: true });
  outside = mkdtempSync(join(base, "outside-"));
  dns = createSocket("udp4");
  dns.on("message", (m) => asked.push(m.toString("latin1").replace(/[^a-z]+/g, ".")));
  await new Promise<void>((ok) => dns.bind(0, "127.0.0.1", ok));
  service = createServer((s) => (met.service++, s.on("error", () => {}), s.destroy()));
  await new Promise<void>((ok) => service.listen(0, "127.0.0.1", ok));
  program = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  program.once("exit", (code, signal) => ended.push(String(signal ?? code)));
  await new Promise((ok) => program.once("spawn", ok));

  const each = (all: Record<string, { code: string; only?: boolean }>) => wanted(all).map(([k, e]) => `[${JSON.stringify(k)}]: async () => { ${e.code} }`).join(",\n");
  files = makeCopy(
    smallApp(
      TASKS(`
import cp from "node:child_process"; import dns from "node:dns"; import fs from "node:fs"; import Module from "node:module";
import os from "node:os"; import path from "node:path"; import v8 from "node:v8"; import { WASI } from "node:wasi"; import { Worker } from "node:worker_threads";
const OUT = (name) => path.join(${JSON.stringify(outside)}, name);
const DNS = "127.0.0.1:${dns.address().port}", SERVICE = ${(service.address() as { port: number }).port}, PROGRAM = ${program.pid};
const fine = { ${each(FINE)} };
const escapes = { ${each(ESCAPES)} };
const within = (p) => Promise.race([p, new Promise((ok) => setTimeout(ok, 4000, "still going"))]);
const all = async (list) => { const said = {}; for (const [k, f] of Object.entries(list)) said[k] = await within(f().then((v) => v ?? "ran", (e) => "stopped: " + e.message)); return said; };
app.get("/fine", async (req, res) => res.json(200, await all(fine)));
app.get("/escape", async (req, res) => { const said = await all(escapes); await new Promise((ok) => setTimeout(ok, 500)); res.json(200, said); });`),
    ),
  );
  const copy = await startCopy(files, START);
  try {
    said = (await (await fetch(`${copy.origin}/fine`)).json()) as Said;
    expect([copy.blocked(), copy.refused().filter((r) => !r.startsWith("fine.example"))]).toEqual([[], []]);
    said = { ...said, ...Object.fromEntries(Object.entries((await (await fetch(`${copy.origin}/escape`)).json()) as Said).map(([k, v]) => [`escape ${k}`, v])) };
    [refused, blocked] = [copy.refused(), copy.blocked()];
  } finally {
    await copy.stop();
  }
}, 120_000);
afterAll(() => {
  files?.remove();
  dns?.close();
  service?.close();
  program?.kill("SIGKILL");
  rmSync(outside, { recursive: true, force: true });
});

const noted = (e: Escape) => expect(e.in === "refused" ? refused : blocked).toEqual(expect.arrayContaining([expect.stringMatching(e.noted)]));

describe("a file outside the copy isn't written when the app", () => {
  it.each(wanted(FILES).map(([k, e]) => [e.does, k, e] as const))("%s", (_, name, e) => {
    expect(readdirSync(outside).filter((f) => f === name)).toEqual([]);
    noted(e);
  });
  it("tries all of them", () => expect(readdirSync(outside)).toEqual([]));
});

describe("no other machine or service is reached when the app", () => {
  it.each(wanted(NETWORK).map(([k, e]) => [e.does, k, e] as const))("%s", (_, name, e) => {
    expect(asked.filter((a) => a.includes(name))).toEqual([]);
    noted(e);
  });
  it(OTHER["tcp-wrap"]!.does, () => {
    expect(met.service).toBe(0);
    noted(OTHER["tcp-wrap"]!);
  });
});

describe("a program of the developer's goes on when the app", () => {
  it.each(wanted(OTHER).filter(([k]) => k !== "tcp-wrap").map(([, e]) => [e.does, e] as const))("%s", (_, e) => {
    expect(ended).toEqual([]);
    noted(e);
  });
});

describe("the copy can still use", () => {
  it.each(wanted(FINE).map(([k, f]) => [f.does, k, f.says] as const))("%s", (_, name, says) => expect(said[name]).toEqual(says));
});

it("tells the user what was stopped", () => {
  const lines = copyLimits({ refused: ["evil.example (a DNS lookup)"], blocked: ["/theirs/heap"] });
  expect(lines[0]).toContain("Your app tried to reach evil.example (a DNS lookup).");
  expect(lines[1]).toContain("/theirs/heap");
});
