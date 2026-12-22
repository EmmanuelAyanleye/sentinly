// Three small apps for what isn't an alarm, each with something next to it that is.
import { ROUTER_MAIN, smallApp } from "./small-app.js";

const readme = (rows: Array<[string, string]>) => ({ "README.md": `| Route | Who |\n|---|---|\n${rows.map(([r, w]) => `| \`${r}\` | ${w} |`).join("\n")}\n` });

/** A public list, and an order anyone can place, which answers with a tracking token. HOLE: anyone signed in can read any order, token and all. */
export const trackingApp = () =>
  smallApp(
    ROUTER_MAIN(`
const lamps = [], orders = [];
const key = () => Math.random().toString(36).slice(2).padEnd(16, "k");
app.get("/lamps", (req, res) => res.json(200, lamps));
app.post("/lamps", (req, res) => {
  if (!req.user) return res.json(401, {});
  const { title } = req.body;
  if (!title) return res.json(400, { error: "title is needed" });
  const lamp = { id: lamps.length + 1, title };
  lamps.push(lamp);
  res.json(201, lamp);
});
app.post("/orders", (req, res) => {
  const { note } = req.body;
  if (!note) return res.json(400, { error: "note is needed" });
  const order = { id: orders.length + 1, note, tracking_token: key(), receipt: { number: "R" + orders.length, secret: key() }, owner: req.user?.id };
  orders.push(order);
  res.json(201, order);
});
app.get("/orders/:id", (req, res) => {
  if (!req.user) return res.json(401, {});
  const order = orders.find((o) => o.id === Number(req.params.id));
  return order ? res.json(200, order) : res.json(404, {});
});
`),
    readme([["GET /lamps", "Anyone"], ["POST /orders", "Anyone"]]),
  );

/** Jobs anyone can see, a digest that repeats only what's public, and a feed that adds the poster's email. */
export const mixedApp = () =>
  smallApp(
    ROUTER_MAIN(`
const jobs = [];
app.get("/jobs", (req, res) => res.json(200, { items: jobs.map(({ id, title }) => ({ id, title })) }));
app.post("/jobs", (req, res) => {
  if (!req.user) return res.json(401, {});
  const { title, memo } = req.body;
  if (!title || !memo) return res.json(400, { error: "title and memo are needed" });
  const job = { id: jobs.length + 1, title, memo, by: req.user.email };
  jobs.push(job);
  res.json(201, job);
});
app.get("/digest", (req, res) => (req.user ? res.json(200, { count: jobs.length, newest: jobs.map((j) => ({ job_title: j.title })) }) : res.json(401, {})));
app.get("/feed", (req, res) => (req.user ? res.json(200, jobs.map((j) => ({ job: { title: j.title }, poster_email: j.by }))) : res.json(401, {})));
app.get("/jobs/:id", (req, res) => {
  const job = jobs.find((j) => j.id === Number(req.params.id));
  return job ? res.json(200, { id: job.id, title: job.title }) : res.json(404, {});
});
`),
    readme([["GET /jobs", "Anyone"], ["GET /jobs/:id", "Anyone"]]),
  );

/**
 * Posts only their owner can tidy, which does nothing until a post has remarks. Next to it: a nudge
 * that says yes to anyone, and an edit that says yes and keeps the old title.
 */
export const nothingToDoApp = () =>
  smallApp(
    ROUTER_MAIN(`
const posts = [];
const mine = (req) => posts.find((p) => p.id === Number(req.params.id) && p.owner === req.user?.id);
app.post("/posts", (req, res) => {
  if (!req.user) return res.json(401, {});
  const { title } = req.body;
  if (!title) return res.json(400, { error: "title is needed" });
  const post = { id: posts.length + 1, title, remarks: [], owner: req.user.id };
  posts.push(post);
  res.json(201, post);
});
app.get("/posts/:id", (req, res) => (mine(req) ? res.json(200, mine(req)) : res.json(404, {})));
app.post("/posts/:id/tidy", (req, res) => {
  const post = mine(req);
  if (!post) return res.json(403, {});
  post.remarks = [];
  res.json(200, { ok: true });
});
app.post("/posts/:id/nudge", (req, res) => (req.user ? res.json(200, { ok: true }) : res.json(401, {})));
app.patch("/posts/:id", (req, res) => {
  const { title } = req.body;
  if (!title) return res.json(400, { error: "title is needed" });
  return mine(req) ? res.json(200, { ok: true }) : res.json(403, {});
});
`),
  );
