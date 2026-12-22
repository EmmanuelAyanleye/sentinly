// The guard Sentinly loads into every Node process of its throwaway copy (NODE_OPTIONS --require).
// It makes the promise "nothing of yours is touched" hold whatever the app's code does:
// - the copy listens on Sentinly's port and on 127.0.0.1, whatever port and host it asks for;
// - it can only connect to itself: other machines and other local services (a database, a
//   payment node, a mail server) are refused, and each refusal is written down;
// - a SQLite file outside the copy opens as a new, empty one inside it, and the home folder is empty;
// - when Sentinly is gone, even killed, the copy stops by itself.
// It's kept as text because the npm package and the single-file download both write it out
// next to the copy. Plain CommonJS, for any Node the app runs on.

export const GUARD = String.raw`"use strict";
const net = require("net");
const fs = require("fs");
const path = require("path");
const control = process.env.SENTINLY_COPY_CONTROL;
const root = process.env.SENTINLY_COPY_ROOT;
const wanted = Number(process.env.SENTINLY_COPY_PORT);
const owner = Number(process.env.SENTINLY_COPY_OWNER);
if (control && root && wanted && !globalThis.__sentinlyGuard) {
  // The copy's wrapper around a SQLite package asks for this (see wrapPackage).
  globalThis.__sentinlyGuard = { sqlite: (m) => wrapped(m) };
  const note = (kind, what) => {
    try { fs.appendFileSync(path.join(control, kind), what + "\n"); } catch {}
  };
  const portFile = (p) => path.join(control, "ports", String(p));

  // Stop with Sentinly.
  setInterval(() => {
    try { process.kill(owner, 0); } catch (e) { if (e.code === "ESRCH") process.exit(0); }
  }, 1000).unref();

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
  if (!/(npm|npx|pnpm|yarn|corepack|bun)(-cli)?(\.c?js)?$/.test(process.argv[1] || "")) {
    const home = path.join(root, ".sentinly-home");
    try {
      fs.mkdirSync(home, { recursive: true });
      require("os").homedir = () => home;
      process.env.HOME = home;
      if (process.platform === "win32") process.env.USERPROFILE = home;
      require("module").syncBuiltinESMExports();
    } catch {}
  }

  // SQLite files: only inside the copy.
  const inside = (file) => {
    if (file instanceof URL) file = file.href;
    if (typeof file !== "string" || file === "" || file === ":memory:") return file;
    const plain = file.startsWith("file:") ? decodeURIComponent(file.slice(5).replace(/[?#].*$/, "").replace(/^\/\/(localhost)?(?=\/)/, "")) : file;
    if (plain === "" || plain === ":memory:") return file;
    const full = path.resolve(plain);
    let real = full;
    try { real = path.join(fs.realpathSync(path.dirname(full)), path.basename(full)); } catch {}
    if (real === root || real.startsWith(root + path.sep) || full.startsWith(root + path.sep)) return file;
    const moved = path.join(root, ".sentinly-databases", real.replace(/[^A-Za-z0-9.]+/g, "_"));
    fs.mkdirSync(path.dirname(moved), { recursive: true });
    note("moved", file);
    return moved;
  };
  const guarded = (Database) => new Proxy(Database, {
    construct: (T, args, N) => Reflect.construct(T, [inside(args[0]), ...args.slice(1)], N),
    apply: (T, self, args) => Reflect.apply(T, self, [inside(args[0]), ...args.slice(1)]),
  });
  const Module = require("module");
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
  const warn = process.emitWarning;
  try {
    process.emitWarning = () => {};
    const sqlite = load.call(Module, "node:sqlite", module, false);
    sqlite.DatabaseSync = guarded(sqlite.DatabaseSync);
    Module.syncBuiltinESMExports();
  } catch {} finally { process.emitWarning = warn; }
}
`;
