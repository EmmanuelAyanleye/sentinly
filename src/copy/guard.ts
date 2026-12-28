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
// - code that goes after the guard itself gets nowhere: it keeps its own copies of what it relies on,
//   in a JavaScript context of its own, and what it goes by can't be changed from the copy. What it
//   can't hold is native code (a compiled package the app brings): that's written down instead;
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
  /** The temp folders the copy may use. A program it starts can be told another, so they're set here. */
  temps: string[];
  /** The developer's own folders, never written to even when they're in the temp folder. */
  keep: string[];
}

/** The guard's code. The settings are in the file, so a process started with an empty environment has them too. */
export const guardSource = (settings: GuardSettings): string =>
  OUTSIDE.replace("__GUARD__", () => JSON.stringify(insideOf(settings)));

const insideOf = (settings: GuardSettings): string =>
  GUARD.replace("__SETTINGS__", () => JSON.stringify(settings)).replace("__RUNTIME__", () => JSON.stringify(ANOTHER_RUNTIME.source)).replace("__SKIPS__", () => JSON.stringify(SKIPS_GUARD.source)).replace("__INSTALLS__", () => JSON.stringify(INSTALLS.source)).replace("__SHELL__", () => `(${readShell.toString()})`);

// The guard runs in a JavaScript context of its own, where String, Array, Reflect and the rest are its
// own too: an app that changes the ones it has changes nothing here.
const OUTSIDE = String.raw`"use strict";
if (!globalThis.__sentinlyGuard) {
  const vm = require("vm");
  const own = vm.createContext(Object.create(null), { name: "sentinly", codeGeneration: { strings: false, wasm: false } });
  vm.runInContext(__GUARD__, own, { filename: __filename })({ process, Buffer, Object, Error, Promise, Function, TextDecoder, setInterval, globalThis }, require, module, __filename);
}
`;

const GUARD = String.raw`(function (app, require, module, __filename) {
  "use strict";
  // The app can still get to these from a list or an error it's handed, so they're fixed as they are.
  {
    const seen = new Set();
    const fix = (o) => {
      if (o === null || (typeof o !== "object" && typeof o !== "function") || o === globalThis || seen.has(o)) return;
      seen.add(o);
      for (const k of Reflect.ownKeys(o)) { const d = Reflect.getOwnPropertyDescriptor(o, k); fix(d.value); fix(d.get); fix(d.set); }
      fix(Reflect.getPrototypeOf(o));
      Object.freeze(o);
    };
    for (const k of Reflect.ownKeys(globalThis)) fix(Reflect.getOwnPropertyDescriptor(globalThis, k).value);
    for (const o of [[][Symbol.iterator](), new Map()[Symbol.iterator](), new Set()[Symbol.iterator](), ""[Symbol.iterator](), "".matchAll(/x/g), (function* () {})(), (async () => {})]) fix(Reflect.getPrototypeOf(o));
  }

  const settings = __SETTINGS__;
  const { control, root, port: wanted, owner, keep, temps: tempFolders } = settings;
  const { process, Error, Promise } = app;
  const { apply, construct } = Reflect;
  const net = require("net");
  const os = require("os");
  const cp = require("child_process");
  const workers = require("worker_threads");
  const Module = require("module");

  // Node's own functions as they are now, before the app can put others in their place. The app's are "files".
  const files = require("fs");
  const { openSync, writeSync, closeSync, readSync, existsSync, mkdirSync, readdirSync, readlinkSync, lstatSync, constants } = files;
  // The system's own, which also writes out Windows's short names (RUNNER~1).
  const realpathSync = files.realpathSync.native;
  const { spawnSync } = cp;
  const { pid: PID, platform: PLATFORM, execPath: EXEC_PATH, nextTick, exit, kill } = process;
  const { isUint8Array } = require("util").types;
  const { fileURLToPath } = require("url");
  const { isIP, _normalizeArgs } = net;
  const { decode } = app.TextDecoder.prototype;
  const [utf8, latin1] = [new app.TextDecoder("utf-8"), new app.TextDecoder("latin1")];
  const alloc = app.Buffer.alloc;
  const cwd = process.cwd;
  const nodePath = require("path");
  const { resolve, normalize, basename, dirname, isAbsolute, relative, sep, delimiter, toNamespacedPath } = nodePath;
  // From the real folder, whatever process.cwd was made to say.
  const path = {
    basename, dirname, isAbsolute, relative, sep, delimiter,
    resolve: (...parts) => resolve(apply(cwd, process, []), ...parts),
    join: (...parts) => { const all = parts.filter((p) => p !== "").join(sep); return all ? normalize(all) : "."; },
  };
  // Some of Node's own functions ask this one what a path is, after it was looked at here.
  Object.defineProperty(nodePath, "toNamespacedPath", { get: () => toNamespacedPath, set() {}, enumerable: true, configurable: false });
  if (nodePath.posix !== nodePath.win32) for (const p of [nodePath.posix, nodePath.win32]) if (p !== nodePath) { const was = p.toNamespacedPath; Object.defineProperty(p, "toNamespacedPath", { get: () => was, set() {}, enumerable: true, configurable: false }); }

  const readFile = (file, decoder = utf8) => {
    const fd = openSync(file, "r");
    try {
      const parts = [];
      let size = 0;
      for (let n, some; (n = readSync(fd, (some = alloc(65536)), 0, 65536, null)) > 0; size += n) parts.push(new Uint8Array(some.buffer, some.byteOffset, n));
      const all = new Uint8Array(size);
      let at = 0;
      for (const part of parts) { all.set(part, at); at += part.length; }
      return apply(decode, decoder, [all]);
    } finally { closeSync(fd); }
  };
  // What the guard writes itself isn't held to its own rules. Node can run the app's code on the way there
  // (it asks a path for its href), so it's known by a number that's new each time, in place of the file's
  // permissions. Only the call that brings it is let through, for that path, once.
  // All the chance there is in it comes from crypto now, before the app is there: --random-seed makes
  // Math.random the same everywhere, and the app can change what crypto itself goes by later on.
  const drawn = require("crypto").randomFillSync(new Uint32Array(2048));
  let count = 0;
  const another = () => {
    const n = count++;
    return 0x10000000 + ((drawn[n % 1024] ^ drawn[1024 + (Math.floor(n / 1024) % 1024)]) >>> 0) % 0xe0000000;
  };
  // A path as Node hands it on: as it is, or in Windows's long form. Not by path.toNamespacedPath, which the app can lead elsewhere.
  const longOf = (file) => {
    const p = normalize(file);
    return PLATFORM !== "win32" || p.startsWith("\\\\?\\") ? p : p.startsWith("\\\\") ? "\\\\?\\UNC\\" + p.slice(2) : "\\\\?\\" + p;
  };
  let pass;
  let looking = false; // Until something looks, the number would be the permissions.
  const asGuard = (usual, file, f) => {
    if (!looking) return f(usual);
    // The app's code may have been refused something on the way, and that's written down too.
    const outer = pass;
    pass = { number: another(), file, long: longOf(file) };
    try { return f(pass.number); } finally { pass = outer; }
  };
  const isGuards = (mode, file) => {
    if (pass === undefined || mode !== pass.number || (file !== pass.file && file !== pass.long)) return false;
    pass = undefined;
    return true;
  };
  const makeFolder = (folder) => asGuard(0o777, folder, (mode) => mkdirSync(folder, { recursive: true, mode }));
  const writeFile = (file, text, flag) => {
    const fd = asGuard(0o666, file, (mode) => openSync(file, flag || "w", mode));
    try { if (text) writeSync(fd, text); } finally { closeSync(fd); }
  };
  const later = (f, ...args) => apply(nextTick, process, [f, ...args]);
  const failed = (err) => new Promise((_, no) => no(err));
  // What the app is given has to look like its own functions, and lead nowhere in here.
  const given = (f) => Object.setPrototypeOf(f, app.Function.prototype);
  const locked = (on, name, f) => Object.defineProperty(on, name, { value: given(f), writable: false, configurable: false, enumerable: true });
  // Lists and texts are read once: what was looked at is what's used.
  const listOf = (list) => { const out = []; for (let i = 0, n = list.length >>> 0; i < n; i++) out.push(list[i]); return out; };
  const texts = (list) => listOf(list).map(String);
  // A class of Node's the app gets this one for, also when it asks a thing for its constructor.
  const instead = (T, handler) => {
    const P = new Proxy(T, handler);
    try { Object.defineProperty(T.prototype, "constructor", { value: P, writable: true, configurable: true, enumerable: false }); } catch {}
    return P;
  };

  // The copy's wrapper around a SQLite package asks for this (see wrapPackage).
  locked(app.globalThis, "__sentinlyGuard", (m) => wrapped(m));
  const note = (kind, what) => {
    try { writeFile(path.join(control, kind), String(what).replace(/\s*\n\s*/g, " ") + "\n", "a"); } catch {}
  };
  const portFile = (p) => path.join(control, "ports", String(p));

  // Stop with Sentinly.
  app.setInterval(() => {
    try { apply(kill, process, [owner, 0]); } catch (e) { if (e.code === "ESRCH") apply(exit, process, [0]); }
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
    if (PLATFORM === "win32" || !/(^|\/)\.\.(\/|$)/.test(p)) return path.resolve(p);
    let at = path.isAbsolute(p) ? "/" : path.resolve(".");
    for (const part of p.split("/")) at = part === ".." ? path.dirname(realOf(at, left)) : path.join(at, part);
    return at;
  };
  // A path from a folder, as it's written: working it out is left to the two above.
  const from = (folder, p) => (PLATFORM === "win32" || path.isAbsolute(p) ? path.resolve(folder, p) : folder + "/" + p);
  // Node and some programs do take ".." out first, so it's both places then.
  const places = (p) => [...new Set([p, path.resolve(p)])];
  const same = PLATFORM === "win32" ? (p) => p.toLowerCase() : (p) => p;
  const under = (p, dir) => same(p) === same(dir) || same(p).startsWith(same(dir.endsWith(path.sep) ? dir : dir + path.sep));
  const textOf = (p) => (isUint8Array(p) ? apply(decode, utf8, [p]) : p);
  // A path as a text, read once from whatever it was given as. Bytes that aren't text stay bytes, in a copy of their own.
  const asPath = (p) => {
    if (isUint8Array(p)) { const bytes = new Uint8Array(p); const text = textOf(bytes); return text.includes("\ufffd") ? bytes : text; }
    if (p === null || typeof p !== "object") return p;
    // Node takes anything that looks like a URL for one.
    const { href, protocol } = p;
    if (!href || !protocol) return p;
    if (protocol !== "file:") return String(href);
    return fileURLToPath({ href: String(href), protocol: "file:", hostname: String(p.hostname ?? ""), pathname: String(p.pathname) });
  };
  // Files: changed only inside the copy, or in the temp folder.
  const temps = [...new Set(tempFolders.map(realOf))];
  // A package manager installed on this computer may change its own files. Not a script with the same name
  // that the app wrote, or one that was made to load the app's code first.
  const ownOption = "--require " + JSON.stringify(__filename.split(path.sep).join("/"));
  const LOADS = /(^|\s)(-r|--require|--import|--loader|--experimental-loader|--experimental-(default-)?config-file|-[pe]+|--eval|--print|-i|--interactive)(=|\s|$)/;
  const loads = (list) => list.some((a) => LOADS.test(a.replace(/_/g, "-")));
  let managed = (() => {
    const script = String(process.argv[1] || "");
    if (!/(npm|npx|pnpm|yarn|corepack)(-cli)?(\.[cm]?js)?$/.test(script)) return false;
    const at = realOf(script);
    return !under(at, root) && !temps.some((t) => under(at, t)) && process._eval === undefined && !loads([String(process.env.NODE_OPTIONS || "").split(ownOption).join(""), ...texts(process.execArgv)]);
  })();
  // It can still be told to run a file of the app's: npm with init-module, pnpm with .pnpmfile.cjs. From
  // then on it's the app, whatever started it.
  const runs = (file) => {
    if (!managed || typeof file !== "string") return;
    let at = file;
    try { if (/^file:/i.test(at)) at = fileURLToPath(at); } catch { return; }
    // A name that's no path is no file either: npm gives its own code some of those.
    if (!isAbsolute(at) || /\0/.test(at)) return;
    at = realOf(at);
    if (!under(at, root) && !temps.some((t) => under(at, t)) && !/^\/dev\//.test(at)) return;
    managed = false;
    emptyHome();
  };
  // Which of these it is decides what the app may do, so nobody but the guard changes them.
  const [notes, itself] = [realOf(control), realOf(__filename)];

  // Listening: the first server gets Sentinly's port, any other a free one, all on this machine only.
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = given(function (...args) {
    const first = args[0];
    const options = first !== null && typeof first === "object" ? first : undefined;
    const isPort = (v) => v === undefined || v === null || typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v));
    if (options ? options.path !== undefined || options.fd !== undefined || options._handle || options.handle : !isPort(first) && typeof first !== "function") {
      return apply(listen, this, args);
    }
    const callback = args.find((a) => typeof a === "function");
    let port = 0;
    try {
      writeFile(path.join(control, "main"), String(PID), "wx");
      port = wanted;
    } catch {}
    this.once("listening", () => {
      const at = this.address();
      if (at && typeof at === "object") try { writeFile(portFile(at.port), ""); } catch {}
    });
    return apply(listen, this, [{ port, host: "127.0.0.1", ...(options && options.backlog ? { backlog: options.backlog } : {}) }, ...(callback ? [callback] : [])]);
  });

  // Connecting: only to a port this copy listens on.
  const LOCAL = /^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+|0\.0\.0\.0|::)$/i;
  const SERVICES = /pgsql|postgres|mysql|maria|mongo|redis|docker|containerd/i;
  const isCopys = (host, port) => LOCAL.test(host) && existsSync(portFile(Number(port)));
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = given(function (...args) {
    const normal = Array.isArray(args[0]) ? args[0] : _normalizeArgs(args);
    const o = normal[0] || {};
    const [file, asked, port] = [o.path, o.host, o.port];
    let where;
    if (file !== undefined && file !== null) {
      // Tools talk to their own helpers over a socket file. A database's or Docker's isn't one of those.
      if (SERVICES.test(String(file))) where = String(file);
      else normal[0] = Object.create(o, { path: { value: String(file), enumerable: true } });
    } else {
      const host = String(asked || "localhost").replace(/^\[|\]$/g, "");
      const named = /^localhost$/i.test(host);
      // By its address, not by whatever a function of the app's own would say it is.
      if (isCopys(named ? "127.0.0.1" : host, port)) normal[0] = Object.create(o, { host: { value: named ? "127.0.0.1" : host, enumerable: true }, port: { value: Number(port), enumerable: true }, lookup: { value: undefined, enumerable: true } });
      else where = host + ":" + port;
    }
    if (where === undefined) return apply(connect, this, [normal]);
    note("refused", where);
    const err = new Error("connect ECONNREFUSED " + where + " (Sentinly's copy of the app can't reach other services)");
    err.code = "ECONNREFUSED";
    err.syscall = "connect";
    later(() => this.destroy(err));
    return this;
  });
  try {
    const dgram = require("dgram");
    dgram.Socket.prototype.send = given(function (...args) {
      note("refused", "a UDP message");
      const callback = args.find((a) => typeof a === "function");
      if (callback) later(callback, null, 0);
    });
  } catch {}

  // The home folder is an empty one: some apps keep their data there. Package managers need the real one.
  const emptyHome = () => {
    const home = path.join(root, ".sentinly-home");
    makeFolder(home);
    os.homedir = given(() => home);
    process.env.HOME = home;
    // Windows, and Linux when it's told to, name the folders for settings and caches one by one.
    for (const name of ["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]) delete process.env[name];
    if (PLATFORM === "win32") Object.assign(process.env, { USERPROFILE: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: path.join(home, "AppData", "Local") });
  };
  if (!managed) emptyHome();

  const mayChange = (p, follow, trusted = managed, whole = false) => {
    let text = textOf(asPath(p));
    if (typeof text !== "string") return true; // Already open, or not a path: Node says so itself.
    // How Node writes a path out for Windows.
    if (PLATFORM === "win32") text = text.replace(/^\\\\\?\\(UNC\\)?/i, (_, unc) => (unc ? "\\\\" : ""));
    return (/(^|[\\/])\.\.([\\/]|$)/.test(text) ? places(text) : [text]).every((at) => leadsIn(at, follow, trusted, whole));
  };
  const leadsIn = (text, follow, trusted, whole) => {
    const at = direct(text, { links: 40 });
    // With a slash at the end it's the folder a link leads to, not the link.
    const full = follow || /(^|[\\/])\.{0,2}$/.test(text) ? realOf(at) : path.join(realOf(path.dirname(at)), path.basename(at));
    // "whole" is for what takes a folder with everything in it.
    if (under(full, notes) || same(full) === same(itself) || (whole && under(notes, full))) return false;
    if (under(full, root) || /^(\/dev\/|\\\\[.?]\\pipe\\)/i.test(full)) return true;
    if (keep.some((k) => under(full, k))) return false;
    return trusted || temps.some((t) => under(full, t));
  };
  const refusal = (what, p) => {
    const at = textOf(asPath(p));
    note("blocked", at);
    const err = new Error("EACCES: permission denied, " + what + " '" + at + "' (Sentinly's copy of the app can't change anything outside itself)");
    err.code = "EACCES";
    err.syscall = what;
    err.path = at;
    return err;
  };
  const there = (p) => { try { return lstatSync(p); } catch { return undefined; } };
  const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND } = constants;
  const forWriting = (flags) => (typeof flags === "number" ? (flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)) !== 0 : typeof flags === "string" && /[wa+]/.test(flags));
  // Which arguments each one changes, and whether it goes through a link or changes the link itself.
  const CHANGES = {
    writeFile: [[0], true], appendFile: [[0], true], truncate: [[0], true], chmod: [[0], true], chown: [[0], true], utimes: [[0], true],
    copyFile: [[1], true], cp: [[1], true], link: [[0, 1], true], mkdir: [[0], true], mkdtemp: [[0], false], mkdtempDisposable: [[0], false],
    lchmod: [[0], false], lchown: [[0], false], lutimes: [[0], false], rmdir: [[0], false], rm: [[0], false], unlink: [[0], false], rename: [[0, 1], false], symlink: [[1], false],
  };
  // What something is, by what can be done with it. What Node says about a file is an object the app can change.
  const isLink = (p) => { try { readlinkSync(p); return true; } catch { return false; } };
  const namesIn = (p) => texts(readdirSync(p, { __proto__: null, encoding: "utf8", withFileTypes: false, recursive: false }));
  const isFolder = (p) => { try { namesIn(p); return true; } catch { return false; } };
  // A name that can't be written as text can't be looked up either.
  const unnamed = (name) => name.includes("\ufffd");
  // Making a folder that's there, or removing what isn't, changes nothing.
  const changesNothing = (name, p) => (name === "mkdir" ? isFolder(realOf(textOf(p))) : /^(rm|rmSync|rmdir|unlink)$/.test(name) && !there(p));
  const TAKES_ALL = /^(rename|rm|rmdir|unlink|cp)(Sync\w*)?$/;
  // Copying goes into every folder both sides have, and through the links in there: a package is one.
  // Says what it would write outside the copy, if anything.
  const copiesOut = (src, dest, o, trusted = managed, seen = new Set()) => {
    if (!there(src)) return undefined;
    const link = isLink(src);
    if (link && o.dereference) try { realpathSync(src); } catch { return undefined; }
    const copiesLink = link && !o.dereference;
    const folder = !copiesLink && isFolder(src);
    const met = there(dest) !== undefined;
    // A folder that's there stays as it is. What's in it may not.
    const stays = met && (folder ? isFolder(dest) : o.force === false);
    if (!stays && !mayChange(dest, !copiesLink, trusted)) return dest;
    if (!folder || !stays || !o.recursive) return undefined;
    const both = realOf(src) + "\0" + realOf(dest);
    if (seen.has(both)) return undefined;
    seen.add(both);
    let names;
    try { names = namesIn(src); } catch { return undefined; }
    for (const name of names) {
      const to = path.join(dest, name);
      const out = unnamed(name) ? to : copiesOut(path.join(src, name), to, o, trusted, seen);
      if (out !== undefined) return out;
    }
    return undefined;
  };
  const refusedCopy = (args) => {
    const [src, dest] = args;
    if (isUint8Array(src) || isUint8Array(dest)) return refusal("cp", dest);
    if (typeof src !== "string" || typeof dest !== "string") return undefined;
    // Read once, and that's what Node is given.
    const o = args[2] !== null && typeof args[2] === "object" ? (args[2] = { ...args[2] }) : {};
    const { filter } = o;
    if (typeof filter !== "function") {
      const out = copiesOut(src, dest, o);
      return out === undefined ? undefined : refusal("cp", out);
    }
    // Only what the filter lets through is copied, and it's to be asked once about each.
    const look = (a, b) => {
      const out = copiesOut(a, b, { ...o, recursive: false });
      if (out !== undefined) throw refusal("cp", out);
      return true;
    };
    const answer = async (yes, a, b) => Boolean(await yes) && look(a, b);
    o.filter = given((a, b) => {
      const yes = apply(filter, o, [a, b]);
      if (yes !== null && (typeof yes === "object" || typeof yes === "function") && typeof yes.then === "function") return answer(yes, a, b);
      return Boolean(yes) && look(a, b);
    });
    return undefined;
  };
  const refusedChange = (name, args) => {
    // Every path there is, not only the ones that change: Node may not read one twice.
    for (const i of name === "copyFile" || name === "cp" || name === "link" || name === "symlink" || name === "rename" ? [0, 1] : [0]) if (i < args.length) args[i] = asPath(args[i]);
    if (name === "open") return forWriting(args[1]) && !mayChange(args[0], true) ? refusal(name, args[0]) : undefined;
    const [which, follow] = CHANGES[name];
    for (const i of which) {
      if (mayChange(args[i], follow, managed, TAKES_ALL.test(name))) continue;
      if (changesNothing(name, args[i])) continue;
      return refusal(name, args[i]);
    }
    return name === "cp" ? refusedCopy(args) : undefined;
  };
  for (const name of ["open", ...Object.keys(CHANGES)]) {
    const [callback, sync, promise] = [files[name], files[name + "Sync"], files.promises[name]];
    if (typeof callback === "function") {
      files[name] = given(function (...args) {
        const err = refusedChange(name, args);
        const done = args[args.length - 1];
        if (!err || typeof done !== "function") return apply(callback, this, args);
        later(done, err);
      });
      for (const key of Reflect.ownKeys(callback)) if (typeof key === "symbol") files[name][key] = callback[key];
    }
    if (typeof sync === "function") files[name + "Sync"] = given(function (...args) {
      const err = refusedChange(name, args);
      if (err) throw err;
      return apply(sync, this, args);
    });
    if (typeof promise === "function") files.promises[name] = given(function (...args) {
      let err;
      try { err = refusedChange(name, args); } catch (e) { err = e; }
      return err ? failed(err) : apply(promise, this, args);
    });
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
    file = isUint8Array(file) ? textOf(new Uint8Array(file)) : file !== null && typeof file === "object" && file.href ? String(file.href) : file;
    if (typeof file !== "string" || isOurs(file.trim())) return file;
    const moved = path.join(root, ".sentinly-databases", file.trim().replace(/[?#].*$/, "").replace(/[^A-Za-z0-9.]+/g, "_"));
    makeFolder(path.dirname(moved));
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
  const covered = (method, before) => given(function (...args) { before(args); return apply(method, this, args); });
  const guarded = (Database) => instead(Database, {
    construct: (T, args, N) => construct(T, [inside(args[0]), ...listOf(args).slice(1)], N),
    apply: (T, self, args) => apply(T, self, [inside(args[0]), ...listOf(args).slice(1)]),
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
    return instead(Database, {
      construct: (T, args, N) => {
        const db = construct(T, [inside(args[0]), ...listOf(args).slice(1)], N);
        for (const n of each) Object.defineProperty(db, n, { value: covered(db[n], checks[n]), writable: true, configurable: true });
        return db;
      },
      apply: (T, self, args) => apply(T, self, [inside(args[0]), ...listOf(args).slice(1)]),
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
  Module._load = given(function (request, ...rest) {
    const m = apply(load, this, [request, ...rest]);
    return request === "better-sqlite3" || request === "sqlite3" ? wrapped(m) : m;
  });
  if (Module.isBuiltin && Module.isBuiltin("node:sqlite")) {
    const warn = process.emitWarning;
    let sqlite;
    try {
      process.emitWarning = () => {};
      sqlite = apply(load, Module, ["node:sqlite", module, false]);
    } catch {
      // Behind a flag on this Node, so the app can't load it either.
    } finally { process.emitWarning = warn; }
    if (sqlite) {
      const P = sqlite.DatabaseSync.prototype;
      if (P.createTagStore) {
        const make = P.createTagStore;
        P.createTagStore = given(function (...args) {
          const store = apply(make, this, args);
          for (const n of ["run", "get", "all", "iterate"]) if (typeof store[n] === "function") {
            Object.defineProperty(store, n, { value: covered(store[n], (a) => { if (Array.isArray(a[0])) a[0] = texts(a[0]); checkSql(Array.isArray(a[0]) ? a[0].join("?") : a[0]); }) });
          }
          return store;
        });
      }
      sqlite.DatabaseSync = guardedDriver(sqlite.DatabaseSync);
      if (sqlite.backup) sqlite.backup = covered(sqlite.backup, (a) => { const to = (a[1] = asPath(a[1])); if (typeof to === "string" && !isOurs(to)) throw refusal("open", to); });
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
  process.dlopen = given(function (module, asked, ...rest) {
    const file = String(asked);
    const name = packageOf(file);
    if (CANT_CHECK.test(name)) {
      note("blocked", "a database or service, with " + name);
      throw new Error("Sentinly's copy of the app can't load " + name + ": it reaches files or services in a way Sentinly can't check");
    }
    // Into something of the guard's own first: the app's could keep what it's given before it's covered here.
    const loaded = { id: String(module.id ?? file), filename: file, exports: {} };
    const result = apply(dlopen, process, [loaded, file, ...rest]);
    const native = loaded.exports;
    if (native !== null && typeof native === "object" && Object.getPrototypeOf(native) === Object.prototype) Object.setPrototypeOf(native, app.Object.prototype);
    const put = {};
    if (native && typeof native.QueryEngine === "function") {
      put.QueryEngine = instead(native.QueryEngine, {
        construct: (T, args, N) => {
          const o = (args[0] = { ...args[0], ...(args[0] && args[0].env ? { env: { ...args[0].env } } : {}) });
          // With a driver of its own (an adapter), that's what opens the database.
          if (!args[2]) checkPrisma(o.datamodel, o.datasourceOverrides, o.env || process.env, o.configDir);
          return construct(T, args, N);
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
      const second = (T, before) => instead(T, { construct: (C, args, N) => { before(args[1]); return construct(C, args, N); } });
      if (typeof native.Statement === "function" && native.Backup) put.Statement = second(native.Statement, checkSql);
      if (typeof native.Backup === "function") put.Backup = second(native.Backup, (to) => { if (typeof to === "string" && !isOurs(to)) throw refusal("open", to); });
    } else if (!HARMLESS.test(name)) note("unwatched", name);
    if (Object.keys(put).length) {
      try {
        for (const n of Object.keys(put)) Object.defineProperty(native, n, { value: put[n], writable: true, configurable: true, enumerable: true });
      } catch {
        loaded.exports = Object.assign(new app.Object(), native, put);
      }
    }
    module.exports = loaded.exports;
    return result;
  });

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
      out[name] = typeof was !== "function" || FS_READS.test(name) ? was : given(function (...args) {
        // Which argument has the permissions, for the two the guard uses itself.
        const mode = name === "open" ? 2 : name === "mkdir" ? 1 : -1;
        if (mode !== -1 && isGuards(args[mode], args[0])) { args[mode] = name === "open" ? 0o666 : 0o777; return apply(was, b, args); }
        // A number is a file that's open already.
        if (typeof args[0] === "number") return apply(was, b, args);
        for (const i of /^(rename|link|symlink|copyFile|cpSync\w+)$/.test(name) ? [0, 1] : [0]) if (i < args.length) args[i] = asPath(args[i]);
        // Only these are given a second path that changes.
        const paths = /^(rename|link)$/.test(name) ? args.slice(0, 2) : /^(symlink|copyFile|cpSync\w+)$/.test(name) ? [args[1]] : [args[0]];
        const looks = /^open/.test(name) && typeof args[1] === "number" && !forWriting(args[1]);
        for (const p of looks ? [] : paths) if (!mayChange(p, !/^(rename|unlink|rmdir|rmSync|symlink|lchown|lutimes)$/.test(name), managed, TAKES_ALL.test(name)) && !changesNothing(name, p)) throw refusal(name, p);
        // It goes into the folders both sides have, and through the links in there. Its options come one by one.
        if (name === "cpSyncCopyDir") {
          const out = typeof args[0] === "string" && typeof args[1] === "string" ? copiesOut(args[0], args[1], { recursive: true, force: args[2] !== false, dereference: args[3] === true }) : args[1];
          if (out !== undefined) throw refusal("cp", out);
        }
        return apply(was, b, args);
      });
    }
    return out;
  };
  const raw = (name) => { try { return apply(binding, process, [name]); } catch { return undefined; } };
  if (typeof binding === "function") process.binding = given(function (module) {
    const name = String(module);
    const b = apply(binding, process, [name]);
    if (name === "fs") return fsBinding || (fsBinding = guardedFs(b));
    if (!TELLS.test(name)) throw forbidden("Node's own " + name + ", with process.binding");
    return b;
  });
  // The same parts can be had from a socket or a process that's in use, so they look for themselves as well.
  const last = (T, name, refused) => {
    const was = T && T.prototype && T.prototype[name];
    if (typeof was === "function") locked(T.prototype, name, function (...args) { return refused(args) ? EPERM : apply(was, this, args); });
  };
  const EPERM = (raw("uv") || { UV_EPERM: -1 }).UV_EPERM;
  const { TCP } = raw("tcp_wrap") || {};
  for (const name of ["connect", "connect6"]) last(TCP, name, (args) => {
    [args[1], args[2]] = [String(args[1]), Number(args[2])];
    if (isCopys(args[1], args[2])) return false;
    note("refused", args[1] + ":" + args[2]);
    return true;
  });
  last((raw("pipe_wrap") || {}).Pipe, "connect", (args) => { args[1] = String(args[1]); if (!SERVICES.test(args[1])) return false; note("refused", args[1]); return true; });
  for (const name of ["send", "send6"]) last((raw("udp_wrap") || {}).UDP, name, () => { note("refused", "a UDP message"); return true; });
  // Node's own fs goes through this one, by when a path is a plain text: nothing can turn into something else any more.
  const beneath = raw("fs");
  if (beneath) { fsBinding = guardedFs(beneath); for (const n of Object.keys(fsBinding)) if (fsBinding[n] !== beneath[n]) try { beneath[n] = fsBinding[n]; } catch {} looking = beneath.open === fsBinding.open && beneath.mkdir === fsBinding.mkdir; }
  if (managed) {
    // Every way to run a file, before it's run. Node looks whether there's one with this first, for require and import.
    if (beneath) {
      const { internalModuleStat } = beneath;
      beneath.internalModuleStat = given(function (...args) {
        const what = apply(internalModuleStat, this, args);
        const file = args.find((a) => typeof a === "string");
        if (what === 0 && !/\.json$/i.test(file)) runs(file);
        return what;
      });
    }
    const compile = Module.prototype._compile;
    Module.prototype._compile = given(function (code, file, ...rest) { file = String(file); runs(file); return apply(compile, this, [code, file, ...rest]); });
    const vm = require("vm");
    // The name is the option's, or is all there is.
    const named = (args, i) => { const o = args[i]; if (o !== null && typeof o === "object") { args[i] = { ...o }; runs(args[i].filename); } else runs(o); return args; };
    for (const name of ["runInThisContext", "runInNewContext", "runInContext", "compileFunction"]) {
      const was = vm[name];
      const at = { runInThisContext: 1, runInNewContext: 2, runInContext: 2, compileFunction: 2 }[name];
      vm[name] = given(function (...args) { return apply(was, this, named(args, at)); });
    }
    vm.Script = instead(vm.Script, { construct: (T, args, N) => construct(T, named(args, 1), N) });
  }
  const { ChannelWrap } = raw("cares_wrap") || {};
  if (ChannelWrap) for (const name of Object.getOwnPropertyNames(ChannelWrap.prototype)) if (/^(query|getHostBy)/.test(name)) last(ChannelWrap, name, (args) => { note("refused", String(args[1]) + " (a DNS lookup)"); return true; });
  // The inspector can open up any function, this guard's too. Profiles and snapshots don't need that.
  const inspector = (() => { try { return require("inspector"); } catch { return undefined; } })();
  if (inspector && inspector.Session) {
    const { post } = inspector.Session.prototype;
    locked(inspector.Session.prototype, "post", function (method, ...rest) {
      const name = String(method);
      if (!/^(Debugger|NodeWorker|NodeRuntime|Target)\.|^Runtime\.(getProperties|callFunctionOn|queryObjects)$/i.test(name)) {
        const params = rest[0] !== null && typeof rest[0] === "object" ? (rest[0] = { ...rest[0] }) : {};
        // The console's own helpers hand out any object there is.
        if (!params.includeCommandLineAPI) return apply(post, this, [name, ...rest]);
      }
      const err = forbidden("the inspector's " + name);
      const callback = rest.find((a) => typeof a === "function");
      if (!callback) throw err;
      callback(err);
    });
  }

  // Files Node writes by itself: what's in memory, reports, and compiled code.
  const written = (what, p) => { if (!mayChange(p, true)) throw refusal(what, p); };
  const v8 = require("v8");
  const { writeHeapSnapshot, setHeapSnapshotNearHeapLimit, setFlagsFromString } = v8;
  v8.writeHeapSnapshot = given(function (...args) {
    if (args.length) args[0] = asPath(args[0]);
    written("writeHeapSnapshot", args[0] === undefined || args[0] === null ? "." : args[0]);
    return apply(writeHeapSnapshot, this, args);
  });
  if (setHeapSnapshotNearHeapLimit) v8.setHeapSnapshotNearHeapLimit = given(function (...args) {
    written("setHeapSnapshotNearHeapLimit", ".");
    return apply(setHeapSnapshotNearHeapLimit, this, args);
  });
  v8.setFlagsFromString = given(function (flags) {
    // V8's own flags for its logs and traces name a file, or write in the folder the app is in.
    const text = String(flags);
    const file = /[=\s]\s*(\S[\s\S]*)$/.exec(text.trim());
    const name = text.trim().split(/[=\s]/)[0].replace(/_/g, "-").replace(/^-?(?=[^-])/, "--");
    if (file && (WRITES.test(name) || /[\\/]/.test(file[1]))) written("setFlagsFromString", file[1]);
    if (WRITES_HERE.test(name) || /^--(prof|log|trace|redirect|perf|print)/.test(name)) written("setFlagsFromString", ".");
    return apply(setFlagsFromString, this, [text]);
  });
  const report = process.report;
  if (report) {
    const { writeReport } = report;
    // Node puts the folder and the name together, and writes there by itself when the app crashes too.
    const place = (folder, name) => written("writeReport", path.join(folder || ".", String(name || ".")));
    for (const [name, check] of [["directory", (v) => place(v, report.filename)], ["filename", (v) => place(report.directory, v)]]) {
      const was = Object.getOwnPropertyDescriptor(report, name);
      if (was && was.set) Object.defineProperty(report, name, { ...was, configurable: false, set: given(function (v) { if (typeof v === "string") check(v); apply(was.set, report, [v]); }) });
    }
    report.writeReport = given(function (file, ...rest) {
      if (typeof file === "string" && !/^(stdout|stderr)$/.test(file)) {
        if (!report.directory) written("writeReport", file);
        place(report.directory, file);
      } else place(report.directory, report.filename);
      return apply(writeReport, report, [file, ...rest]);
    });
  }
  const { enableCompileCache } = Module;
  if (enableCompileCache) Module.enableCompileCache = given(function (options) {
    if (options !== null && typeof options === "object") options = { ...options };
    const folder = options !== null && typeof options === "object" ? options.directory : options;
    // It only makes things faster, so Node never throws here either.
    if (typeof folder === "string" && !mayChange(folder, true)) return { status: Module.constants.compileCacheStatus.FAILED, message: refusal("enableCompileCache", folder).message };
    return apply(enableCompileCache, this, [options]);
  });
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
    wasi.WASI = instead(wasi.WASI, {
      construct: (T, args, N) => {
        const o = { ...args[0] };
        if (o.preopens) o.preopens = Object.fromEntries(Object.entries(o.preopens).map(([k, v]) => [k, String(v)]));
        const self = construct(T, [o], N);
        const folders = Object.values(o.preopens || {});
        const out = folders.filter((f) => !mayChange(f, true, managed, true));
        if (!out.length) return self;
        // The folders it was given are 3, 4 and so on. What's opened in one that's fine isn't followed.
        const ours = new Set(folders.flatMap((f, i) => (out.includes(f) ? [] : [i + 3])));
        const no = () => { note("blocked", out[0]); return EACCES; };
        const calls = self.wasiImport;
        for (const name of Object.keys(calls)) {
          const was = calls[name];
          if (name === "fd_renumber") locked(calls, name, no);
          else if (name === "path_open") locked(calls, name, (...args) => { args = args.map((a) => (typeof a === "bigint" ? a : Number(a))); return !ours.has(args[0]) && (args[4] & CREATES || BigInt(args[5]) & WRITES) ? no() : was(...args); });
          else if (CHANGE.test(name)) locked(calls, name, (...args) => { args = args.map((a) => (typeof a === "bigint" ? a : Number(a))); return ours.has(args[0]) && (!/^path_(link|rename)$/.test(name) || ours.has(args[name === "path_link" ? 4 : 3])) ? was(...args) : no(); });
        }
        return self;
      },
    });
  }

  // Names of other machines: asking for one tells whoever answers, and the answer can't be used anyway.
  const dns = require("dns");
  const machine = os.hostname().toLowerCase();
  const isHere = (host) => !host || isIP(String(host)) !== 0 || /^localhost\.?$/i.test(host) || String(host).toLowerCase() === machine;
  const noName = (host, syscall, code) => {
    note("refused", host + " (a DNS lookup)");
    return Object.assign(new Error(syscall + " " + code + " " + host + " (Sentinly's copy of the app can't look up other machines)"), { code, syscall, hostname: host });
  };
  const noAnswer = (target, name, syscall, code, here) => {
    const was = target[name];
    if (typeof was !== "function") return;
    const promises = target === dns.promises || target === dns.promises.Resolver.prototype;
    Object.defineProperty(target, name, { configurable: true, writable: true, enumerable: true, value: given(function (...args) {
      if (args.length && args[0] !== undefined && args[0] !== null) args[0] = String(args[0]);
      const host = args[0] ?? "";
      // Every name under localhost is this machine. Some systems would ask a server about it.
      if (here && /\.localhost\.?$/i.test(host)) args[0] = "localhost";
      if (here && isHere(args[0])) return apply(was, this, args);
      const err = noName(host, syscall, code);
      if (promises) return failed(err);
      const callback = args.findLast((a) => typeof a === "function");
      if (!callback) throw err;
      later(callback, err);
      return {};
    }) });
  };
  for (const target of [dns, dns.promises]) {
    noAnswer(target, "lookup", "getaddrinfo", "ENOTFOUND", true);
    const { lookupService } = target;
    target.lookupService = given(function (...args) {
      args[0] = String(args[0]);
      if (/^(127\.|::1$|::ffff:127\.)/.test(args[0])) return apply(lookupService, this, args);
      const err = noName(String(args[0]), "getnameinfo", "ENOTFOUND");
      const callback = args[2];
      if (target === dns.promises) return failed(err);
      if (typeof callback !== "function") throw err;
      later(callback, err);
      return {};
    });
  }
  for (const target of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
    for (const name of [...Object.getOwnPropertyNames(target)].filter((n) => /^(resolve\w*|reverse)$/.test(n))) noAnswer(target, name, "query" + name.replace(/^resolve/, "") , "ECONNREFUSED", false);
  }

  // Stopping programs: only the copy's own.
  const started = path.join(control, "started");
  try { makeFolder(started); } catch {}
  const isOurProcess = (pid) => {
    const known = (p) => p === PID || existsSync(path.join(control, "guarded", String(p))) || existsSync(path.join(started, String(p)));
    if (pid === -1) return false;
    if (pid === 0 || known(Math.abs(pid))) return true;
    if (PLATFORM === "win32") return false;
    // A program that one of ours started, or that's in the same group.
    let all;
    const about = (p) => {
      if (PLATFORM === "linux") {
        try {
          const stat = readFile("/proc/" + p + "/stat");
          const [, parent, group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
          return { parent: Number(parent), group: Number(group) };
        } catch { return undefined; }
      }
      all = all || new Map([...apply(decode, utf8, [spawnSync("/bin/ps", ["-axo", "pid=,ppid=,pgid="], { env: { PATH: "/bin:/usr/bin" } }).stdout || new Uint8Array(0)]).matchAll(/^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/gm)].map((m) => [Number(m[1]), { parent: Number(m[2]), group: Number(m[3]) }]));
      return all.get(p);
    };
    const mine = about(PID)?.group;
    if (pid < 0) return mine === -pid;
    for (let at = pid, n = 0; at > 1 && n < 100; at = about(at)?.parent ?? 0, n++) if (known(at) || (mine && about(at)?.group === mine)) return true;
    return false;
  };
  const { _kill, _debugProcess } = process;
  if (typeof _kill === "function") process._kill = given(function (which, signal) {
    const [pid, number] = [Number(which) | 0, Number(signal)];
    // Whether it's there may be asked of any.
    if (number !== 0 && apply(_kill, process, [pid, 0]) === 0 && !isOurProcess(pid)) {
      note("blocked", "process " + pid + ", which the copy didn't start");
      return EPERM;
    }
    return apply(_kill, process, [pid, number]);
  });
  if (typeof _debugProcess === "function") process._debugProcess = given(function (which) {
    const pid = Number(which) | 0;
    if (!isOurProcess(pid)) throw forbidden("process " + pid + ", which the copy didn't start");
    return apply(_debugProcess, process, [pid]);
  });

  // Processes and workers it starts: with the guard, whatever environment they're given.
  const option = ownOption;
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
          try { output = JSON.parse(readFile(from(f, value.text))).output; } catch { return whole; }
          if (typeof output === "string" && leads({ text: output, known: true }, folders, true) !== "in") return whole + " (" + output + ")";
        }
      }
      if (/^--(experimental-config-file|experimental-default-config-file|env-file|env-file-if-exists)$/.test(name)) {
        // Settings in a file: read, when it names one of these.
        const file = name === "--experimental-default-config-file" ? "node.config.json" : value ? value.text : "";
        for (const f of folders || ["."]) {
          let text = "";
          try { text = readFile(from(f, file)); } catch {}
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
    const name = PLATFORM === "win32" ? Object.keys(out).find((k) => k.toUpperCase() === "NODE_OPTIONS") || "NODE_OPTIONS" : "NODE_OPTIONS";
    out[name] = withGuard(out[name], cwd);
    return out;
  };
  const RUNTIME = new RegExp(__RUNTIME__, "i");
  const SKIPS = new RegExp(__SKIPS__, "i");
  const INSTALLS = new RegExp(__INSTALLS__, "i");
  const readShell = __SHELL__;
  const WINDOWS = PLATFORM === "win32";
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
      for (const name of namesIn(dir)) {
        if (left.n-- <= 0) return;
        const at = dir + "/" + name;
        names.push(at);
        if (!isLink(at) && isFolder(at)) inside(at, names, left);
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
          else for (const name of namesIn(dir)) if (re.test(name)) next.push(dir + "/" + name);
        } catch {}
      }
      if (left.n <= 0 || next.length > 5000 || next.some(unnamed)) return undefined;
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
  const leads = (w, folders, follow, whole = false) => {
    if (/^(\/dev\/(null|zero|stdin|stdout|stderr|tty|fd\/\d+)|nul|con)$/i.test(w.text) || w.text === "") return "in";
    if (/^\/dev\//.test(w.text)) return "out";
    if (!w.known) {
      // {a,b} stands for each of them.
      const some = /^[^{}]*\{[^{}]*\}/.test(w.text) && !/[$\x60~]/.test(w.text) && (/^([^{}]*)\{([^{}]*,[^{}]*)\}([\s\S]*)$/.exec(w.text) || undefined);
      for (const one of some ? some[2].split(",") : []) {
        const text = some[1] + one + some[3];
        const glob = text.search(/[*?[]/);
        if (leads({ ...w, text, known: !text.includes("{"), glob: glob === -1 ? undefined : glob }, folders, follow, whole) === "out") return "out";
      }
      return "unsure";
    }
    const [text, pattern] = w.glob === undefined ? [w.text] : split(w);
    if (!folders && !path.isAbsolute(text)) return "unsure";
    const all = folders || ["."];
    if (pattern !== undefined) {
      const names = all.map((f) => matches(from(f, text), pattern));
      if (names.some((list) => list && list.some((p) => !mayChange(p, follow, false, whole)))) return "out";
      if (/[\\/]/.test(pattern) || names.includes(undefined)) return "unsure";
      follow = true;
    }
    // Once a link that leads out was moved, a name that isn't there yet may be it, or be inside it.
    if ((follow || /[\\/]/.test(text)) && sets.links && all.some((f) => !there(from(f, text)))) return "out";
    return all.every((f) => mayChange(from(f, text), follow, false, whole)) ? "in" : "out";
  };

  // Whether it's a link that leads out of the copy, or a folder with one in it.
  const holdsLink = (at, left = { n: 5000 }) => {
    if (!there(at)) return false;
    if (isLink(at)) return !mayChange(at, true, false);
    let names;
    // What can't be listed is a file, when it can be read. A folder that can't be may have anything in it.
    try { names = namesIn(at); } catch { try { closeSync(openSync(at, constants.O_RDONLY | (constants.O_NONBLOCK || 0))); return false; } catch { return true; } }
    if ((left.n -= 1) < 0) return true;
    return names.some((name) => unnamed(name) || holdsLink(path.join(at, name), left));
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
          try { names = namesIn(dest); } catch {}
          if (w.known && names.some((n) => !mayChange(path.join(dest, n), true, false))) throw refuse(to.text);
          if (recursive && holdsLink(dest)) unwatched(name);
        }
        for (const src of sources(w, f)) {
          const named = path.join(dest, path.basename(path.resolve(src)));
          if (!there(src) && there(named) && !mayChange(named, true, false)) throw refuse(named);
          try { realpathSync(src); } catch { continue; }
          const folder = isFolder(src);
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
    const whole = stays || /^(cp|copy|xcopy)$/i.test(name);
    const found = (all ? given : given.slice(-1)).flatMap((w) => [[w, leads(w, folders, !stays, whole)], ...(w === last && /^(mv|move)$/i.test(name) ? [[w, leads(w, folders, true)]] : [])]);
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
        try { scripts = JSON.parse(readFile(path.join(dir, "package.json"))).scripts || {}; } catch {}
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
      const start = alloc(2048);
      try {
        const fd = openSync(at, "r");
        try { readSync(fd, start, 0, 2048, 0); } finally { closeSync(fd); }
      } catch { continue; }
      const text = apply(decode, latin1, [start]);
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
    else if (/^(node|nodejs)$/i.test(name) || first.text === EXEC_PATH) checkNode(rest, env, folders);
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
      for (const f of schemas ? schemas.split(",") : []) if (path.isAbsolute(f) && there(f) && !isFolder(f)) checkPrisma(readFile(f), undefined, env, path.dirname(f));
    } else checkCommand([String(file), ...list].map((text) => ({ text, known: true })), env, starts, WINDOWS);
  };
  const checkLine = (text, shell, env, cwd) => {
    const file = typeof shell === "string" ? shell : WINDOWS ? "cmd" : "sh";
    checkProgram(file, [/^cmd$/i.test(nameOf(file)) ? "/c" : "-c", text], env, cwd);
  };
  const pairs = (list) => Object.fromEntries(texts(list).map((e) => [e.slice(0, e.indexOf("=", 1)), e.slice(e.indexOf("=", 1) + 1)]));
  const envList = (env) => Object.entries(env).filter(([, v]) => v !== undefined).map(([k, v]) => k + "=" + v);
  const folderOf = (cwd) => (cwd === undefined || cwd === null ? cwd : textOf(asPath(cwd)));
  // What's under it starts only what was just looked at.
  let approved;
  // Node adds these itself, for a program that's to talk back.
  const CHANNEL = /^NODE_CHANNEL_(FD|SERIALIZATION_MODE)=/;
  const asked = (o) => JSON.stringify([o.file, o.cwd ?? null, o.args || [], (o.envPairs || []).filter((e) => !CHANNEL.test(e))]);
  last((raw("process_wrap") || {}).Process, "spawn", (args) => {
    // One object with everything in it, or in newer Nodes the file, its arguments, the folder and the settings apart.
    const apart = typeof args[0] !== "object" || args[0] === null;
    const o = apart ? { file: args[0], args: args[1], cwd: args[2], envPairs: args[3] } : { ...args[0] };
    if (Array.isArray(o.args)) o.args = texts(o.args);
    if (Array.isArray(o.envPairs)) o.envPairs = texts(o.envPairs);
    if (!apart) args[0] = o;
    else if (typeof o.file === "string") [args[1], args[3]] = [o.args, o.envPairs];
    // While something that was looked at is being started, a way of saying it that isn't known here is Node's own.
    if (approved !== undefined && (typeof o.file !== "string" || asked(o) === approved)) return false;
    note("blocked", "a program started from under Node's own functions: " + String(o.file));
    return true;
  });
  const spawn = cp.ChildProcess.prototype.spawn;
  cp.ChildProcess.prototype.spawn = given(function (options) {
    if (options && typeof options === "object") {
      const o = (options = { ...options });
      o.cwd = folderOf(o.cwd);
      if (o.file !== undefined) o.file = String(o.file);
      if (o.args) o.args = texts(o.args);
      const env = guardedEnv(o.envPairs && pairs(o.envPairs), o.cwd);
      try {
        checkProgram(o.file, (o.args || []).slice(1), env, o.cwd);
      } catch (e) {
        if (!e.command) throw e;
        // In its place, one that says why and fails: the app hears it the way it hears any failure.
        env.SENTINLY_SAYS = e.message;
        Object.assign(o, { file: EXEC_PATH, args: [EXEC_PATH, "-e", "console.error(process.env.SENTINLY_SAYS);process.exitCode=1"], windowsVerbatimArguments: false });
      }
      o.envPairs = envList(env);
    }
    approved = asked(options);
    let result;
    try { result = apply(spawn, this, [options]); } finally { approved = undefined; }
    if (this.pid) try { writeFile(path.join(started, String(this.pid)), ""); } catch {}
    return result;
  });
  const optionsIn = (args, from) => args.findIndex((a, i) => i >= from && a !== null && typeof a === "object" && !Array.isArray(a));
  const withOptions = (args, from, change) => {
    const at = optionsIn(args, from);
    const o = at === -1 ? {} : { ...args[at] };
    const out = at === -1 ? args.filter((a) => a !== undefined && a !== null) : [...args];
    out[at === -1 ? out.length : at] = change(o);
    return out;
  };
  for (const name of ["spawnSync", "execFileSync", "execSync"]) {
    const run = cp[name];
    cp[name] = given(function (...args) {
      args[0] = textOf(asPath(args[0]));
      if (Array.isArray(args[1])) args[1] = texts(args[1]);
      return apply(run, this, withOptions(args, 1, (o) => {
        o.cwd = folderOf(o.cwd);
        const env = guardedEnv(o.env, o.cwd);
        if (name === "execSync" || o.shell) checkLine([args[0], ...(Array.isArray(args[1]) ? args[1] : [])].join(" "), o.shell, env, o.cwd);
        else checkProgram(args[0], Array.isArray(args[1]) ? args[1] : [], env, o.cwd);
        return { ...o, env };
      }));
    });
  }
  if (typeof process.execve === "function") {
    const execve = process.execve;
    process.execve = given(function (file, args, env) {
      const [program, list, vars] = [String(file), texts(args || []), guardedEnv(env)];
      checkProgram(program, list.slice(1), vars);
      return apply(execve, process, [program, list, vars]);
    });
  }
  workers.Worker = instead(workers.Worker, {
    construct: (T, args, N) => {
      const file = args[0];
      const o = { ...args[1] };
      if (o.env && typeof o.env === "object") { o.env = cleanEnv({ ...o.env }); o.env.NODE_OPTIONS = withGuard(o.env.NODE_OPTIONS); }
      else cleanEnv(process.env);
      if (o.execArgv) {
        const list = texts(o.execArgv);
        const bad = badOption(list.map((text) => ({ text, known: true })), ["."]);
        if (bad) throw refuse(bad);
        o.execArgv = ["--require", __filename, ...list];
      }
      return construct(T, [file, o], N);
    },
  });

  Module.syncBuiltinESMExports();
  // Everything is in place: Sentinly stops a process that never says so.
  if (workers.isMainThread) writeFile(path.join(control, "guarded", String(PID)), "");
})`;
