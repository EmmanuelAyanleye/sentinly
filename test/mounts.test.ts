// Apps whose routers are each mounted under a path of their own: app.use("/api/notes", notes).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { formatAuto, runAuto } from "../src/commands/auto.js";
import { detect, runInit } from "../src/commands/init.js";
import { publicGuesser } from "../src/copy/public.js";
import { tempDir } from "./helpers.js";

/** Enough of Express to run an app without installing it: routers, use(), middleware, params. */
const EXPRESS = String.raw`
const http = require("node:http");
const clean = (p) => p.replace(/\/+$/, "");
function Router() {
  const stack = [];
  const handle = (req, res, done) => {
    let i = 0;
    const base = req.rest;
    const next = (err) => {
      req.rest = base;
      if (err) return res.status(500).json({ error: String(err.message || err) });
      const layer = stack[i++];
      if (!layer) return done();
      if (layer.method) {
        const m = layer.method === req.method && layer.re.exec(clean(base) || "/");
        if (!m) return next();
        req.params = Object.fromEntries(layer.names.map((n, k) => [n, m[k + 1]]));
      } else if (layer.path) {
        if (base !== layer.path && !base.startsWith(layer.path + "/")) return next();
        req.rest = base.slice(layer.path.length) || "/";
      }
      let k = 0;
      const run = (e) => { if (e) return next(e); const h = layer.handlers[k++]; if (!h) return next(); try { h(req, res, run); } catch (x) { next(x); } };
      run();
    };
    next();
  };
  const router = (req, res, next) => handle(req, res, next);
  router.use = (...a) => {
    const paths = typeof a[0] === "string" ? [a.shift()] : Array.isArray(a[0]) && typeof a[0][0] === "string" ? a.shift() : [""];
    for (const p of paths) stack.push({ path: clean(p), handlers: a.flat() });
    return router;
  };
  for (const method of ["get", "post", "put", "patch", "delete"]) router[method] = (path, ...handlers) => {
    stack.push({ method: method.toUpperCase(), re: new RegExp("^" + (clean(path) || "/").replace(/:[^/]+/g, "([^/]+)") + "$"), names: [...path.matchAll(/:([^/]+)/g)].map((m) => m[1]), handlers: handlers.flat() });
    return router;
  };
  return router;
}
function express() {
  const app = Router();
  app.listen = (port, then) => http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      res.status = (s) => ((res.statusCode = s), res);
      res.json = (body) => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(body)); };
      req.rest = req.url.split("?")[0];
      try { req.body = raw ? JSON.parse(raw) : {}; } catch { return res.status(400).json({ error: "bad JSON" }); }
      app(req, res, () => res.status(404).json({ error: "Cannot " + req.method + " " + req.url }));
    });
  }).listen(port, then);
  return app;
}
express.Router = Router;
express.json = () => (req, res, next) => next();
module.exports = express;
`;

const PACKAGE = JSON.stringify({ name: "notes-app", scripts: { start: "node server.js" }, dependencies: { express: "^4.21.0" } });
const NEW_ROUTER = 'const router = require("express").Router();\n';

const AUTH = `${NEW_ROUTER}const { users, tokens } = require("../db");
router.post("/register", (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: "email and password are required" });
  users.push({ id: users.length + 1, email, password });
  res.status(201).json({ id: users.length, email });
});
router.post("/login", (req, res) => {
  const { email, password } = req.body;
  const user = users.find((u) => u.email === email && u.password === password);
  if (!user) return res.status(401).json({ error: "wrong email or password" });
  const token = require("node:crypto").randomUUID();
  tokens.set(token, user);
  res.json({ token });
});
module.exports = router;
`;
const DB = `exports.users = [];
exports.tokens = new Map();
exports.requireAuth = (req, res, next) => {
  req.user = exports.tokens.get((req.headers.authorization || "").replace("Bearer ", ""));
  if (!req.user) return res.status(401).json({ error: "sign in first" });
  next();
};
`;
/** Records somebody owns. With the hole, reading one by its id gives anybody's. */
const RECORDS = (field: string, hole: boolean, guard = "router.use(requireAuth);") => `${NEW_ROUTER}const { requireAuth } = require("../db");
const all = [];
${guard}
router.get("/", (req, res) => res.json(all.filter((r) => r.user_id === req.user.id)));
router.post("/", (req, res) => {
  const { ${field} } = req.body;
  if (!${field}) return res.status(400).json({ error: "${field} is required" });
  all.push({ id: all.length + 1, user_id: req.user.id, ${field} });
  res.status(201).json(all.at(-1));
});
router.get("/:id", (req, res) => {
  const found = all.find((r) => r.id === Number(req.params.id)${hole ? "" : " && r.user_id === req.user.id"});
  if (!found) return res.status(404).json({ error: "not found" });
  res.json(found);
});
module.exports = router;
`;

const notesApp = (server: string, files: Record<string, string> = {}) =>
  tempDir({
    "package.json": PACKAGE,
    "node_modules/express/package.json": JSON.stringify({ name: "express", version: "4.21.0", main: "index.js" }),
    "node_modules/express/index.js": EXPRESS,
    "server.js": `const express = require("express");\nconst app = express();\napp.use(express.json());\n${server}\napp.listen(process.env.PORT || 3000);\n`,
    "db.js": DB,
    "routes/auth.js": AUTH,
    "routes/notes.js": RECORDS("title", true),
    ...files,
  });
const TWO = 'app.use("/api/auth", require("./routes/auth"));\napp.use("/api/notes", require("./routes/notes"));';
const configOf = (dir: string) => parse(readFileSync(join(dir, "sentinly.yml"), "utf8")) as Record<string, any>;

describe("an app that mounts each router under a path of its own", () => {
  it("signs up, finds the hole in GET /api/notes/:id, and shows nothing changed the second time", async () => {
    const dir = notesApp(TWO);
    const first = await runAuto({ cwd: dir, env: {} });
    const config = configOf(dir);
    expect(config.app.url).toBe("http://localhost:3000");
    expect(config.accounts.signup).toBe("POST /api/auth/register");
    expect(config.auth.login).toBe("POST /api/auth/login");
    expect(config.resources.notes).toMatchObject({ create: "POST /api/notes", routes: ["GET /api/notes/{id}"] });
    const red = first.map!.written.lock.entries.filter((e) => e.colour === "red");
    expect(new Set(red.map((e) => e.action))).toEqual(new Set(["GET /api/notes/{id}"]));
    expect(red.some((e) => e.target.startsWith("other"))).toBe(true);
    expect(readFileSync(join(dir, "sentinly/report.html"), "utf8")).toContain("/api/notes/{id}");
    expect(await runAuto({ cwd: dir, env: {} })).toMatchObject({ kind: "check", exit: 0 });
  }, 60_000);

  it("finds nothing in the safe one", async () => {
    const dir = notesApp(TWO, { "routes/notes.js": RECORDS("title", false) });
    const first = await runAuto({ cwd: dir, env: {} });
    expect(first.map!.written.lock.entries.filter((e) => e.colour === "red")).toEqual([]);
    expect(first.map!.written.lock.entries.some((e) => e.action === "GET /api/notes/{id}")).toBe(true);
  }, 60_000);

  it("keeps the same route of two routers apart, and blames the right one", async () => {
    const dir = notesApp(`${TWO}\napp.use("/api/orders", require("./routes/orders"));`, { "routes/notes.js": RECORDS("title", false), "routes/orders.js": RECORDS("item", true) });
    const first = await runAuto({ cwd: dir, env: {} });
    expect(configOf(dir).resources).toMatchObject({ notes: { body: { title: "{marker}" } }, orders: { body: { item: "{marker}" } } });
    expect(new Set(first.map!.written.lock.entries.filter((e) => e.colour === "red").map((e) => e.action))).toEqual(new Set(["GET /api/orders/{id}"]));
  }, 60_000);

  it("keeps records with the same name apart: /api/notes and /api/admin/notes", async () => {
    const dir = notesApp(`${TWO}\napp.use("/api/admin/notes", require("./routes/more"));`, { "routes/notes.js": RECORDS("title", false), "routes/more.js": RECORDS("text", true) });
    const first = await runAuto({ cwd: dir, env: {} });
    expect(Object.fromEntries(Object.entries(configOf(dir).resources).map(([k, v]) => [k, (v as { create: string }).create]))).toEqual({ notes: "POST /api/notes", admin_notes: "POST /api/admin/notes" });
    expect(new Set(first.map!.written.lock.entries.filter((e) => e.colour === "red").map((e) => e.action))).toEqual(new Set(["GET /api/admin/notes/{id}"]));
  }, 60_000);
});

const h = "(req, res) => res.json({})";
const NOTES = `${NEW_ROUTER}router.get("/", ${h});\nrouter.post("/", ${h});\nrouter.get("/:id", ${h});\nmodule.exports = router;\n`;
const read = (files: Record<string, string>) => detect(tempDir({ "package.json": PACKAGE, ...files }));
const listed = (files: Record<string, string>) => read(files).routes.map((r) => `${r.method} ${r.path}`);
const crud = (at: string) => [`GET ${at}`, `POST ${at}`, `GET ${at}/{id}`];
const APP = 'const express = require("express");\nconst app = express();\n';
const esm = (name: string) => `import { Router } from "express";\nconst ${name} = Router();\n${name}.get("/", ${h});\n${name}.post("/", ${h});\n${name}.get("/:id", ${h});\n`;

describe("reading where a router is mounted", () => {
  const both = [...crud("/api/notes"), ...crud("/api/orders")];
  const two = { "notes.js": NOTES, "orders.js": NOTES };
  it("with require, by name and inside app.use", () => {
    expect(listed({ "server.js": `${APP}app.use("/api/notes", require("./notes"));\napp.use("/api/orders", require("./orders.js"));`, ...two })).toEqual(both);
    expect(listed({ "server.js": `${APP}const notes = require("./notes");\nconst orders = require("./orders");\napp.use("/api/notes", notes);\napp.use('/api/orders/', orders);`, ...two })).toEqual(both);
    expect(listed({ "server.js": `${APP}app.use("/api/notes", require("./all").notes);\nconst { orders } = require("./all");\napp.use("/api/orders", orders);`, "all.js": 'module.exports = { notes: require("./notes"), orders: require("./orders") };', ...two })).toEqual(both);
  });
  it("with import: default, by name, renamed, through an index file, and by an alias", () => {
    const server = (imports: string, orders = "orders") => `import express from "express";\n${imports}\nconst app = express();\napp.use("/api/notes", notes);\napp.use("/api/orders", ${orders});\n`;
    const defaults = { "notes.ts": `${esm("router")}export default router;\n`, "orders.ts": `${esm("router")}export default router;\n` };
    expect(listed({ "server.ts": server('import notes from "./notes.js";\nimport orders from "./orders";'), ...defaults })).toEqual(both);
    expect(listed({ "server.ts": server('import { notes } from "./notes.js";\nimport { ordersRouter as orders } from "./orders.js";'), "notes.ts": `export { router as notes };\n${esm("router")}`, "orders.ts": esm("ordersRouter").replace("const ordersRouter", "export const ordersRouter") })).toEqual(both);
    expect(listed({ "server.ts": server('import { notes, orders } from "./routes/index.js";'), "routes/index.ts": 'export { default as notes } from "./notes.js";\nexport * from "./orders.js";\n', "routes/notes.ts": defaults["notes.ts"], "routes/orders.ts": esm("orders").replace("const orders", "export const orders") })).toEqual(both);
    expect(listed({ "server.ts": server('import notes from "@/routes/notes";\nimport orders from "@/routes/orders";'), "src/routes/notes.ts": defaults["notes.ts"], "src/routes/orders.ts": defaults["orders.ts"] }).sort()).toEqual([...both].sort());
  });
  it("with a router inside another router", () => {
    const files = { "server.js": `${APP}app.use("/api", require("./routes"));`, "routes/index.js": `${NEW_ROUTER}router.use("/notes", require("./notes"));\nrouter.use("/orders", require("./orders"));\nmodule.exports = router;`, "routes/notes.js": NOTES, "routes/orders.js": NOTES };
    expect(listed(files)).toEqual(both);
    // Two levels, and one router mounted in two places.
    expect(listed({ ...files, "server.js": `${APP}const v1 = express.Router();\nv1.use("/api", require("./routes"));\napp.use("/v1", v1);\napp.use("/v2", v1);` }).sort()).toEqual([...both.map((r) => r.replace(" ", " /v1")), ...both.map((r) => r.replace(" ", " /v2"))].sort());
  });
  it("with middleware before the router", () => {
    expect(listed({ "server.js": `${APP}app.use("/api/notes", requireAuth, limit({ max: 5 }), require("./notes"));\napp.use("/api/orders", [requireAuth], require("./orders"));`, ...two })).toEqual(both);
  });
  it("with more than one router in a file, whatever they're called", () => {
    const code = (a: string, b: string) => `${APP}const ${a} = express.Router();\nconst ${b} = express.Router();\n${a}.get("/:id", ${h});\n${b}.get("/:id", ${h});\n${b}.post("/", ${h});\napp.use("/notes", ${a});\napp.use("/orders", ${b});`;
    for (const [a, b] of [["notesRouter", "ordersRouter"], ["notes", "orders"]] as const) expect(listed({ "server.js": code(a, b) })).toEqual(["GET /notes/{id}", "GET /orders/{id}", "POST /orders"]);
  });
  it("with a function that makes the router, or is given one", () => {
    expect(listed({ "server.js": `${APP}const makeOrders = require("./orders");\napp.use("/api/notes", require("./notes")(db));\napp.use("/api/orders", makeOrders(db));`, "notes.js": `module.exports = (db) => {\n${NOTES.replace("module.exports = router;", "return router;")}};`, "orders.js": `module.exports = function (db) {\n${NOTES.replace("module.exports = router;", "return router;")}};` })).toEqual(both);
    expect(listed({ "server.js": `${APP}const notes = express.Router();\nconst orders = express.Router();\nrequire("./notes")(notes);\nrequire("./notes")(orders);\napp.use("/api/notes", notes);\napp.use("/api/orders", orders);`, "notes.js": `module.exports = (router) => {\n  router.get("/", ${h});\n  router.post("/", ${h});\n  router.get("/:id", ${h});\n};` }).sort()).toEqual([...both].sort());
  });
  it("with types, classes, and a router passed through a function", () => {
    const typed = (type: string) => `import { Router, type Request } from "express";\nconst router: Router${type} = Router({ mergeParams: true });\nrouter.get("/:id", ${h});\nexport default router;\n`;
    expect(listed({ "server.ts": 'import express, { type Express } from "express";\nimport { register } from "./routes.js";\nconst app: Express = express();\nregister(app);', "routes.ts": 'import type { Express } from "express";\nimport notes from "./notes.js";\nimport orders from "./orders.js";\nexport function register(app: Express): void {\n  app.use("/notes", notes);\n  app.use("/orders", orders);\n}', "notes.ts": typed(""), "orders.ts": typed("") })).toEqual(["GET /notes/{id}", "GET /orders/{id}"]);
    const controller = (name: string) => `import { Router } from "express";\nexport class ${name} {\n  public router: Router = Router();\n  constructor() { this.router.get("/:id", this.one); }\n}`;
    expect(listed({ "app.ts": 'import express from "express";\nimport { Notes } from "./notes";\nimport { Orders } from "./orders";\nexport class App {\n  public app = express();\n  constructor() {\n    this.app.use("/notes", new Notes().router);\n    this.app.use("/orders", new Orders().router);\n  }\n}', "notes.ts": controller("Notes"), "orders.ts": controller("Orders") })).toEqual(["GET /notes/{id}", "GET /orders/{id}"]);
    expect(listed({ "server.js": `${APP}const wrap = (r) => r;\napp.use("/api/notes", wrap(require("./notes"))).use("/api/orders", wrap(require("./orders")));`, ...two })).toEqual(both);
  });
  it("not from a comment, and not from middleware or static files", () => {
    expect(listed({ "server.js": `${APP}// app.use("/old", require("./notes"));\n/* app.use("/older", require("./notes")); */\napp.use("/files", express.static("files"));\napp.use("/api", limiter);\napp.use("/api/notes", require("./notes"));\napp.use("/api/orders", require("./orders"));`, ...two })).toEqual(both);
  });
  it("with routes on the app itself beside them", () => {
    const d = read({ "server.js": `${APP}app.get("/health", ${h});\napp.use("/api/notes", require("./notes"));\napp.use("/api/orders", require("./orders"));`, ...two });
    expect(d.routes.map((r) => `${r.method} ${r.path}`).sort()).toEqual(["GET /health", ...both].sort());
    expect(d).toMatchObject({ url: "http://localhost:3000", ready: "/health" });
    expect(d.prefix).toBeUndefined();
  });
  it("takes sign-in and sign-up from the auth router, not the admin's", () => {
    const auth = `${NEW_ROUTER}router.post("/login", ${h});\nrouter.post("/register", ${h});\nmodule.exports = router;`;
    const d = read({ "server.js": `${APP}app.use("/api/admin", require("./admin"));\napp.use("/api/auth", require("./auth"));`, "admin.js": auth, "auth.js": auth });
    expect([d.login?.path, d.signup?.path]).toEqual(["/api/auth/login", "/api/auth/register"]);
  });
});

describe("apps that worked before", () => {
  it("one shared prefix stays on the address, and the routes stay as they're written", () => {
    for (const server of ['app.use("/api", require("./notes"));', 'const api = require("./notes");\napp.use("/api", api);', 'const api = require("./notes");\napp.use("/api", api);\napp.use("/files", express.static("files"));']) {
      const d = read({ "server.js": APP + server, "notes.js": NOTES });
      expect([d.url, d.prefix, d.routes.map((r) => `${r.method} ${r.path}`)]).toEqual(["http://localhost:3000/api", "/api", ["GET /", "POST /", "GET /{id}"]]);
    }
  });
  it("a front page on the app itself changes nothing, and a health check on it gets its own path", () => {
    const server = (route: string) => read({ "server.js": `${APP}app.get("${route}", ${h});\napp.use("/api", require("./notes"));`, "notes.js": NOTES });
    expect([server("/").url, server("/").routes.map((r) => r.path)]).toEqual(["http://localhost:3000/api", ["/", "/", "/{id}"]]);
    // 0.1.1 waited for /api/health here, which never answers.
    expect(server("/health")).toMatchObject({ url: "http://localhost:3000", ready: "/health" });
    expect(server("/health").routes.map((r) => r.path)).toEqual(["/api", "/api", "/api/{id}", "/health"]);
  });
  it("full paths already written in the routes stay as they are", () => {
    const files = { "server.js": `${APP}app.use(require("./notes"));\napp.use(require("./orders"));`, "notes.js": NOTES.replaceAll('"/', '"/api/notes/'), "orders.js": NOTES.replaceAll('"/', '"/api/orders/') };
    const d = read(files);
    expect(d.prefix).toBeUndefined();
    expect(d.routes.map((r) => r.path)).toEqual(["/api/notes/", "/api/notes/", "/api/notes/{id}", "/api/orders/", "/api/orders/", "/api/orders/{id}"]);
  });
});

describe("a mount path that can't be read", () => {
  const UNREAD = 'const BASE = ["", "v9"].join("/");\napp.use("/api/auth", require("./routes/auth"));\napp.use(BASE + "/notes", require("./routes/notes"));';
  it("is said in the report, with where it is, and never guessed", async () => {
    const dir = notesApp(UNREAD);
    const said: string[] = [];
    const first = await runAuto({ cwd: dir, env: {}, log: (l) => said.push(l) });
    expect(said[0]).toContain("2 routes, and 3 more it can't place");
    const skipped = first.map!.result.skipped.filter((s) => s.action.includes("/notes"));
    expect(skipped.map((s) => s.action).sort()).toEqual(["GET ${BASE}/notes", "GET ${BASE}/notes/{id}", "POST ${BASE}/notes"]);
    expect(skipped[0]!.reason).toMatch(/server\.js line 6.*can't read/);
    expect(readFileSync(join(dir, "sentinly/report.html"), "utf8")).toContain("server.js line 6");
    expect(JSON.stringify(configOf(dir))).not.toMatch(/notes/);
    expect(first.map!.written.lock.entries.some((e) => /notes/.test(e.action))).toBe(false);
    // Not news every time.
    expect(await runAuto({ cwd: dir, env: {} })).toMatchObject({ kind: "check", exit: 0 });
  }, 60_000);

  it("stops and names the line when signing up is behind it", async () => {
    const dir = notesApp(UNREAD.replace('"/api/auth"', 'BASE + "/auth"'));
    await expect(runAuto({ cwd: dir, env: {} })).rejects.toThrow(/server\.js line 5/);
    expect(existsSync(join(dir, "sentinly.yml"))).toBe(false);
  }, 60_000);

  it("is still found by trying when everything is behind the one", async () => {
    const dir = notesApp('const BASE = ["", "api"].join("/");\napp.use(BASE, require("./routes"));\napp.get("/health", (req, res) => res.json({ ok: true }));', { "routes/index.js": `${NEW_ROUTER}router.use("/auth", require("./auth"));\nrouter.use("/notes", require("./notes"));\nmodule.exports = router;` });
    const first = await runAuto({ cwd: dir, env: {} });
    expect(configOf(dir).app.url).toBe("http://localhost:3000/api");
    expect(first.map!.written.lock.entries.filter((e) => e.colour === "red").map((e) => e.action)).toContain("GET /notes/{id}");
    expect(first.map!.result.skipped.find((s) => s.action === "GET /health")?.reason).toMatch(/server\.js line 6/);
  }, 60_000);

  it("is never put under another router's path, however it's written", () => {
    const files = { "notes.js": NOTES, "orders.js": NOTES };
    for (const [use, text] of [
      ["app.use(BASE, require('./notes'));", "${BASE}"],
      ["app.use(config.prefix + '/notes', require('./notes'));", "${config.prefix}/notes"],
      ["app.use(process.env.BASE, require('./notes'));", "${process.env.BASE}"],
      ["app.use(process.env.BASE || pick(), require('./notes'));", "${process.env.BASE || pick()}"],
      ["app.use(process.env.PORT || '/x', require('./notes'));", "${process.env.PORT || '/x'}"],
      ["app.use(process.env['HOST'] ?? '/x', require('./notes'));", "${process.env['HOST'] ?? '/x'}"],
      ["app.use(`/${process.env.PORT || '/x'}`, require('./notes'));", "/${process.env.PORT || '/x'}"],
      ["let at = '/a'; if (process.env.B) at = '/b'; app.use(at + '/notes', require('./notes'));", "${at}/notes"],
      ["const settings = { base: '/a' }; settings.base = pick(); app.use(settings.base, require('./notes'));", "${settings.base}"],
      ["app.use(path.join('/api', 'notes'), require('./notes'));", "${path.join('/api', 'notes')}"],
      ["app.use('/(v1|v2)/notes', require('./notes'));", "/(v1|v2)/notes"],
      ["app.use(/notes/, require('./notes'));", "${/notes/}"],
      ["const { basePath } = require('some-config'); app.use(basePath, require('./notes'));", "${basePath}"],
      ["[{ path: '/notes', router: require('./notes') }].filter(wanted).forEach((r) => app.use(r.path, r.router));", ""],
    ] as const) {
      const d = read({ "server.js": `${APP}app.use("/orders", require("./orders"));\n${use}`, ...files });
      expect([use, d.routes.map((r) => `${r.method} ${r.path}`)]).toEqual([use, crud("/orders")]);
      expect(d.hidden!.map((x) => [x.action, x.where])).toEqual(["GET ", "POST ", "GET "].map((m, i) => [`${m}${text || (i === 2 ? "" : "/")}${i === 2 ? "/{id}" : ""}`, "server.js line 4"]));
    }
    // One nobody mounts, as far as can be seen.
    expect(read({ "server.js": `${APP}app.use("/orders", require("./orders"));\napp.use("/more", require("./more"));`, ...files, "more.js": NOTES }).hidden!.map((x) => [x.action, x.where, x.why])[0]).toEqual(["GET /", "notes.js line 2", "unmounted"]);
  });

  const LOOP = 'app.use("/", require("./routes/auth"));\nconst defaultRoutes = [{ path: "/notes", route: require("./routes/notes") }, { path: "/orders", route: require("./routes/orders") }];\ndefaultRoutes.filter(Boolean).forEach((r) => app.use(r.path, r.route));';
  const both = { "routes/orders.js": RECORDS("item", true) };
  it("isn't guessed in a loop either, when the rest is on the app itself", async () => {
    const dir = notesApp(LOOP, both);
    const first = await runAuto({ cwd: dir, env: {} });
    expect(first.map!.result.actions.filter((a) => /^\w+ \/(\{id\})?$/.test(a))).toEqual([]);
    const skipped = first.map!.result.skipped.filter((s) => /server\.js line 6/.test(s.reason));
    expect(skipped.map((s) => s.action).sort()).toEqual(["GET /", "GET /", "GET /{id}", "GET /{id}", "POST /", "POST /"]);
    expect(skipped.filter((s) => s.reason.includes("routes/orders.js"))).toHaveLength(3);
    expect(formatAuto(first)).toContain("6 of your routes weren't tried");
    expect(readFileSync(join(dir, "sentinly/report.html"), "utf8")).toContain("6 of your routes weren't tried");
  }, 60_000);

  it.each([
    ["a folder that's read", `const fs = require("fs");\nfs.readdirSync("./routes").forEach((f) => { const name = f.replace(".js", ""); app.use("/" + name, require("./routes/" + f)); });`],
    ["for … of", `for (const { path, route } of [{ path: "/notes", route: require("./routes/notes") }].slice()) app.use(path, route);`],
  ])("is said for a loop: %s", (_name, use) => {
    const d = read({ "server.js": `${APP}app.post("/login", ${h});\n${use}`, "routes/notes.js": NOTES });
    expect(d.routes.map((r) => `${r.method} ${r.path}`)).toEqual(["POST /login"]);
    expect(d.hidden!.map((x) => x.action)).toEqual(["GET /", "POST /", "GET /{id}"]);
  });

  it("is said for a router that's a member nobody can follow", () => {
    const d = read({ "server.js": `import express from "express";\nimport { v1 } from "./routes/index.js";\nconst app = express();\napp.post("/login", ${h});\napp.use("/api/notes", v1.notes);`, "routes/index.js": 'export * as v1 from "./v1.js";', "routes/v1.js": 'export { default as notes } from "./notes.js";', "routes/notes.js": `${esm("notes")}export default notes;` });
    expect(d.routes.map((r) => `${r.method} ${r.path}`)).toEqual(["POST /login"]);
    expect(d.hidden!.map((x) => [x.action, x.why])).toEqual([["GET /", "unmounted"], ["POST /", "unmounted"], ["GET /{id}", "unmounted"]]);
  });

  it("isn't blamed on a page an installed package serves", () => {
    const d = read({ "server.js": `${APP}const swaggerUi = require("swagger-ui-express");\napp.use("/docs", swaggerUi.serve, swaggerUi.setup({}));\nload(app);`, "routes/notes.js": `${NEW_ROUTER}router.post("/api/login", ${h});\nrouter.get("/api/notes/:id", ${h});\nregistry.add(router);` });
    expect([d.hidden, d.routes.map((r) => `${r.method} ${r.path}`)]).toEqual([undefined, ["POST /api/login", "GET /api/notes/{id}"]]);
  });

  it("finds the hole once the report's advice is followed, and stops listing what's been added", async () => {
    const dir = notesApp('const BASE = ["", "shop"].join("/");\napp.use("/api/auth", require("./routes/auth"));\napp.use(BASE + "/orders", require("./routes/orders"));', { "routes/notes.js": "", ...both });
    const first = await runAuto({ cwd: dir, env: {} });
    const said = first.map!.result.skipped.filter((s) => s.action.includes("orders"));
    expect(said).toHaveLength(3);
    // The list needs no record of its own. The others do.
    expect(said.map((s) => [s.action, /actions\.extra|resources/.exec(s.reason)![0]])).toEqual([["GET ${BASE}/orders", "actions.extra"], ["GET ${BASE}/orders/{id}", "resources"], ["POST ${BASE}/orders", "resources"]]);
    // The example as it's written, with this app's own path and field.
    const example = /resources: (\{.*\})/.exec(said[1]!.reason)![1]!.replaceAll("/your/real/path", "/shop").replace("title:", "item:");
    const file = join(dir, "sentinly.yml");
    const config = configOf(dir);
    config.resources = { ...config.resources, ...parse(example) };
    writeFileSync(file, stringify(config));
    expect(config.resources.orders).toEqual({ create: "POST /shop/orders", body: { item: "{marker}" }, routes: ["GET /shop/orders/{id}"] });
    const again = await runAuto({ cwd: dir, env: {} });
    expect(new Set(again.check!.now.filter((e) => e.colour === "red").map((e) => e.action))).toEqual(new Set(["GET /shop/orders/{id}"]));
    expect(again.check!.result.skipped.filter((s) => /orders/.test(s.action)).map((s) => s.action)).toEqual(["GET ${BASE}/orders"]);
  }, 60_000);

  it("isn't listed once each router's own route has been added", async () => {
    const dir = notesApp(LOOP, both);
    await runAuto({ cwd: dir, env: {} });
    const add = (name: string, field: string) => ({ create: `POST /${name}`, body: { [field]: "{marker}" }, routes: [`GET /${name}/{id}`] });
    const config = configOf(dir);
    const left = async (resources: object, extra: string[]) => {
      writeFileSync(join(dir, "sentinly.yml"), stringify({ ...config, resources, actions: { ...config.actions, extra } }));
      const o = await runAuto({ cwd: dir, env: {} });
      return o.check!.result.skipped.filter((s) => /server\.js line 6/.test(s.reason)).map((s) => `${s.action} ${/routes\/\w+/.exec(s.reason)![0]}`).sort();
    };
    expect(await left({ orders: add("orders", "item") }, [])).toEqual(["GET / routes/notes", "GET / routes/orders", "GET /{id} routes/notes", "POST / routes/notes"]);
    expect(await left({ orders: add("orders", "item"), notes: add("notes", "title") }, ["GET /notes", "GET /orders"])).toEqual([]);
  }, 90_000);

  it("still lists a router nobody has added, and that nobody tried", async () => {
    const auth = AUTH.replace(NEW_ROUTER, "").replaceAll("router.", "app.").replace("../db", "./db").replace("module.exports = app;", "").replace("module.exports = router;", "");
    const records = (field: string, hole: boolean) => RECORDS(field, hole).replace("../db", "../../db");
    const dir = notesApp(`const fs = require("fs");\n${auth}\nfor (const f of fs.readdirSync(__dirname + "/routes/api")) app.use("/api/" + f.replace(".js", ""), require("./routes/api/" + f));`, { "routes/auth.js": "", "routes/notes.js": "", "routes/api/notes.js": records("title", false), "routes/api/orders.js": records("item", true) });
    const first = await runAuto({ cwd: dir, env: {} });
    expect(formatAuto(first)).toContain("6 of your routes weren't tried");
    const config = configOf(dir);
    writeFileSync(join(dir, "sentinly.yml"), stringify({ ...config, resources: { ...config.resources, notes: { create: "POST /api/notes", body: { title: "{marker}" }, routes: ["GET /api/notes", "GET /api/notes/{id}"] } } }));
    const again = await runAuto({ cwd: dir, env: {} });
    expect(again.check!.now.some((e) => e.action === "GET /api/notes/{id}")).toBe(true);
    const left = again.check!.result.skipped.filter((s) => /routes\/api\//.test(s.reason));
    expect(left.map((s) => `${s.action} ${/routes\/api\/\w+/.exec(s.reason)![0]}`).sort()).toEqual(["GET / routes/api/orders", "GET /{id} routes/api/orders", "POST / routes/api/orders"]);
    expect(readFileSync(join(dir, "sentinly/report.html"), "utf8")).toContain("routes/api/orders.js");
  }, 60_000);

  it("is a comment in what init writes", () => {
    const dir = tempDir({ "package.json": PACKAGE, "server.js": `${APP}app.use("/api/orders", require("./orders"));\napp.use(\`/\${v}/notes\`, require("./notes"));`, "notes.js": NOTES, "orders.js": NOTES });
    runInit(dir, { roles: ["user"] });
    const text = readFileSync(join(dir, "sentinly.yml"), "utf8");
    expect(text).toContain("POST /api/orders");
    expect(text).toMatch(/#.*GET \/\$\{v\}\/notes\/\{id\}.*server\.js line 4/);
  });
});

describe("a sentinly.yml from before", () => {
  it("with routes relative to one prefix still says nothing changed", async () => {
    const files = { "routes/index.js": `${NEW_ROUTER}router.use(require("./auth"));\nrouter.use(require("./notes"));\nmodule.exports = router;`, "routes/notes.js": RECORDS("title", true, "").replaceAll('("/"', '("/notes", requireAuth').replace('("/:id"', '("/notes/:id", requireAuth') };
    const dir = notesApp('app.use("/api", require("./routes"));', files);
    await runAuto({ cwd: dir, env: {} });
    expect(configOf(dir)).toMatchObject({ app: { url: "http://localhost:3000/api" }, resources: { notes: { create: "POST /notes" } } });
    // A health check on the app itself: 0.1.1 read it as being under /api, and listed it like that.
    const server = join(dir, "server.js");
    writeFileSync(server, readFileSync(server, "utf8").replace('app.use("/api"', 'app.get("/health", (req, res) => res.json({ ok: true }));\napp.use("/api"'));
    const yml = join(dir, "sentinly.yml");
    writeFileSync(yml, readFileSync(yml, "utf8").replace(/^actions:.*$/m, "actions:\n  ignore: [GET /health]"));
    const again = await runAuto({ cwd: dir, env: {} });
    expect([again.exit, again.check!.changes, again.check!.result.fresh ?? []]).toEqual([0, [], []]);
    // A router that's really new is noticed, whatever its routes look like.
    writeFileSync(join(dir, "routes/orders.js"), RECORDS("item", false));
    writeFileSync(server, readFileSync(server, "utf8").replace("app.listen", 'app.use("/api/orders", require("./routes/orders"));\napp.listen'));
    const more = await runAuto({ cwd: dir, env: {} });
    expect((more.check!.result.fresh ?? []).slice().sort()).toEqual(["GET /orders", "GET /orders/{id}", "POST /orders"]);
  }, 60_000);
});

describe("guessing what's public", () => {
  const guess = (server: string, more: Record<string, string> = {}) => publicGuesser(tempDir({ "package.json": PACKAGE, "server.js": APP + server, "notes.js": NOTES, "orders.js": NOTES, ...more }), ".");
  it("counts a sign-in check on the mount, or before it, for that router alone", () => {
    const ask = guess('app.use("/api/notes", requireAuth, require("./notes"));\napp.use("/api/orders", require("./orders"));');
    expect(ask("GET /api/notes")).toMatchObject({ public: false, reason: expect.stringContaining("requireAuth") });
    expect(ask("GET /api/orders").reason).not.toContain("requireAuth");
    const before = guess('app.use("/api/orders", require("./orders"));\napp.use("/api/notes", requireAuth);\napp.use("/api/notes", require("./notes"));');
    expect(before("GET /api/notes").reason).toContain("requireAuth");
    expect(before("GET /api/orders").reason).not.toContain("requireAuth");
  });
  it("reads each route's own comment", () => {
    const ask = guess('app.use("/api/notes", require("./notes"));\napp.use("/api/orders", require("./orders"));', { "orders.js": NOTES.replace('router.get("/"', '// Public on purpose.\nrouter.get("/"') });
    expect(ask("GET /api/orders")).toMatchObject({ public: true, confidence: "high" });
    expect(ask("GET /api/notes").confidence).toBe("low");
  });
});

describe("a mount path from a list, a setting or a name", () => {
  const paths = (files: Record<string, string>) => read(files).routes.map((r) => `${r.method} ${r.path}`).sort();
  const files = { "notes.js": NOTES, "orders.js": NOTES };
  const two = [...crud("/v1/notes"), ...crud("/orders")].sort();
  it.each([
    ["pairs, in for … of", "for (const [at, r] of [['/v1/notes', require('./notes')], ['/orders', require('./orders')]]) app.use(at, r);"],
    ["Object.entries", "const all = { '/v1/notes': require('./notes'), '/orders': require('./orders') };\nfor (const [at, r] of Object.entries(all)) { app.use(at, r); }"],
    ["Object.entries, with the file's name", "Object.entries({ '/v1/notes': 'notes', '/orders': 'orders' }).forEach(([at, file]) => app.use(at, require('./' + file)));"],
    ["objects, with other names", "const routes = [{ path: '/v1/notes', route: require('./notes') }, { path: '/orders', route: require('./orders') }];\nroutes.forEach(({ path: at, route }) => { app.use(at, route); });"],
    ["objects, by one name", "const routes = [{ path: '/notes', route: require('./notes') }];\nroutes.forEach((r) => app.use(`/v1${r.path}`, r.route));\napp.use('/orders', require('./orders'));"],
    ["names", "for (const name of ['v1/notes', 'orders']) app.use('/' + name, require(`./${name.split('/').pop()}`));"],
    ["a name from another file", "const { API } = require('./paths');\napp.use(API.v1 + '/notes', require('./notes'));\napp.use(API.orders, require('./orders'));"],
    ["a name made of another", "const V = '/v1';\nconst NOTES = `${V}/notes`;\napp.use(NOTES, require('./notes'));\napp.use('/orders/', require('./orders'));"],
    ["settings with a default", "const base = process.env.API_BASE ?? '/v1';\napp.use(`${base}/notes`, require('./notes'));\napp.use(process.env['ORDERS_AT'] || '/orders', require('./orders'));"],
  ])("is read: %s", (name, use) => {
    const got = paths({ "server.js": `${APP}${use}`, ...files, "paths.js": "const ROOT = '/v1';\nmodule.exports = { API: { v1: ROOT, orders: '/orders' } };" });
    // A file's name that's worked out when the app runs isn't guessed.
    expect(got).toEqual(name === "names" ? [] : two);
  });

  it("reads a route's own path the same way, and keeps the ones it can't", () => {
    const d = read({ "server.js": `${APP}const API = process.env.API_BASE || "/v1";\napp.get(\`\${API}/notes/:id\`, ${h});\napp.post(\`\${API}/login\`, ${h});\napp.get(\`\${pick()}/more\`, ${h});\napp.get(API + "/more/", ${h});\nconst map = new Map();\nmap.get(API, 1);` });
    expect(d.routes.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /v1/notes/{id}", "POST /v1/login", "GET /v1/more"]);
    expect([d.dynamic, d.defaults]).toEqual([["GET ${pick()}/more"], { API_BASE: "/v1" }]);
  });

  it("reads router.route(path) and what's chained to it, with its sign-in check", () => {
    const d = read({ "server.js": `${APP}const notes = express.Router();\nconst ONE = "/:id";\nnotes.route("/").get(${h}).post(${h});\nnotes\n  .route(ONE) // each\n  .all(requireAuth)\n  .get(${h})\n  .put(valid, ${h})\n  .delete(${h});\napp.use("/notes", notes);\napp.route("/health").get(${h});\nconst plan = trip.route("/a").get("b");` });
    expect(d.routes.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /notes", "POST /notes", "GET /notes/{id}", "PUT /notes/{id}", "DELETE /notes/{id}", "GET /health"]);
    const dir = tempDir({ "package.json": PACKAGE, "server.js": `${APP}app.route("/reports").all(requireAuth).get((req, res) => res.json(all));\napp.route("/news").get((req, res) => res.json(news));` });
    const ask = publicGuesser(dir, ".");
    expect([ask("GET /reports").public, ask("GET /reports").reason]).toEqual([false, expect.stringContaining("requireAuth")]);
    expect(ask("GET /news").reason).not.toContain("requireAuth");
  });

  it("only remembers settings that are in a path", () => {
    const d = read({ "server.js": `${APP}const PORT = process.env.PORT || 3000;\nconst title = process.env.TITLE || "/notes";\napp.use(process.env.ORDERS_AT || "/orders", require("./orders"));`, ...files });
    expect(d.defaults).toEqual({ ORDERS_AT: "/orders" });
  });

  it("finds sign-in under a setting and the hole in a list, keeps the setting for the copy, and says so in init", async () => {
    const dir = notesApp('app.use(process.env.AUTH_PATH ?? "/api/auth", require("./routes/auth"));\nfor (const [at, name] of Object.entries({ "/notes": "notes" })) app.use(at, require("./routes/" + name));');
    const first = await runAuto({ cwd: dir, env: {} });
    expect(configOf(dir)).toMatchObject({ start: { env: { AUTH_PATH: "/api/auth" } }, accounts: { signup: expect.stringMatching(/^POST \/api\/auth\//) } });
    expect(first.map!.written.lock.entries.filter((e) => e.colour === "red").map((e) => e.action)).toContain("GET /notes/{id}");
    // Set to something else where it's run from: the copy still has the path these routes were read with.
    expect(await runAuto({ cwd: dir, env: { AUTH_PATH: "/other" } })).toMatchObject({ kind: "check", exit: 0 });
    const other = notesApp('app.use(process.env.AUTH_PATH ?? "/api/auth", require("./routes/auth"));\napp.use("/notes", require("./routes/notes"));');
    runInit(other, { roles: ["user"] });
    expect(readFileSync(join(other, "sentinly.yml"), "utf8")).toContain('# AUTH_PATH is in some of these paths. They\'re written for its default, "/api/auth". If you set it, change them.');
  }, 60_000);
});
