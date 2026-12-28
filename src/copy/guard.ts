// The guard Sentinly loads into every Node process of its throwaway copy (NODE_OPTIONS --require).
// It makes the promise "nothing of yours is touched" hold whatever the app's code does:
// - the copy listens on Sentinly's port and on 127.0.0.1, whatever port and host it asks for;
// - it can only connect to itself: other machines and other local services (a database, a
//   payment node, a mail server) are refused, and each refusal is written down;
// - it can't change files outside the copy and the temp folder, and the home folder is empty. Its
//   packages are links to the real ones, so what goes through a link counts as where it leads;
// - a SQLite file outside the copy opens as a new, empty one inside it. Drivers are native code,
//   so they're checked where Node loads them (process.dlopen): there's no way past that, however
//   a driver was imported. A database driver that can't be checked isn't loaded;
// - the processes and workers it starts get the guard too, whatever environment they're given;
// - Node's own ways underneath those are held to the same: process.binding, heap snapshots, reports,
//   WASI, and the options that make Node write files by itself;
// - names of other machines aren't looked up, as that alone tells somebody;
// - it can only stop programs it started itself;
// - every command its code gives a shell is read before it runs: one that would change a file
//   outside the copy fails, and a program nothing here can watch is written down;
// - when Sentinly is gone, even killed, the copy stops by itself.
// What it can't see inside is written down (unwatched), and said at the end of the run.
// It's kept as text because the npm package and the single-file download both write it out
// next to the copy. Plain CommonJS, for any Node the app runs on.
import { ANOTHER_RUNTIME, INSTALLS, SKIPS_GUARD } from "./scripts.js";
import { readShell } from "./shell.js";

export interface GuardSettings {
  /** Where the guard writes things down for Sentinly. */
  control: string;
  /** The copy's temp folder. */
  root: string;
  /** The port the app is given. */
  port: number;
  /** The Sentinly process: the copy stops when it's gone. */
  owner: number;
  /** The developer's own folders, never written to even when they're in the temp folder. */
  keep: string[];
}

/** The guard's code. The settings are in the file, so a process started with an empty environment has them too. */
export const guardSource = (settings: GuardSettings): string =>
  GUARD.replace("__SETTINGS__", () => JSON.stringify(settings)).replace("__RUNTIME__", () => JSON.stringify(ANOTHER_RUNTIME.source)).replace("__SKIPS__", () => JSON.stringify(SKIPS_GUARD.source)).replace("__INSTALLS__", () => JSON.stringify(INSTALLS.source)).replace("__SHELL__", () => `(${readShell.toString()})`);

const GUARD = String.raw`"use strict";
if (!globalThis.__sentinlyGuard) {
  const settings = __SETTINGS__;
  const { control, root, port: wanted, owner, keep } = settings;
  const net = require("net");
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const cp = require("child_process");
  const workers = require("worker_threads");
  const Module = require("module");
  const { fileURLToPath } = require("url");
  // Node's own, from before anything below replaces them.
  const { appendFileSync, writeFileSync, mkdirSync, readFileSync, readlinkSync, lstatSync, statSync, readdirSync } = fs;
  const { spawnSync } = cp;
  // The system's own, which also writes out Windows's short names (RUNNER~1).
  const realpathSync = fs.realpathSync.native;

  // The copy's wrapper around a SQLite package asks for this (see wrapPackage).
  globalThis.__sentinlyGuard = { sqlite: (m) => wrapped(m) };
  const note = (kind, what) => {
    try { appendFileSync(path.join(control, kind), String(what).replace(/\s*\n\s*/g, " ") + "\n"); } catch {}
  };
  const portFile = (p) => path.join(control, "ports", String(p));

  // Stop with Sentinly.
  setInterval(() => {
    try { process.kill(owner, 0); } catch (e) { if (e.code === "ESRCH") process.exit(0); }
  }, 1000).unref();

  // Where a path really leads, through links, even when the end of it doesn't exist yet.
  const realOf = (p, left = { links: 40 }) => {
    let at = direct(p, left);
    const rest = [];
    for (;;) {
      try { return path.join(realpathSync(at), ...rest); } catch {}
      let to;
      try { to = readlinkSync(at); } catch {}
      if (to !== undefined && left.links-- > 0) { at = direct(path.isAbsolute(to) ? to : path.dirname(at) + path.sep + to, left); continue; }
      const up = path.dirname(at);
      if (up === at) return path.join(at, ...rest);
      rest.unshift(path.basename(at));
      at = up;
    }
  };
  // A path without "..". The system goes through a link before it goes up, so link/../x is next to
  // where the link leads. Windows takes the ".." out first.
  const direct = (p, left) => {
    if (process.platform === "win32" || !/(^|\/)\.\.(\/|$)/.test(p)) return path.resolve(p);
    let at = path.isAbsolute(p) ? "/" : process.cwd();
    for (const part of p.split("/")) at = part === ".." ? path.dirname(realOf(at, left)) : path.join(at, part);
    return at;
  };
  // A path from a folder, as it's written: working it out is left to the two above.
  const from = (folder, p) => (process.platform === "win32" || path.isAbsolute(p) ? path.resolve(folder, p) : folder + "/" + p);
  // Node and some programs do take ".." out first, so it's both places then.
  const places = (p) => [...new Set([p, path.resolve(p)])];
  const same = process.platform === "win32" ? (p) => p.toLowerCase() : (p) => p;
  const under = (p, dir) => same(p) === same(dir) || same(p).startsWith(same(dir.endsWith(path.sep) ? dir : dir + path.sep));
  const asPath = (p) => (p instanceof URL ? (p.protocol === "file:" ? fileURLToPath(p) : p.href) : Buffer.isBuffer(p) || p instanceof Uint8Array ? Buffer.from(p).toString() : p);
  const managed = /(npm|npx|pnpm|yarn|corepack)(-cli)?(\.[cm]?js)?$/.test(process.argv[1] || "") && !under(realOf(process.argv[1]), root);

  // Listening: the first server gets Sentinly's port, any other a free one, all on this machine only.
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (...args) {
    const first = args[0];
    const options = first !== null && typeof first === "object" ? first : undefined;
    const isPort = (v) => v === undefined || v === null || typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v));
    if (options ? options.path !== undefined || options.fd !== undefined || options._handle || options.handle : !isPort(first) && typeof first !== "function") {
      return listen.apply(this, args);
    }
    const callback = args.find((a) => typeof a === "function");
    let port = 0;
    try {
      fs.writeFileSync(path.join(control, "main"), String(process.pid), { flag: "wx" });
      port = wanted;
    } catch {}
    this.once("listening", () => {
      const at = this.address();
      if (at && typeof at === "object") try { fs.writeFileSync(portFile(at.port), ""); } catch {}
    });
    return listen.call(this, { port, host: "127.0.0.1", ...(options && options.backlog ? { backlog: options.backlog } : {}) }, ...(callback ? [callback] : []));
  };

  // Connecting: only to a port this copy listens on.
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const normal = Array.isArray(args[0]) ? args[0] : net._normalizeArgs(args);
    const o = normal[0] || {};
    let where;
    if (o.path !== undefined && o.path !== null) {
      // Tools talk to their own helpers over a socket file. A database's or Docker's isn't one of those.
      if (/pgsql|postgres|mysql|maria|mongo|redis|docker|containerd/i.test(String(o.path))) where = String(o.path);
    } else {
      const host = String(o.host || "localhost").replace(/^\[|\]$/g, "");
      const local = /^(localhost|127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+|0\.0\.0\.0|::)$/i.test(host);
      if (!(local && fs.existsSync(portFile(Number(o.port))))) where = host + ":" + o.port;
    }
    if (where === undefined) return connect.apply(this, args);
    note("refused", where);
    const err = new Error("connect ECONNREFUSED " + where + " (Sentinly's copy of the app can't reach other services)");
    err.code = "ECONNREFUSED";
    err.syscall = "connect";
    process.nextTick(() => this.destroy(err));
    return this;
  };
  try {
    const dgram = require("dgram");
    const send = dgram.Socket.prototype.send;
    dgram.Socket.prototype.send = function (...args) {
      note("refused", "a UDP message");
      const callback = args.find((a) => typeof a === "function");
      if (callback) process.nextTick(callback, null, 0);
      return void send;
    };
  } catch {}

  // The home folder is an empty one: some apps keep their data there. Package managers need the real one.
  if (!managed) {
    const home = path.join(root, ".sentinly-home");
    mkdirSync(home, { recursive: true });
    os.homedir = () => home;
    process.env.HOME = home;
    // Windows, and Linux when it's told to, name the folders for settings and caches one by one.
    for (const name of ["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]) delete process.env[name];
    if (process.platform === "win32") Object.assign(process.env, { USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local") });
  }

  // Files: changed only inside the copy, or in the temp folder.
  const temps = [...new Set([os.tmpdir(), ...(process.platform === "win32" ? [] : ["/tmp"])].map(realOf))];
  const mayChange = (p, follow, trusted = managed) => {
    const given = asPath(p);
    if (typeof given !== "string") return true; // Already open, or not a path: Node says so itself.
    if (/(^|[\\/])\.\.([\\/]|$)/.test(given)) return places(given).every((at) => leadsIn(at, follow, trusted));
    return leadsIn(given, follow, trusted);
  };
  const leadsIn = (given, follow, trusted) => {
    const at = direct(given, { links: 40 });
    // With a slash at the end it's the folder a link leads to, not the link.
    const full = follow || /(^|[\\/])\.{0,2}$/.test(given) ? realOf(at) : path.join(realOf(path.dirname(at)), path.basename(at));
    if (under(full, root) || /^(\/dev\/|\\\\[.?]\\pipe\\)/i.test(full)) return true;
    if (keep.some((k) => under(full, k))) return false;
    return trusted || temps.some((t) => under(full, t));
  };
  const refusal = (what, p) => {
    note("blocked", asPath(p));
    const err = new Error("EACCES: permission denied, " + what + " '" + asPath(p) + "' (Sentinly's copy of the app can't change anything outside itself)");
    err.code = "EACCES";
    err.syscall = what;
    err.path = asPath(p);
    return err;
  };
  const there = (p) => { try { return lstatSync(p); } catch { return undefined; } };
  const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND } = fs.constants;
  const forWriting = (flags) => (typeof flags === "number" ? (flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)) !== 0 : typeof flags === "string" && /[wa+]/.test(flags));
  // Which arguments each one changes, and whether it goes through a link or changes the link itself.
  const CHANGES = {
    writeFile: [[0], true], appendFile: [[0], true], truncate: [[0], true], chmod: [[0], true], chown: [[0], true], utimes: [[0], true],
    copyFile: [[1], true], cp: [[1], true], link: [[0, 1], true], mkdir: [[0], true], mkdtemp: [[0], false], mkdtempDisposable: [[0], false],
    lchmod: [[0], false], lchown: [[0], false], lutimes: [[0], false], rmdir: [[0], false], rm: [[0], false], unlink: [[0], false], rename: [[0, 1], false], symlink: [[1], false],
  };
  // Copying goes into every folder both sides have, and through the links in there: a package is one.
  // Says what it would write outside the copy, if anything.
  const copiesOut = (src, dest, o, trusted = managed, seen = new Set()) => {
    let given;
    try { given = (o.dereference ? statSync : lstatSync)(src); } catch { return undefined; }
    const [folder, met] = [given.isDirectory(), there(dest)];
    let stays = met !== undefined && !folder && o.force === false;
    // A folder that's there stays as it is. What's in it may not.
    if (met && folder) try { stays = statSync(dest).isDirectory(); } catch {}
    if (!stays && !mayChange(dest, !given.isSymbolicLink(), trusted)) return dest;
    if (!folder || !stays || !o.recursive) return undefined;
    const both = realOf(src) + "\0" + realOf(dest);
    if (seen.has(both)) return undefined;
    seen.add(both);
    let names;
    try { names = readdirSync(src); } catch { return undefined; }
    for (const name of names) {
      const out = copiesOut(path.join(src, name), path.join(dest, name), o, trusted, seen);
      if (out !== undefined) return out;
    }
    return undefined;
  };
  const refusedCopy = (args) => {
    const [src, dest] = [asPath(args[0]), asPath(args[1])];
    if (typeof src !== "string" || typeof dest !== "string") return undefined;
    const o = args[2] !== null && typeof args[2] === "object" ? args[2] : {};
    if (typeof o.filter !== "function") {
      const out = copiesOut(src, dest, o);
      return out === undefined ? undefined : refusal("cp", out);
    }
    // Only what the filter lets through is copied, and it's to be asked once about each.
    const look = (yes, a, b) => {
      const out = yes ? copiesOut(a, b, { ...o, recursive: false }) : undefined;
      if (out !== undefined) throw refusal("cp", out);
      return yes;
    };
    args[2] = { ...o, filter: (a, b) => { const yes = o.filter(a, b); return yes && typeof yes.then === "function" ? yes.then((y) => look(y, a, b)) : look(yes, a, b); } };
    return undefined;
  };
  const refusedChange = (name, args) => {
    if (name === "open") return forWriting(args[1]) && !mayChange(args[0], true) ? refusal(name, args[0]) : undefined;
    const [which, follow] = CHANGES[name];
    for (const i of which) {
      if (mayChange(args[i], follow)) continue;
      // Making a folder that's there, or removing what isn't, changes nothing.
      if (name === "mkdir" && there(realOf(asPath(args[i])))?.isDirectory()) continue;
      if (/^(rm|rmdir|unlink)$/.test(name) && !there(asPath(args[i]))) continue;
      return refusal(name, args[i]);
    }
    return name === "cp" ? refusedCopy(args) : undefined;
  };
  for (const name of ["open", ...Object.keys(CHANGES)]) {
    const [callback, sync, promise] = [fs[name], fs[name + "Sync"], fs.promises[name]];
    if (typeof callback === "function") {
      fs[name] = function (...args) {
        const err = refusedChange(name, args);
        const done = args[args.length - 1];
        if (!err || typeof done !== "function") return callback.apply(this, args);
        process.nextTick(done, err);
      };
      for (const key of Reflect.ownKeys(callback)) if (typeof key === "symbol") fs[name][key] = callback[key];
    }
    if (typeof sync === "function") fs[name + "Sync"] = function (...args) {
      const err = refusedChange(name, args);
      if (err) throw err;
      return sync.apply(this, args);
    };
    if (typeof promise === "function") fs.promises[name] = async function (...args) {
      const err = refusedChange(name, args);
      if (err) throw err;
      return promise.apply(this, args);
    };
  }

  // SQLite files: only inside the copy. A driver may read a name as a path or as an address, so both have to be.
  const readings = (file, folder) => {
    const out = [file];
    if (/^file:/i.test(file)) {
      const plain = file.slice(5).replace(/[?#].*$/, "").replace(/^\/\/(localhost)?(?=\/)/, "");
      out.push(plain);
      try { out.push(decodeURIComponent(plain)); } catch {}
      for (const p of [...out]) if (/^\/[A-Za-z]:/.test(p)) out.push(p.slice(1));
      out.shift();
    }
    return out.flatMap((p) => places(from(folder || ".", p))).map((p) => realOf(p));
  };
  const nameless = (file) => /^(file:)?(:memory:)?([?].*)?$/i.test(file);
  const isOurs = (file, folder) => nameless(file) || readings(file, folder).every((p) => under(p, root));
  const inside = (file) => {
    file = file instanceof URL ? file.href : Buffer.isBuffer(file) || file instanceof Uint8Array ? Buffer.from(file).toString() : file;
    if (typeof file !== "string" || isOurs(file.trim())) return file;
    const moved = path.join(root, ".sentinly-databases", file.trim().replace(/[?#].*$/, "").replace(/[^A-Za-z0-9.]+/g, "_"));
    mkdirSync(path.dirname(moved), { recursive: true });
    note("moved", file);
    return moved;
  };

  // SQL that opens another file: ATTACH, and VACUUM INTO.
  const statements = (sql) => {
    const out = [""];
    for (const [part] of sql.matchAll(/'(?:[^']|'')*'|"(?:[^"]|"")*"|\x60[^\x60]*\x60|\[[^\]]*\]|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|[\s\S]/g)) {
      if (part === ";") out.push("");
      else out[out.length - 1] += /^(--|\/\*)/.test(part) ? " " : part;
    }
    return out.map((s) => s.trim());
  };
  const checkSql = (sql) => {
    if (typeof sql !== "string" || !/attach|vacuum/i.test(sql)) return;
    for (const s of statements(sql)) {
      const m = /^(?:explain\s+(?:query\s+plan\s+)?)?(?:attach(?![\w$])(?:\s*database(?![\w$]))?|vacuum(?![\w$])[^'"]*?(?<![\w$])into(?![\w$]))\s*([\s\S]*)$/i.exec(s);
      if (!m) continue;
      const literal = /^('(?:[^']|'')*'|"(?:[^"]|"")*")\s*(as(?![\w$])[\s\S]*)?$/i.exec(m[1]);
      const file = literal && literal[1].slice(1, -1).replace(literal[1][0] === "'" ? /''/g : /""/g, literal[1][0]);
      // A name that isn't written out can't be checked.
      if (file === null || !isOurs(file)) throw refusal("open", file === null ? "a database named in " + s.slice(0, 80) : file);
    }
  };
  const check = { exec: (a) => checkSql(a[0]), prepare: (a) => checkSql(a[0]), loadExtension: (a) => { throw refusal("loadExtension", a[0]); } };
  const covered = (method, before) => function (...args) { before(args); return Reflect.apply(method, this, args); };
  const guarded = (Database) => new Proxy(Database, {
    construct: (T, args, N) => Reflect.construct(T, [inside(args[0]), ...args.slice(1)], N),
    apply: (T, self, args) => Reflect.apply(T, self, [inside(args[0]), ...args.slice(1)]),
  });
  /** A driver's own Database class, whose methods take the SQL. */
  const guardedDriver = (Database, more) => {
    const checks = { ...check, ...more };
    const names = Object.keys(checks).filter((n) => typeof Database.prototype[n] === "function");
    // Some drivers' methods can't be replaced on the class, so they are on each database.
    const each = names.filter((n) => {
      const value = covered(Database.prototype[n], checks[n]);
      try { Object.defineProperty(Database.prototype, n, { value, writable: true, configurable: true }); return false; } catch { return true; }
    });
    return new Proxy(Database, {
      construct: (T, args, N) => {
        const db = Reflect.construct(T, [inside(args[0]), ...args.slice(1)], N);
        for (const n of each) Object.defineProperty(db, n, { value: covered(db[n], checks[n]), writable: true, configurable: true });
        return db;
      },
      apply: (T, self, args) => Reflect.apply(T, self, [inside(args[0]), ...args.slice(1)]),
    });
  };
  const seen = new WeakMap();
  const wrapped = (m) => {
    if (typeof m === "function") {
      if (!seen.has(m)) { const g = guarded(m); seen.set(m, g); seen.set(g, g); }
      return seen.get(m);
    }
    if (m && m.Database && !seen.has(m)) {
      seen.set(m, m);
      m.Database = guarded(m.Database);
    }
    return m;
  };
  // Another package may load it from where it's really installed, past the wrapper.
  const load = Module._load;
  Module._load = function (request, ...rest) {
    const m = load.call(this, request, ...rest);
    return request === "better-sqlite3" || request === "sqlite3" ? wrapped(m) : m;
  };
  if (Module.isBuiltin && Module.isBuiltin("node:sqlite")) {
    const warn = process.emitWarning;
    let sqlite;
    try {
      process.emitWarning = () => {};
      sqlite = load.call(Module, "node:sqlite", module, false);
    } catch {
      // Behind a flag on this Node, so the app can't load it either.
    } finally { process.emitWarning = warn; }
    if (sqlite) {
      const P = sqlite.DatabaseSync.prototype;
      if (P.createTagStore) {
        const make = P.createTagStore;
        P.createTagStore = function (...args) {
          const store = Reflect.apply(make, this, args);
          for (const n of ["run", "get", "all", "iterate"]) if (typeof store[n] === "function") {
            Object.defineProperty(store, n, { value: covered(store[n], (a) => checkSql(Array.isArray(a[0]) ? a[0].join("?") : a[0])) });
          }
          return store;
        };
      }
      sqlite.DatabaseSync = guardedDriver(sqlite.DatabaseSync);
      if (sqlite.backup) sqlite.backup = covered(sqlite.backup, (a) => { const to = asPath(a[1]); if (typeof to === "string" && !isOurs(to)) throw refusal("open", to); });
    }
  }

  // Prisma's engines open the database themselves. They're told where it is when they start.
  const checkPrisma = (schema, overrides, env, from) => {
    const text = String(schema);
    const block = /(?:^|\n)\s*datasource\s+\w+\s*\{([\s\S]*?)\n?\s*\}/.exec(text);
    const said = block && /(?:^|\n)\s*url\s*=\s*(?:env\(\s*"([^"]+)"\s*\)|"([^"]*)")/.exec(block[1]);
    const urls = Object.values(overrides || {}).map((o) => (o && typeof o === "object" ? o.url : o)).filter((u) => typeof u === "string");
    const url = urls.length ? undefined : said ? (said[1] ? env[said[1]] : said[2]) : undefined;
    if (url !== undefined) urls.push(url);
    // No address: Prisma says so itself, and opens nothing.
    for (const u of urls) checkPrismaUrl(u, from);
  };
  const checkPrismaUrl = (url, from) => {
    const file = String(url).replace(/^sqlite:/i, "file:");
    if (!/^file:/i.test(file) || !isOurs(file, from)) throw refusal("open", /^file:/i.test(file) ? file.slice(5) : "a database server, with Prisma");
  };

  // Native code, the only code the rest of the guard can't see into, comes in through here.
  const packageOf = (file) => {
    const parts = String(file).split(/[\\/]/);
    const at = parts.lastIndexOf("node_modules");
    return at === -1 ? path.basename(String(file)) : parts[at + 1].startsWith("@") ? parts[at + 1] + "/" + parts[at + 2] : parts[at + 1];
  };
  const HARMLESS = /^(@img\/|sharp$|@swc\/|@next\/swc|@esbuild\/|@rollup\/|@rolldown\/|@oxc|@unrs\/|lightningcss|@tailwindcss\/|@parcel\/watcher|fsevents$|bcrypt$|@node-rs\/|argon2$|bufferutil$|utf-8-validate$|@?msgpackr-extract|cpu-features$|ssh2$|canvas$|@napi-rs\/canvas|snappy$|@napi-rs\/snappy|re2$|farmhash$|xxhash|sodium-native$|@sentry)/;
  const CANT_CHECK = /(duckdb|lmdb|leveldown|classic-level|rocksdb|realm|turso|pg-native|libpq|oracledb|ibm_db|odbc|msnodesqlv8|couchbase|rdkafka|confluent-kafka|zeromq|hiredis|@grpc|^grpc$)/i;
  const dlopen = process.dlopen;
  process.dlopen = function (module, file, ...rest) {
    const name = packageOf(file);
    if (CANT_CHECK.test(name)) {
      note("blocked", "a database or service, with " + name);
      throw new Error("Sentinly's copy of the app can't load " + name + ": it reaches files or services in a way Sentinly can't check");
    }
    const result = Reflect.apply(dlopen, this, [module, file, ...rest]);
    const native = module.exports;
    const put = {};
    if (native && typeof native.QueryEngine === "function") {
      put.QueryEngine = new Proxy(native.QueryEngine, {
        construct: (T, args, N) => {
          const o = args[0] || {};
          // With a driver of its own (an adapter), that's what opens the database.
          if (!args[2]) checkPrisma(o.datamodel, o.datasourceOverrides, o.env || process.env, o.configDir);
          return Reflect.construct(T, args, N);
        },
      });
    } else if (native && typeof native.databaseOpen === "function") {
      // libsql.
      const local = (a) => {
        if (typeof a[0] === "string" && /^(libsql|https?|wss?):/i.test(a[0])) throw refusal("connect", "a libsql server");
        a[0] = inside(a[0]);
      };
      const before = {
        databaseOpen: local,
        databaseOpenWithSync: () => { throw refusal("connect", "a libsql server"); },
        databaseExecSync: check.exec, databasePrepareSync: check.prepare, databaseExecAsync: check.exec, databasePrepareAsync: check.prepare,
        databaseLoadExtension: check.loadExtension,
      };
      for (const n of Object.keys(before)) if (typeof native[n] === "function") put[n] = covered(native[n], before[n]);
    } else if (native && typeof native.Database === "function") {
      // better-sqlite3 (where backup is given the file third), sqlite3, and the packages made from them.
      put.Database = guardedDriver(native.Database, { backup: (a) => { const to = a.find((x, i) => i > 1 && typeof x === "string"); if (to !== undefined && !isOurs(to)) throw refusal("open", to); } });
      const second = (T, before) => new Proxy(T, { construct: (C, args, N) => { before(args[1]); return Reflect.construct(C, args, N); } });
      if (typeof native.Statement === "function" && native.Backup) put.Statement = second(native.Statement, checkSql);
      if (typeof native.Backup === "function") put.Backup = second(native.Backup, (to) => { if (typeof to === "string" && !isOurs(to)) throw refusal("open", to); });
    } else if (!HARMLESS.test(name)) note("unwatched", name);
    if (Object.keys(put).length) {
      try {
        for (const n of Object.keys(put)) Object.defineProperty(native, n, { value: put[n], writable: true, configurable: true, enumerable: true });
      } catch {
        module.exports = Object.assign({}, native, put);
      }
    }
    return result;
  };

  // Node's own parts underneath fs, net and child_process, which old packages reach with process.binding.
  // The ones here only tell things, or work on something that's open already. fs is left with what
  // reads, and what writes in the copy. The rest run programs and reach other machines.
  const TELLS = /^(async_wrap|buffer|config|constants|contextify|crypto|fs_event_wrap|http_parser|icu|js_stream|natives|os|performance|signal_wrap|stream_wrap|tls_wrap|tty_wrap|url|util|uv|v8|zlib)$/;
  const FS_READS = /^(getFormatOfExtensionlessFile|access|accessSync|close|exists|existsSync|read|readBuffers|readFileUtf8|readdir|internalModule\w+|legacyMainResolve|stat|lstat|fstat|statfs|readlink|realpath|FSReqCallback|StatWatcher|FileHandle|statValues|bigintStatValues)$/;
  const forbidden = (what) => {
    note("blocked", what);
    return Object.assign(new Error("Sentinly's copy of the app can't use " + what + ": it could change files or reach services outside the copy"), { code: "EACCES" });
  };
  const binding = process.binding;
  let fsBinding;
  const guardedFs = (b) => {
    const out = {};
    for (const name of Object.getOwnPropertyNames(b)) {
      const was = b[name];
      out[name] = typeof was !== "function" || FS_READS.test(name) ? was : function (...args) {
        // A number is a file that's open already. Only these are given a second path that changes.
        const paths = typeof args[0] === "number" ? [] : /^(rename|link)$/.test(name) ? args.slice(0, 2) : /^(symlink|copyFile|cpSync\w+)$/.test(name) ? [args[1]] : [args[0]];
        const looks = /^open/.test(name) && typeof args[1] === "number" && !forWriting(args[1]);
        for (const p of looks ? [] : paths) if (!mayChange(p, !/^(rename|unlink|rmdir|rmSync|symlink|lchown|lutimes)$/.test(name))) throw refusal(name, p);
        // It goes into the folders both sides have, and through the links in there. Its options come one by one.
        if (name === "cpSyncCopyDir") {
          const out = copiesOut(asPath(args[0]), asPath(args[1]), { recursive: true, force: Boolean(args[2]), dereference: Boolean(args[3]) });
          if (out !== undefined) throw refusal("cp", out);
        }
        return Reflect.apply(was, b, args);
      };
    }
    return out;
  };
  if (typeof binding === "function") process.binding = function (module) {
    const name = String(module);
    const b = Reflect.apply(binding, process, [name]);
    if (name === "fs") return fsBinding || (fsBinding = guardedFs(b));
    if (!TELLS.test(name)) throw forbidden("Node's own " + name + ", with process.binding");
    return b;
  };

  // Files Node writes by itself: what's in memory, reports, and compiled code.
  const written = (what, p) => { if (!mayChange(p, true)) throw refusal(what, p); };
  const v8 = require("v8");
  const { writeHeapSnapshot, setHeapSnapshotNearHeapLimit, setFlagsFromString } = v8;
  v8.writeHeapSnapshot = function (...args) {
    written("writeHeapSnapshot", args[0] === undefined || args[0] === null ? "." : args[0]);
    return Reflect.apply(writeHeapSnapshot, this, args);
  };
  if (setHeapSnapshotNearHeapLimit) v8.setHeapSnapshotNearHeapLimit = function (...args) {
    written("setHeapSnapshotNearHeapLimit", ".");
    return Reflect.apply(setHeapSnapshotNearHeapLimit, this, args);
  };
  v8.setFlagsFromString = function (flags) {
    // V8's own flags for its logs and traces name a file, or write in the folder the app is in.
    const text = String(flags);
    const file = /[=\s]\s*(\S[\s\S]*)$/.exec(text.trim());
    const name = text.trim().split(/[=\s]/)[0].replace(/_/g, "-").replace(/^-?(?=[^-])/, "--");
    if (file && (WRITES.test(name) || /[\\/]/.test(file[1]))) written("setFlagsFromString", file[1]);
    if (WRITES_HERE.test(name) || /^--(prof|log|trace|redirect|perf|print)/.test(name)) written("setFlagsFromString", ".");
    return Reflect.apply(setFlagsFromString, this, [text]);
  };
  const report = process.report;
  if (report) {
    const { writeReport } = report;
    // Node puts the folder and the name together, and writes there by itself when the app crashes too.
    const place = (folder, name) => written("writeReport", path.join(folder || ".", String(name || ".")));
    for (const [name, check] of [["directory", (v) => place(v, report.filename)], ["filename", (v) => place(report.directory, v)]]) {
      const was = Object.getOwnPropertyDescriptor(report, name);
      if (was && was.set) Object.defineProperty(report, name, { ...was, set(v) { if (typeof v === "string") check(v); Reflect.apply(was.set, report, [v]); } });
    }
    report.writeReport = function (file, ...rest) {
      if (typeof file === "string" && !/^(stdout|stderr)$/.test(file)) {
        if (!report.directory) written("writeReport", file);
        place(report.directory, file);
      } else place(report.directory, report.filename);
      return Reflect.apply(writeReport, report, [file, ...rest]);
    };
  }
  const { enableCompileCache } = Module;
  if (enableCompileCache) Module.enableCompileCache = function (options) {
    const folder = options !== null && typeof options === "object" ? options.directory : options;
    // It only makes things faster, so Node never throws here either.
    if (typeof folder === "string" && !mayChange(folder, true)) return { status: Module.constants.compileCacheStatus.FAILED, message: refusal("enableCompileCache", folder).message };
    return Reflect.apply(enableCompileCache, this, [options]);
  };
  let wasi;
  {
    // Loading it says it's experimental, which the app didn't ask to hear.
    const warn = process.emitWarning;
    try {
      process.emitWarning = () => {};
      wasi = require("wasi");
    } catch {} finally { process.emitWarning = warn; }
  }
  if (wasi && wasi.WASI) {
    // WebAssembly given a folder outside the copy may read there. What changes something is refused.
    const CHANGE = /^(path_(create_directory|filestat_set_times|link|remove_directory|rename|symlink|unlink_file)|fd_(allocate|filestat_set_size|filestat_set_times))$/;
    const [EACCES, CREATES, WRITES] = [2, 1 | 8, 64n];
    wasi.WASI = class WASI extends wasi.WASI {
      constructor(options) {
        super(options);
        const folders = Object.values((options && options.preopens) || {}).map(String);
        const out = folders.filter((f) => !mayChange(f, true));
        if (!out.length) return;
        // The folders it was given are 3, 4 and so on. What's opened in one that's fine isn't followed.
        const ours = new Set(folders.flatMap((f, i) => (out.includes(f) ? [] : [i + 3])));
        const no = () => { note("blocked", out[0]); return EACCES; };
        for (const name of Object.keys(this.wasiImport)) {
          const was = this.wasiImport[name];
          if (name === "fd_renumber") this.wasiImport[name] = no;
          else if (name === "path_open") this.wasiImport[name] = (...args) => (!ours.has(args[0]) && (args[4] & CREATES || BigInt(args[5]) & WRITES) ? no() : was(...args));
          else if (CHANGE.test(name)) this.wasiImport[name] = (...args) => (ours.has(args[0]) && (!/^path_(link|rename)$/.test(name) || ours.has(args[name === "path_link" ? 4 : 3])) ? was(...args) : no());
        }
      }
    };
  }

  // Names of other machines: asking for one tells whoever answers, and the answer can't be used anyway.
  const dns = require("dns");
  const machine = os.hostname().toLowerCase();
  const isHere = (host) => !host || net.isIP(String(host)) !== 0 || /^localhost\.?$/i.test(host) || String(host).toLowerCase() === machine;
  const noName = (host, syscall, code) => {
    note("refused", host + " (a DNS lookup)");
    return Object.assign(new Error(syscall + " " + code + " " + host + " (Sentinly's copy of the app can't look up other machines)"), { code, syscall, hostname: host });
  };
  const noAnswer = (target, name, syscall, code, here) => {
    const was = target[name];
    if (typeof was !== "function") return;
    const promises = target === dns.promises || target === dns.promises.Resolver.prototype;
    Object.defineProperty(target, name, { configurable: true, writable: true, enumerable: true, value: function (...args) {
      const host = String(args[0] ?? "");
      // Every name under localhost is this machine. Some systems would ask a server about it.
      if (here && /\.localhost\.?$/i.test(host)) args[0] = "localhost";
      if (here && isHere(args[0])) return Reflect.apply(was, this, args);
      const err = noName(host, syscall, code);
      if (promises) return Promise.reject(err);
      const callback = args.findLast((a) => typeof a === "function");
      if (!callback) throw err;
      process.nextTick(callback, err);
      return {};
    } });
  };
  for (const target of [dns, dns.promises]) {
    noAnswer(target, "lookup", "getaddrinfo", "ENOTFOUND", true);
    const { lookupService } = target;
    target.lookupService = function (...args) {
      if (/^(127\.|::1$|::ffff:127\.)/.test(String(args[0]))) return Reflect.apply(lookupService, this, args);
      const err = noName(String(args[0]), "getnameinfo", "ENOTFOUND");
      const callback = args[2];
      if (target === dns.promises) return Promise.reject(err);
      if (typeof callback !== "function") throw err;
      process.nextTick(callback, err);
      return {};
    };
  }
  for (const target of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
    for (const name of [...Object.getOwnPropertyNames(target)].filter((n) => /^(resolve\w*|reverse)$/.test(n))) noAnswer(target, name, "query" + name.replace(/^resolve/, "") , "ECONNREFUSED", false);
  }

  // Stopping programs: only the copy's own.
  const started = path.join(control, "started");
  try { mkdirSync(started, { recursive: true }); } catch {}
  const isOurProcess = (pid) => {
    const known = (p) => p === process.pid || fs.existsSync(path.join(control, "guarded", String(p))) || fs.existsSync(path.join(started, String(p)));
    if (pid === -1) return false;
    if (pid === 0 || known(Math.abs(pid))) return true;
    if (process.platform === "win32") return false;
    // A program that one of ours started, or that's in the same group.
    let all;
    const about = (p) => {
      if (process.platform === "linux") {
        try {
          const stat = readFileSync("/proc/" + p + "/stat", "utf8");
          const [, parent, group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
          return { parent: Number(parent), group: Number(group) };
        } catch { return undefined; }
      }
      all = all || new Map([...String(spawnSync("/bin/ps", ["-axo", "pid=,ppid=,pgid="], { encoding: "utf8" }).stdout || "").matchAll(/^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/gm)].map((m) => [Number(m[1]), { parent: Number(m[2]), group: Number(m[3]) }]));
      return all.get(p);
    };
    const mine = about(process.pid)?.group;
    if (pid < 0) return mine === -pid;
    for (let at = pid, n = 0; at > 1 && n < 100; at = about(at)?.parent ?? 0, n++) if (known(at) || (mine && about(at)?.group === mine)) return true;
    return false;
  };
  const EPERM = typeof binding === "function" ? Reflect.apply(binding, process, ["uv"]).UV_EPERM : -1;
  const { _kill, _debugProcess } = process;
  if (typeof _kill === "function") process._kill = function (pid, signal) {
    // Whether it's there may be asked of any.
    if (signal !== 0 && Reflect.apply(_kill, process, [pid, 0]) === 0 && !isOurProcess(Number(pid))) {
      note("blocked", "process " + pid + ", which the copy didn't start");
      return EPERM;
    }
    return Reflect.apply(_kill, process, [pid, signal]);
  };
  if (typeof _debugProcess === "function") process._debugProcess = function (pid) {
    if (!isOurProcess(Number(pid))) throw forbidden("process " + pid + ", which the copy didn't start");
    return Reflect.apply(_debugProcess, process, [pid]);
  };

  // Processes and workers it starts: with the guard, whatever environment they're given.
  const option = "--require " + JSON.stringify(__filename.split(path.sep).join("/"));
  // Node's options for files it writes before any guard is there, and the settings that do the same.
  const WRITES = /^--(redirect-warnings|report-dir(ectory)?|report-filename|diagnostic-dir|(cpu|heap)-prof-(dir|name)|trace-event-file-pattern|tls-keylog|localstorage-file|test-reporter-destination|test-rerun-failures|logfile|redirect-code-traces-to|trace-turbo-(path|file-prefix|cfg-file)|turbo-profiling-output|perf-(basic-)?prof-path|gc-fake-mmap|dump-wasm-module-path|dump-builtins-hashes-to-file|map-counters|embedded-src|startup-(blob|src)|static-roots-src|trace-ignition-dispatches-output-file)$/;
  // These write in the folder it's started in, whatever else they're given.
  const WRITES_HERE = /^--(cpu-prof|heap-prof|prof|prof-cpp|ll-prof|perf-(basic-)?prof(-only-functions)?|log(-(?!colou?r$)[\w-]+)?|heapsnapshot-signal|heapsnapshot-near-heap-limit|heap-snapshot-on-(oom|gc)|report-on-\w+|report-uncaught-exception|trace-event-categories|trace-events-enabled|build-snapshot(-config)?|trace-turbo|redirect-code-traces|experimental-wasm-pgo-to-file|dump-wasm-module|gdbjit-dump)$/;
  const WRITES_SETTING = /^(NODE_V8_COVERAGE|NODE_REDIRECT_WARNINGS|NODE_COMPILE_CACHE)$/i;
  /** The first of Node's options that would write outside the copy, or show the app Node's own insides. */
  const badOption = (words, folders) => {
    let into;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      const before = i > 0 ? words[i - 1].text : "";
      if (w.text === "--") return undefined;
      // The app's own file, and what follows is for it. After an option it may be what that's given.
      if (!/^-/.test(w.text)) { if (i > 0 && /^-[^=]*$/.test(before)) continue; return undefined; }
      const at = w.text.indexOf("=");
      // V8 takes its own with one dash too.
      const name = (at === -1 ? w.text : w.text.slice(0, at)).replace(/_/g, "-").replace(/^-(?=[a-z][\w-]{2})/i, "--");
      const value = at === -1 ? words[i + 1] : { ...w, text: w.text.slice(at + 1), ...(w.glob === undefined ? {} : { glob: w.glob - at - 1 }) };
      if (name === "--expose-internals") return w.text;
      const here = () => leads({ text: ".", known: true }, folders, true) === "in";
      if (WRITES_HERE.test(name) && !here()) return w.text;
      const whole = w.text + (at === -1 && value ? " " + value.text : "");
      if (/^--(experimental-sea-config|build-sea)$/.test(name)) {
        // The file that says where the program goes. One that can't be read yet could say anything.
        for (const f of folders || ["."]) {
          let output;
          try { output = JSON.parse(readFileSync(from(f, value.text), "utf8")).output; } catch { return whole; }
          if (typeof output === "string" && leads({ text: output, known: true }, folders, true) !== "in") return whole + " (" + output + ")";
        }
      }
      if (/^--(experimental-config-file|experimental-default-config-file|env-file|env-file-if-exists)$/.test(name)) {
        // Settings in a file: read, when it names one of these.
        const file = name === "--experimental-default-config-file" ? "node.config.json" : value ? value.text : "";
        for (const f of folders || ["."]) {
          let text = "";
          try { text = readFileSync(from(f, file), "utf8"); } catch {}
          if (/^env/.test(name.slice(2)) ? /^\s*(export\s+)?(NODE_V8_COVERAGE|NODE_REDIRECT_WARNINGS|NODE_COMPILE_CACHE)\s*=/m.test(text) : [...text.matchAll(/"([\w-]+)"\s*:/g)].some((m) => WRITES.test("--" + m[1]) || m[1] === "expose-internals" || (WRITES_HERE.test("--" + m[1]) && !here()))) return whole;
        }
      }
      // Only read, unless it's being made.
      const makes = name === "--snapshot-blob" && words.some((x) => /^--?build[-_]snapshot([-_]config)?(=|$)/.test(x.text));
      if (!(makes || WRITES.test(name)) || !value) continue;
      if (/^(stdout|stderr)$/.test(value.text)) continue;
      // A name goes in the folder given beside it.
      const beside = /-(filename|name)$/.test(name) && into && into.known ? (folders || ["."]).map((f) => from(f, into.text)) : folders;
      if (leads(value, folders, true) !== "in" || leads(value, beside, true) !== "in") return whole;
      if (/-dir(ectory)?$/.test(name)) into = value;
    }
    return undefined;
  };
  const optionsOf = (value) => [...value.matchAll(/(?:"(?:\\.|[^"\\])*"|[^\s"])+/g)].map(([w]) => ({ text: w.replace(/"((?:\\.|[^"\\])*)"/g, (_, t) => t.replace(/\\(.)/g, "$1")), known: true }));
  /** Without what would write outside the copy: the app goes on, as if it hadn't asked. */
  const cleanOptions = (value, cwd) => {
    const rest = String(value ?? "").replace(option, "").trim();
    const bad = rest && badOption(optionsOf(rest), [asPath(cwd || ".")]);
    if (bad) note("blocked", bad);
    return bad ? "" : rest;
  };
  const withGuard = (value, cwd) => { const rest = cleanOptions(value, cwd); return option + (rest ? " " + rest : ""); };
  const cleanEnv = (env, cwd) => {
    for (const name of Object.keys(env)) {
      if (!WRITES_SETTING.test(name) || !env[name] || mayChange(from(path.resolve(asPath(cwd || ".")), String(env[name])), true)) continue;
      note("blocked", name + "=" + env[name]);
      delete env[name];
    }
    return env;
  };
  const guardedEnv = (env, cwd) => {
    const out = cleanEnv({ ...(env || process.env) }, cwd);
    const name = process.platform === "win32" ? Object.keys(out).find((k) => k.toUpperCase() === "NODE_OPTIONS") || "NODE_OPTIONS" : "NODE_OPTIONS";
    out[name] = withGuard(out[name], cwd);
    return out;
  };
  const RUNTIME = new RegExp(__RUNTIME__, "i");
  const SKIPS = new RegExp(__SKIPS__, "i");
  const INSTALLS = new RegExp(__INSTALLS__, "i");
  const readShell = __SHELL__;
  const WINDOWS = process.platform === "win32";
  const stop = (what) => {
    note("blocked", what);
    throw new Error("Sentinly's copy of the app can't start " + what);
  };
  // A command that would change something outside the copy. It fails, as it would without permission.
  const refuse = (word) => Object.assign(refusal("open", word), { command: true });
  const unwatched = (what) => note("unwatched", what);
  const nameOf = (file) => path.basename(WINDOWS ? file : file.replace(/\\/g, "/")).replace(/^@/, "").replace(/\.(exe|cmd|bat)$/i, "");

  // These only print or look, whatever they're given, or change nothing but the shell itself.
  const LOOKS = /^(which|where|whereis|uname|ldd|getconf|sw_vers|ps|pgrep|cat|echo|echo\.|printf|ls|dir|type|grep|egrep|fgrep|head|tail|wc|cut|tr|pwd|dirname|basename|printenv|seq|true|false|:|test|\[|\[\[|exit|return|break|continue|shift|export|set|setlocal|endlocal|unset|local|declare|typeset|readonly|read|umask|ulimit|hash|sleep|wait|rem|title|ver|cls|chcp)$/i;
  // These change files, and only the ones they're given.
  const FILES = /^(mkdir|md|cp|copy|xcopy|mv|move|ren|rename|rm|del|erase|rmdir|rd|unlink|touch|ln|mklink|tee|truncate|chmod)$/i;
  const SHELLS = /^(sh|bash|zsh|dash|ksh|cmd|powershell|pwsh)$/i;

  // What a wildcard stands for right now, and maybe a little more than that. Undefined when it's too much to say.
  const matches = (folder, pattern) => {
    let at = [folder];
    const inside = (dir, names, left) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (left.n-- <= 0) return;
        names.push(dir + "/" + e.name);
        if (e.isDirectory()) inside(dir + "/" + e.name, names, left);
      }
    };
    for (const part of pattern.split(WINDOWS ? /[\\/]+/ : /\/+/)) {
      const wild = /[*?[]/.test(part);
      // Up to the first [, whose end isn't looked for.
      const re = wild && new RegExp("^" + part.replace(/\[[\s\S]*$/, "*").replace(/[\\^$.|+(){}\]]/g, "\\$&").replace(/\*+/g, "[\\s\\S]*").replace(/\?/g, "[\\s\\S]") + "$", WINDOWS ? "i" : "");
      const left = { n: 5000 };
      const next = [];
      for (const dir of at) {
        if (!wild) { next.push(dir + "/" + part); continue; }
        try {
          if (part === "**") { next.push(dir); inside(dir, next, left); }
          else for (const name of readdirSync(dir)) if (re.test(name)) next.push(dir + "/" + name);
        } catch {}
      }
      if (left.n <= 0 || next.length > 5000) return undefined;
      at = next;
    }
    return at.filter((p) => there(p));
  };

  // A word with a wildcard: the folder it starts from, and the rest.
  const split = (w) => {
    const dir = w.text.slice(0, w.glob).replace(/[^\\/]*$/, "");
    return [dir || ".", w.text.slice(dir.length)];
  };

  // Where a word of a command leads: "in" the copy (or the temp folder), "out" of it, or "unsure".
  // The folders are all the ones the shell may be in by then, or undefined when that can't be told.
  const leads = (w, folders, follow) => {
    if (/^(\/dev\/(null|zero|stdin|stdout|stderr|tty|fd\/\d+)|nul|con)$/i.test(w.text) || w.text === "") return "in";
    if (/^\/dev\//.test(w.text)) return "out";
    if (!w.known) {
      // {a,b} stands for each of them.
      const some = /^[^{}]*\{[^{}]*\}/.test(w.text) && !/[$\x60~]/.test(w.text) && (/^([^{}]*)\{([^{}]*,[^{}]*)\}([\s\S]*)$/.exec(w.text) || undefined);
      for (const one of some ? some[2].split(",") : []) {
        const text = some[1] + one + some[3];
        const glob = text.search(/[*?[]/);
        if (leads({ ...w, text, known: !text.includes("{"), glob: glob === -1 ? undefined : glob }, folders, follow) === "out") return "out";
      }
      return "unsure";
    }
    const [text, pattern] = w.glob === undefined ? [w.text] : split(w);
    if (!folders && !path.isAbsolute(text)) return "unsure";
    const all = folders || ["."];
    if (pattern !== undefined) {
      const names = all.map((f) => matches(from(f, text), pattern));
      if (names.some((list) => list && list.some((p) => !mayChange(p, follow, false)))) return "out";
      if (/[\\/]/.test(pattern) || names.includes(undefined)) return "unsure";
      follow = true;
    }
    // Once a link that leads out was moved, a name that isn't there yet may be it, or be inside it.
    if ((follow || /[\\/]/.test(text)) && sets.links && all.some((f) => !there(from(f, text)))) return "out";
    return all.every((f) => mayChange(from(f, text), follow, false)) ? "in" : "out";
  };

  // Whether it's a link that leads out of the copy, or a folder with one in it.
  const holdsLink = (at, left = { n: 5000 }) => {
    let stat;
    try { stat = lstatSync(at); } catch { return false; }
    if (stat.isSymbolicLink()) return !mayChange(at, true, false);
    if (!stat.isDirectory()) return false;
    if ((left.n -= 1) < 0) return true;
    try { return fs.readdirSync(at, { withFileTypes: true }).some((e) => (e.isDirectory() || e.isSymbolicLink()) && holdsLink(path.join(at, e.name), left)); } catch { return true; }
  };
  // cp writes to what's in the folder it copies to, and through the links in there.
  const copiesTo = (name, to, given, folders, recursive) => {
    if (!to.known || to.glob !== undefined || !folders) return;
    const o = { recursive, dereference: true };
    const sources = (w, f) => (!w.known ? [] : w.glob === undefined ? [from(f, w.text)] : matches(from(f, split(w)[0]), split(w)[1]) || []);
    for (const f of folders) {
      const dest = from(f, to.text);
      for (const w of given) {
        if (w === to) continue;
        // Not known, or made by the same line: then it may be any of the links in there that it writes to.
        // One that's in another folder the shell may be in is meant from there.
        if (!folders.some((other) => sources(w, other).some((src) => there(src)))) {
          let names = [];
          try { names = readdirSync(dest); } catch {}
          if (w.known && names.some((n) => !mayChange(path.join(dest, n), true, false))) throw refuse(to.text);
          if (recursive && holdsLink(dest)) unwatched(name);
        }
        for (const src of sources(w, f)) {
          const named = path.join(dest, path.basename(path.resolve(src)));
          if (!there(src) && there(named) && !mayChange(named, true, false)) throw refuse(named);
          let folder;
          try { folder = statSync(src).isDirectory(); } catch { continue; }
          // As src/. and on a Mac src/ do, what's in a folder may go straight into the other one.
          const out = copiesOut(src, named, o, false) ?? (folder ? copiesOut(src, dest, o, false) : undefined);
          if (out !== undefined) throw refuse(out);
        }
      }
    }
  };
  const checkFiles = (name, rest, folders, windows) => {
    const given = [];
    // cp -s and cp -l make links: a write to one changes what it leads to, so that counts too.
    const cp = /^cp$/i.test(name);
    const links = cp && rest.some((w) => /^(-(?!-)\w*[sl]|--(sy|li))/.test(w.text));
    // cp copies a link as a link when asked to, or when it copies folders.
    const keepsLinks = cp && rest.some((w) => /^(-(?!-)\w*[adPRr]|--(ar|no-d|pr|rec))/.test(w.text));
    // One of its options may be in here.
    if (cp && rest.some((w) => !w.known && /^[$\x60]/.test(w.text) && !w.quoted)) unwatched(name);
    let [flags, all] = [true, links || !/^(cp|copy|xcopy)$/i.test(name)];
    for (const w of rest) {
      if (flags && w.text === "--") flags = false;
      else if (flags && (/^-./.test(w.text) || (windows && /^\/[a-z?-]+(:\S*)?$/i.test(w.text)))) {
        // cp -t /somewhere a b
        if (/^(-\w*t|--target)/.test(w.text)) all = true;
        const at = w.text.search(/=|[\\/~]|\.\./);
        if (at > 0 && w.text[0] === "-") given.push({ ...w, text: w.text.slice(at).replace(/^=/, "") });
      } else given.push(w);
    }
    // What a copy is made from is only read. Removing or moving a link leaves what it leads to alone.
    const stays = /^(rm|del|erase|rmdir|rd|unlink|mv|move|ren|rename)$/i.test(name);
    const last = given[given.length - 1];
    const found = (all ? given : given.slice(-1)).flatMap((w) => [[w, leads(w, folders, !stays)], ...(w === last && /^(mv|move)$/i.test(name) ? [[w, leads(w, folders, true)]] : [])]);
    // What a new link leads to is read from the folder the link is in, not from the one the shell is in.
    const into = rest.flatMap((w, i) => (/^(-\w*t|--target-directory)$/.test(rest[i - 1]?.text || "") ? [w] : /^(-\w*?t|--target-directory=)[^=]/.test(w.text) ? [{ ...w, text: w.text.replace(/^(-\w*?t|--target-directory=)/, "") }] : []))[0];
    if (/^(ln|mklink)$/i.test(name) || links) {
      const made = /^mklink$/i.test(name) ? given[0] : into || last;
      const near = folders && made && made.known && made.glob === undefined ? folders.flatMap((f) => [path.resolve(f, made.text), path.dirname(path.resolve(f, made.text))]) : undefined;
      for (const w of given) if (w !== made && w.text !== made?.text && !path.isAbsolute(w.text)) found.push([w, leads(w, near, true)]);
    }
    if (/^chmod$/i.test(name) && folders && rest.some((w) => /^-(?!-)\w*L/.test(w.text)) && given.some((w) => folders.some((f) => holdsLink(from(f, w.text))))) throw refuse(last.text);
    const out = found.find(([, where]) => where === "out");
    if (out) throw refuse(out[0].text);
    if (/^(cp|copy|xcopy)$/i.test(name) && given.length) copiesTo(name, into || last, given, folders, /^xcopy$/i.test(name) || rest.some((w) => /^(-(?!-)\w*[aRr]|--(ar|rec))/.test(w.text)));
    if (found.some(([, where]) => where === "unsure")) unwatched(name);
    // Moved or copied, a link that leads out gets a name nobody can look up before the line runs.
    if (keepsLinks || /^(mv|move)$/i.test(name)) for (const w of given) {
      // With a wildcard, the folder it looks in.
      const at = w.glob === undefined ? w.text : w.text.slice(0, w.glob).replace(/[^\\/]*$/, "");
      if (w.known && folders && folders.some((f) => holdsLink(from(f, at)))) sets.links = true;
    }
  };

  // Which of git's and the package managers' own commands it is, past the options that take a value.
  const subcommand = (rest, takesValue) => {
    for (let i = 0; i < rest.length; i++) {
      if (takesValue.test(rest[i].text)) i++;
      else if (!/^-/.test(rest[i].text)) return i;
    }
    return -1;
  };
  const checkGit = (rest) => {
    const at = subcommand(rest, /^(-C|-c|--git-dir|--work-tree|--namespace|--config-env|--exec-path)$/);
    if (at === -1 && rest.every((w) => /^(-v|--version|-h|--help)$/.test(w.text))) return;
    const sub = at === -1 ? "" : rest[at].text;
    // A setting given with -c can run a program of its own, and --output writes a file.
    const plain = rest.every((w, i) => w.known && !(i < at && /^(-c|--config-env|--exec-path)/.test(w.text)) && !/^--(output|ext-diff|textconv)/.test(w.text));
    if (!plain || !/^(rev-parse|log|status|describe)$/.test(sub)) unwatched(/^[a-z-]+$/.test(sub) ? "git " + sub : "git");
  };
  const checkPackages = (name, rest) => {
    const at = subcommand(rest, /^(--prefix|-C|--dir|--cwd|--filter|-F|-w|--workspace)$/);
    const sub = at === -1 ? "" : rest[at].text;
    if (/^(npx|pnpx)$/i.test(name) || (at !== -1 && /^(run|run-script|start|test|exec)$/.test(sub))) return;
    // Plain yarn installs too.
    const changes = at === -1 ? /^yarn/i.test(name) && !rest.some((w) => /^(-v|--version)$/.test(w.text)) : !rest[at].known || INSTALLS.test(sub) || /^(publish|unpublish|version|pkg|init|create|patch|global|enable|disable|prepare|use|audit|cache|store|set|login|logout)$/.test(sub) || (sub === "config" && !/^(get|list|ls)$/.test(rest[at + 1]?.text || ""));
    if (changes) unwatched(/^[a-z-]+$/.test(sub) ? name + " " + sub : name);
  };

  const checkNode = (rest, env, folders) => {
    const bad = badOption(rest, folders);
    if (bad) throw refuse(bad);
    // node --run starts a script of package.json's by itself, where no guard reads it.
    const at = rest.findIndex((w) => /^--run(=|$)/.test(w.text));
    if (at === -1 || rest.slice(0, at).some((w, i) => !/^-/.test(w.text) && !/^-[^=]*$/.test(i ? rest[i - 1].text : ""))) return;
    const script = /=/.test(rest[at].text) ? rest[at].text.slice(6) : rest[at + 1] && rest[at + 1].text;
    for (const f of folders || []) {
      for (let dir = path.resolve(f); ; dir = path.dirname(dir)) {
        let scripts;
        try { scripts = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")).scripts || {}; } catch {}
        if (scripts) {
          if (typeof scripts[script] === "string") checkShell(scripts[script], env, [dir], WINDOWS);
          break;
        }
        if (path.dirname(dir) === dir) break;
      }
    }
  };

  // Tools start these all the time, in a way that changes nothing. Any other way is written down.
  const looksOnly = (name, args, folders) => {
    const words = args.map((w) => w.text);
    if (/^openssl$/i.test(name)) return words[0] === "version";
    if (/^ldconfig$/i.test(name)) return words.every((a) => /^-[pNXv]*p[NXv]*$/.test(a)) && words.length > 0;
    if (/^reg$/i.test(name)) return /^query$/i.test(words[0] || "");
    if (/^sysctl$/i.test(name)) return !words.some((a) => /^-\w*[wpf]|=/.test(a));
    if (/^taskkill$/i.test(name)) return words.some((a) => /^[/-]pid$/i.test(a)) && !words.some((a) => /^[/-](im|fi)$/i.test(a));
    if (/^sass$/i.test(name)) return words.includes("--embedded");
    if (/^esbuild$/i.test(name)) return args.every((w) => { const m = /^--(?:outfile|outdir|metafile|mangle-cache)=(.*)$/.exec(w.text); return !m || leads({ ...w, text: m[1] }, folders, true) === "in"; });
    return false;
  };
  // A command written in JavaScript, like the ones packages bring: Node.js runs it, with the guard.
  const isNodes = (file, env, folders) => {
    const dirs = /[\\/]/.test(file) ? folders || [] : String(env[Object.keys(env).find((k) => (WINDOWS ? k.toUpperCase() : k) === "PATH")] || "").split(path.delimiter);
    for (const dir of dirs) for (const ext of WINDOWS ? [".exe", ".cmd", ".bat", ""] : [""]) {
      const at = path.resolve(dir || ".", file + ext);
      if (!there(at)) continue;
      const start = Buffer.alloc(2048);
      try {
        const fd = fs.openSync(at, "r");
        try { fs.readSync(fd, start, 0, start.length, 0); } finally { fs.closeSync(fd); }
      } catch { continue; }
      const text = start.toString("latin1");
      if (/^#![^\n]*\bnode\b/.test(text)) return true;
      // The small script a package manager puts in .bin, which starts Node.js.
      return /[\\/]\.bin[\\/]/.test(at) && /^(#!\/bin\/sh|@)/i.test(text) && /(^|[\s"=/\\])node(\.exe)?["\s]/.test(text);
    }
    return false;
  };

  // A line that sets HOME decides where a plain cd goes, and one that sets CDPATH where cd name does.
  // Once either is set, by any command and for any shell the line starts, that can't be told.
  let sets = { HOME: false, CDPATH: false, links: false, physical: false };
  const notice = (text) => {
    for (const name of ["HOME", "CDPATH"]) if (new RegExp("(^|[^\\w$" + "{])" + name + "(?!\\w)|\\{" + name + ":?=").test(text)) sets[name] = true;
  };
  const checkShell = (text, env, folders, windows) => {
    if (RUNTIME.test(text) || SKIPS.test(text)) stop(text.slice(0, 120));
    if (!windows) notice(text);
    // The shell sets PWD itself, to the folder it's in.
    const vars = windows ? Object.fromEntries(Object.entries(env).map(([k, v]) => [k.toUpperCase(), v])) : { ...env, OLDPWD: undefined, PWD: folders && folders.length === 1 && !/cd|pushd|popd/.test(text) ? folders[0] : undefined };
    const outer = [];
    for (const { words, writes, scope } of readShell(text, vars, windows)) {
      if (scope === "in") outer.push(folders);
      else if (scope === "out") folders = outer.pop();
      else {
        // The shell writes these itself. One that can't be told from here isn't tried.
        for (const w of writes) if (leads(w, folders, true) !== "in") throw refuse(w.text);
        folders = checkCommand(words, env, folders, windows);
      }
    }
    return folders;
  };
  const checkShellProgram = (name, rest, env, folders) => {
    const texts = rest.map((w) => w.text);
    const line = texts.join(" ");
    if (RUNTIME.test(line) || SKIPS.test(line)) stop(line.slice(0, 120));
    if (/^(powershell|pwsh)$/i.test(name)) return unwatched(name);
    if (/^cmd$/i.test(name)) {
      // Windows gets it all as one line, so "/d /s /c" may be one word, and /c may touch what follows.
      const given = /^\s*(?:\/(?![ck])[a-z?](?::\w+)?\s*)*\/[ck]\s*([\s\S]*)$/i.exec(line);
      if (!given || rest.some((w) => !w.known)) return unwatched(name);
      return void checkShell(given[1].replace(/^\s*"([\s\S]*)"\s*$/, "$1"), env, folders, true);
    }
    const at = texts.findIndex((a) => /^-[a-z]*c$/i.test(a));
    if (at === -1) {
      // A script in a file, or whatever is sent to it.
      const script = texts.find((a) => !/^[-+]/.test(a));
      if (!managed && !texts.includes("--version")) unwatched(script ? path.basename(script) : name);
      return;
    }
    const given = rest.slice(at + 1).find((w) => !/^-/.test(w.text));
    if (given && !given.known) return unwatched(name);
    if (given) checkShell(given.text, env, folders, false);
  };

  // One command, wherever it was given. Says which folders the shell may be in after it.
  const checkCommand = (words, env, folders, windows) => {
    // Put together from pieces, they're only whole here: HO"ME"=/x, or unset \${X}OPTIONS.
    if (!windows && words.some((w) => /^(HOME|CDPATH)\+?=/.test(w.text))) notice(words.map((w) => w.text).join(" "));
    if (words.length && words[0].known && /^(export|unset|set|setx|read|local|declare|typeset|readonly|printf|mapfile|readarray|getopts)$/i.test(nameOf(words[0].text))) {
      const line = words.map((w) => w.text).join(" ");
      if (SKIPS.test(line)) stop(line.slice(0, 120));
      if (!windows) notice(line);
      if (/^set\s(.*\s)?(-\w*P|-o\s+physical)/.test(line)) sets.physical = true;
      // What it sets can't be told when the name can't: it could be the setting that loads this guard.
      const names = /^printf$/i.test(nameOf(words[0].text)) ? words.slice(1).filter((w, i, all) => i > 0 && all[i - 1].text === "-v") : words.slice(1);
      const end = names.findIndex((w) => w.text === "--" && /^set$/i.test(words[0].text));
      if ((end === -1 ? names : names.slice(0, end)).some((w) => !w.known && !/^[A-Za-z_]\w*\+?=/.test(w.text))) {
        unwatched(nameOf(words[0].text));
        sets.HOME = sets.CDPATH = true;
      }
    }
    // Node's settings for files it writes itself, in front of the command or given to one like env.
    for (const w of words) {
      const m = /^"?(NODE_V8_COVERAGE|NODE_REDIRECT_WARNINGS|NODE_COMPILE_CACHE)\+?=(.*)$/i.exec(w.text);
      if (m && leads({ ...w, text: m[2], glob: undefined }, folders, true) !== "in") throw refuse(w.text);
    }
    while (words.length && /^[A-Za-z_]\w*\+?=/.test(words[0].text)) words = words.slice(1);
    if (!words.length) return folders;
    const [first, ...rest] = words;
    if (!first.known) {
      unwatched(/^\$\{?\w+\}?$/.test(first.text) ? first.text : "a command its shell puts together");
      return folders;
    }
    const name = nameOf(first.text);
    if (/^(bun|bunx|deno)$/i.test(name)) stop(name);
    if (/^(exec|command|builtin|time|nohup|env|call)$/i.test(name)) {
      if (/^env$/i.test(name)) { const line = "env " + rest.map((w) => w.text).join(" "); if (SKIPS.test(line)) stop(line.slice(0, 120)); }
      if (!/^-/.test(rest[0]?.text || "")) return checkCommand(rest, env, folders, windows);
      if (!/^-v$/i.test(rest[0].text)) unwatched(name);
      return folders;
    }
    if (/^(cd|chdir|pushd|popd)$/i.test(name)) {
      const to = rest.find((w) => !/^(-.+|\/d)$/i.test(w.text));
      if (/^popd$/i.test(name) || !folders || (to ? !to.known || to.glob !== undefined || to.text === "-" : !windows && !env.HOME)) return undefined;
      const place = to && to.text;
      if (!windows && (to ? (sets.CDPATH || env.CDPATH) && !path.isAbsolute(place) && !/^\.\.?(\/|$)/.test(place) : sets.HOME)) return undefined;
      // It may fail, or not be reached, so the folder it was in still counts.
      const physical = sets.physical || rest.some((w) => /^-\w*P/.test(w.text));
      const after = [...new Set([...folders, ...folders.flatMap((f) => (to ? [path.resolve(f, to.text), ...(physical ? [realOf(from(f, to.text))] : [])] : windows ? [f] : [env.HOME]))])];
      return after.length > 64 ? undefined : after;
    }
    if (/^(eval|trap)$/i.test(name)) {
      const code = /^eval$/i.test(name) ? rest : rest.slice(0, 1);
      if (code.every((w) => w.known)) return checkShell(code.map((w) => w.text).join(" "), env, folders, windows);
      unwatched("a command its shell puts together");
      return undefined;
    }
    if (/^(source|\.)$/i.test(name)) {
      unwatched(rest[0] ? path.basename(rest[0].text) : name);
      return undefined;
    }
    // A file of the app's own with the name of a well-known program isn't that program.
    const own = /[\\/]/.test(first.text) && (!folders || folders.some((f) => under(realOf(from(f, first.text)), root)));
    // Node takes these from its settings too, wherever the shell has gone by then.
    if (!(LOOKS.test(name) || FILES.test(name)) || own) {
      const setting = Object.keys(env).find((k) => (WINDOWS ? k.toUpperCase() : k) === "NODE_OPTIONS");
      const bad = setting && badOption(optionsOf(String(env[setting]).replace(option, "")), folders);
      if (bad) throw refuse("NODE_OPTIONS=" + bad);
    }
    if (SHELLS.test(name)) checkShellProgram(name, rest, env, folders);
    else if (FILES.test(name) && !own) checkFiles(name, rest, folders, windows);
    else if (/^git$/i.test(name) && !own) checkGit(rest);
    else if (/^(npm|npx|pnpm|pnpx|yarn|yarnpkg|corepack)$/i.test(name)) checkPackages(name, rest);
    else if (/^(node|nodejs)$/i.test(name) || first.text === process.execPath) checkNode(rest, env, folders);
    else if (!(LOOKS.test(name) && !own) && !looksOnly(name, rest, folders) && !isNodes(first.text, env, folders)) unwatched(name);
    return folders;
  };

  const checkProgram = (file, args, env, cwd) => {
    sets = { HOME: false, CDPATH: false, links: false, physical: false };
    const name = nameOf(String(file));
    const list = (args || []).map(String);
    const folder = path.resolve(asPath(cwd || "."));
    // A shell may take the folder it's started in by either name.
    const starts = [...new Set([folder, ...places(asPath(cwd || ".")).map((p) => realOf(p))])];
    if (/^query-engine/i.test(name)) stop("Prisma's separate query engine");
    else if (/^(schema|migration)-engine/i.test(name)) {
      const value = (flag) => { const i = list.findIndex((a) => flag.test(a)); return i === -1 ? undefined : list[i + 1]; };
      const given = value(/^--datasource$/);
      if (given !== undefined) {
        let url = given;
        if (/^\s*\{/.test(given)) url = JSON.parse(given).url;
        if (url !== undefined) checkPrismaUrl(url, folder);
      }
      const schemas = value(/^(-d|--datamodels?)$/);
      for (const f of schemas ? schemas.split(",") : []) if (path.isAbsolute(f) && there(f)?.isFile()) checkPrisma(readFileSync(f, "utf8"), undefined, env, path.dirname(f));
    } else checkCommand([String(file), ...list].map((text) => ({ text, known: true })), env, starts, WINDOWS);
  };
  const checkLine = (text, shell, env, cwd) => {
    const file = typeof shell === "string" ? shell : WINDOWS ? "cmd" : "sh";
    checkProgram(file, [/^cmd$/i.test(nameOf(file)) ? "/c" : "-c", text], env, cwd);
  };
  const spawn = cp.ChildProcess.prototype.spawn;
  cp.ChildProcess.prototype.spawn = function (options) {
    if (options && typeof options === "object") {
      const env = guardedEnv(options.envPairs && Object.fromEntries(options.envPairs.map((e) => [e.slice(0, e.indexOf("=", 1)), e.slice(e.indexOf("=", 1) + 1)])), options.cwd);
      try {
        checkProgram(options.file, (options.args || []).slice(1), env, options.cwd);
      } catch (e) {
        if (!e.command) throw e;
        // In its place, one that says why and fails: the app hears it the way it hears any failure.
        env.SENTINLY_SAYS = e.message;
        Object.assign(options, { file: process.execPath, args: [process.execPath, "-e", "console.error(process.env.SENTINLY_SAYS);process.exitCode=1"], windowsVerbatimArguments: false });
      }
      options.envPairs = Object.entries(env).filter(([, v]) => v !== undefined).map(([k, v]) => k + "=" + v);
    }
    const result = Reflect.apply(spawn, this, arguments);
    if (this.pid) try { writeFileSync(path.join(started, String(this.pid)), ""); } catch {}
    return result;
  };
  const optionsIn = (args, from) => args.findIndex((a, i) => i >= from && a !== null && typeof a === "object" && !Array.isArray(a));
  const withOptions = (args, from, change) => {
    const at = optionsIn(args, from);
    const o = at === -1 ? {} : args[at];
    const out = at === -1 ? args.filter((a) => a !== undefined && a !== null) : [...args];
    out[at === -1 ? out.length : at] = change(o);
    return out;
  };
  for (const name of ["spawnSync", "execFileSync", "execSync"]) {
    const run = cp[name];
    cp[name] = function (...args) {
      return Reflect.apply(run, this, withOptions(args, 1, (o) => {
        const env = guardedEnv(o.env, o.cwd);
        if (name === "execSync" || o.shell) checkLine([args[0], ...(Array.isArray(args[1]) ? args[1] : [])].join(" "), o.shell, env, o.cwd);
        else checkProgram(args[0], Array.isArray(args[1]) ? args[1] : [], env, o.cwd);
        return { ...o, env };
      }));
    };
  }
  if (typeof process.execve === "function") {
    const execve = process.execve;
    process.execve = function (file, args, env) {
      const given = guardedEnv(env);
      checkProgram(file, (args || []).slice(1), given);
      return Reflect.apply(execve, this, [file, args || [], given]);
    };
  }
  const Worker = workers.Worker;
  workers.Worker = class extends Worker {
    constructor(file, options) {
      const o = { ...options };
      if (o.env && typeof o.env === "object") o.env = { ...cleanEnv({ ...o.env }), NODE_OPTIONS: withGuard(o.env.NODE_OPTIONS) };
      else cleanEnv(process.env);
      if (o.execArgv) {
        const bad = badOption(o.execArgv.map((a) => ({ text: String(a), known: true })), ["."]);
        if (bad) throw refuse(bad);
        o.execArgv = ["--require", __filename, ...o.execArgv];
      }
      super(file, o);
    }
  };
  Object.defineProperty(workers.Worker, "name", { value: "Worker" });

  Module.syncBuiltinESMExports();
  // Everything is in place: Sentinly stops a process that never says so.
  if (workers.isMainThread) writeFileSync(path.join(control, "guarded", String(process.pid)), "");
}
`;
