// A small Node app with no packages, laid out the way Sentinly reads one: routes on `app`,
// a dev script, and its data in memory or a SQLite file.
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./helpers.js";

export const ROUTER = `
import { createServer } from "node:http";
const routes = [];
const add = (method) => (path, handler) => routes.push({ method, re: new RegExp("^" + path.replace(/:[^/]+/g, "([^/]+)") + "$"), names: [...path.matchAll(/:([^/]+)/g)].map((m) => m[1]), handler });
export const app = { get: add("GET"), post: add("POST"), patch: add("PATCH"), delete: add("DELETE") };
const sessions = new Map();
export const signIn = (res, user) => { const sid = Math.random().toString(36).slice(2).padEnd(20, "x"); sessions.set(sid, user); res.setHeader("Set-Cookie", "sid=" + sid + "; HttpOnly"); };
export const server = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", async () => {
    res.json = (status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    const path = req.url.split("?")[0];
    try { req.body = raw ? JSON.parse(raw) : {}; } catch { return res.json(400, { error: "bad JSON" }); }
    req.user = sessions.get(/sid=([^;]+)/.exec(req.headers.cookie ?? "")?.[1]);
    for (const r of routes) {
      const m = r.method === req.method && r.re.exec(path);
      if (!m) continue;
      req.params = Object.fromEntries(r.names.map((n, i) => [n, m[i + 1]]));
      try { return await r.handler(req, res); } catch (e) { return res.json(500, { error: String(e.message) }); }
    }
    res.json(404, { error: "no such route" });
  });
});
`;

/** Sign-up and sign-in, and whatever routes come after. */
export const ROUTER_MAIN = (routes: string) => `
import { app, server, signIn } from "./router.js";
const users = [];
app.get("/health", (req, res) => res.json(200, { ok: true }));
app.post("/signup", (req, res) => {
  const { email, password, name } = req.body;
  if (!email || !name || String(password).length < 8) return res.json(400, { error: "name, email and password are needed" });
  const user = { id: users.length + 1, email, password, name };
  users.push(user);
  res.json(201, { member: { id: user.id, email } });
});
app.post("/login", (req, res) => {
  const { email, password } = req.body;
  const user = users.find((u) => u.email === email && u.password === password);
  if (!user) return res.json(401, { error: "wrong" });
  signIn(res, user);
  res.json(200, { ok: true });
});
${routes}
server.listen(process.env.PORT ?? 3000);
`;

/** Users who sign up, and tasks. HOLE: anyone signed in can delete anyone's task. */
export const TASKS = (extra = "", listen = "server.listen(process.env.PORT ?? 3000)") => `
import { app, server, signIn } from "./router.js";
${extra}
const users = [], tasks = [];
app.get("/health", (req, res) => res.json(200, { ok: true }));
app.post("/signup", (req, res) => {
  const { email, password, name } = req.body;
  if (!email || !name || String(password).length < 8) return res.json(400, { error: "name, email and password are needed" });
  const user = { id: users.length + 1, email, password, name };
  users.push(user);
  res.json(201, { member: { id: user.id, email } });
});
app.post("/login", (req, res) => {
  const { email, password } = req.body;
  const user = users.find((u) => u.email === email && u.password === password);
  if (!user) return res.json(401, { error: "wrong" });
  signIn(res, user);
  res.json(200, { ok: true });
});
app.get("/tasks", (req, res) => (req.user ? res.json(200, tasks.filter((t) => t.owner === req.user.id)) : res.json(401, {})));
app.post("/tasks", (req, res) => {
  if (!req.user) return res.json(401, {});
  const { title, priority, hours } = req.body;
  if (!["low", "high"].includes(priority)) return res.json(422, { error: "priority must be low or high" });
  if (typeof hours !== "number") return res.json(422, { error: "hours must be a number" });
  const task = { id: tasks.length + 1, title, priority, hours, owner: req.user.id };
  tasks.push(task);
  res.json(201, { task });
});
app.get("/tasks/:id", (req, res) => {
  const task = tasks.find((t) => t && t.id === Number(req.params.id));
  if (!req.user) return res.json(401, {});
  return task && task.owner === req.user.id ? res.json(200, { task }) : res.json(404, {});
});
app.delete("/tasks/:id", (req, res) => {
  if (!req.user) return res.json(401, {});
  const at = tasks.findIndex((t) => t && t.id === Number(req.params.id));
  if (at === -1) return res.json(404, {});
  tasks[at] = undefined;
  res.json(200, { deleted: true });
});
${listen};
`;

export function smallApp(main: string, files: Record<string, string> = {}): string {
  const dir = realpathSync(tempDir({
    "package.json": JSON.stringify({ name: "small", type: "module", scripts: { dev: "node src/main.js" } }),
    "src/router.js": ROUTER,
    "src/main.js": main,
    ...files,
  }));
  mkdirSync(join(dir, "node_modules", "left-pad"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "left-pad", "index.js"), "module.exports = 1;\n");
  return dir;
}
