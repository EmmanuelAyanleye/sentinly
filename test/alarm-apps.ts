// Three small apps for what isn't an alarm, each with something next to it that is.
import { ROUTER_MAIN, smallApp } from "./small-app.js";

const readme = (rows: Array<[string, string]>) => ({ "README.md": `| Route | Who |\n|---|---|\n${rows.map(([r, w]) => `| \`${r}\` | ${w} |`).join("\n")}\n` });

/** A public list, and an order anyone can place, which answers with a tracking token. HOLES: anyone signed in can read any order, token and all, and every label has the app's own key and its courier's. */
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
app.get("/orders/:id/label", (req, res) => {
  const order = orders.find((o) => o.id === Number(req.params.id) && req.user && o.owner === req.user.id);
  return order ? res.json(200, { print: "A6", carrier_secret: "made-up-carrier-key", courier: { id: order.id, name: "Sam", api_token: "made-up-sam-key-" + order.id } }) : res.json(404, {});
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

/**
 * Leaks that look like something fine: a board that names its posters only to members, a list of
 * those members, the app's own key and a helper's in the caller's own task, keys in odd shapes, and
 * answers whose field names are session ids. Next to them, a share link that is the caller's own.
 */
export const leakyApp = () =>
  smallApp(
    ROUTER_MAIN(`
const tasks = [];
// 2, 1, 4, 3, …: the first member's task has the second member's number, and the other way round.
const nextId = () => (tasks.length ^ 1) + 1;
const key = () => Math.random().toString(36).slice(2).padEnd(16, "k7");
const APP_KEY = "made-up-app-key", SAMS_KEY = "made-up-sam-key";
const mine = (req) => tasks.find((t) => t.id === Number(req.params.id) && t.owner === req.user?.id);
const member = (handler) => (req, res) => (req.user ? handler(req, res) : res.json(401, {}));
const own = (handler) => (req, res) => (mine(req) ? handler(mine(req), res, req) : res.json(404, {}));
app.post("/tasks", member((req, res) => {
  const { title } = req.body;
  if (!title) return res.json(400, { error: "title is needed" });
  const task = { id: nextId(), title, share_token: key(), owner: req.user.id };
  tasks.push(task);
  res.json(201, { ...task, mail_secret: "made-up-mail-key" });
}));
app.get("/settings", member((req, res) => res.json(200, { theme: "dark", map_token: "made-up-map-key" })));
app.post("/badges", member((req, res) => res.json(201, { badge: { map_token: "made-up-map-key", door_token: key() } })));
app.get("/me", member((req, res) => res.json(200, { email: req.user.email, api_token: "at-" + req.user.id + "-k2j4h5", app_secret: "made-up-settings-key", password_hash: "$2b$10$" + req.user.id })));
app.get("/tasks/:id", own((task, res) => res.json(200, task)));
app.get("/tasks/:id/receipt", own((task, res) => res.json(200, { total: 5, stripe_secret: APP_KEY })));
app.get("/tasks/:id/helper", own((task, res) => res.json(200, { title: task.title, assigned: { name: "Sam", api_token: SAMS_KEY } })));
app.get("/tasks/:id/share", own((task, res) => res.json(200, { link: { share_token: task.share_token }, owner: { id: task.owner, share_token: task.share_token } })));
app.get("/tasks/:id/people", own((task, res, req) => res.json(200, { title: task.title, owner: { id: task.owner, api_token: "at-" + task.owner + "-k2j4h5" }, sender: { email: req.user.email, api_token: "at-" + task.owner + "-k2j4h5" } })));
// Somebody else's key, next to the caller's own things. The other member's id is the caller's plus or minus one.
const other = (req) => users.find((u) => u.id !== req.user.id && Math.ceil(u.id / 2) === Math.ceil(req.user.id / 2)) ?? { id: 99 };
const session = (id) => "session-of-" + id + "-k2j4h5";
app.get("/tasks/:id/swap", own((task, res, req) => res.json(200, { id: task.id, last_editor: { id: other(req).id, session_token: session(other(req).id) } })));
app.get("/tasks/:id/watching", own((task, res) => res.json(200, { id: task.id, watchers: [{ id: 900, access_token: "watching-" + task.id + "-k2j4h5" }] })));
app.get("/tasks/:id/flat", own((task, res) => res.json(200, { id: task.id, helper_name: "Sam", helper_api_token: "helping-" + task.id + "-k2j4h5" })));
app.get("/tasks/:id/camel", own((task, res) => res.json(200, { id: task.id, courierId: 900, courierTokens: { access: "riding-" + task.id + "-k2j4h5" } })));
app.get("/tasks/:id/device", own((task, res) => res.json(200, { id: task.id, tablet: { id: 900, access_token: "tablet-" + task.id + "-k2j4h5" } })));
app.get("/tasks/:id/runner", own((task, res) => res.json(200, { id: 900, access_token: "running-" + task.id + "-k2j4h5" })));
app.get("/tasks/:id/customer", own((task, res, req) => res.json(200, { id: task.id, customer_id: other(req).id, customer_token: "buying-" + task.id + "-k2j4h5" })));
app.get("/tasks/:id/courier", own((task, res) => res.json(200, { name: "Sam", door_token: "riding-" + task.id + "-k2j4h5" })));
app.get("/tasks/:id/latest", own((task, res) => res.json(200, { data: { id: 900, access_token: "latest-" + task.id + "-k2j4h5" } })));
app.get("/tasks/:id/editor", own((task, res) => res.json(200, { id: task.id, last_editor: { nick: "Sam", door_token: "editing-" + task.id + "-k2j4h5" } })));
app.get("/tasks/:id/bare", own((task, res) => res.json(200, { id: task.id, editor_token: "bare-" + task.id + "-k2j4h5" })));
// The task has the other member's number, so the number alone can't say whose this is.
app.get("/tasks/:id/kiosk", own((task, res, req) => res.json(200, { id: task.id, kiosk: task.id === other(req).id ? { id: task.id, access_token: "kiosk-" + task.id + "-k2j4h5" } : null })));
app.get("/tasks/:id/badge", own((task, res) => res.json(200, { id: task.id, badge: { id: 900, task_id: task.id, access_token: "badge-" + task.id + "-k2j4h5" } })));
// A tablet with the number of another task of the caller's.
const first = (req) => tasks.find((t) => t.owner === req.user.id);
app.get("/tasks/:id/tablet", own((task, res, req) => {
  const another = tasks.find((t) => t.owner === req.user.id && t.id !== task.id && !users.some((u) => u.id === t.id));
  res.json(200, { id: task.id, tablet: another ? { id: another.id, access_token: "wall-" + task.id + "-k2j4h5" } : null });
}));
// And the caller's own, in the same shapes.
app.get("/tasks/:id/mine", own((task, res, req) => res.json(200, {
  id: task.id, last_editor: { id: req.user.id, session_token: "mine-1-" + task.id + "-k2j4h5" }, helper_id: req.user.id, helper_api_token: "mine-2-" + task.id + "-k2j4h5",
  customer_token: "mine-3-" + task.id + "-k2j4h5", client_secret: "mine-4-" + task.id + "-k2j4h5", phone: { id: 900, user_id: req.user.id, access_token: "mine-5-" + task.id + "-k2j4h5" },
  link: { id: 77, task_id: task.id, share_token: "mine-6-" + task.id + "-k2j4h5" }, task: { id: first(req).id, edit_token: "mine-7-" + task.id + "-k2j4h5" },
  // With another member's number, it could just as well be that member's: see kiosk.
  ...(users.some((u) => u.id === task.id) ? {} : { door: { id: task.id, access_token: "mine-8-" + task.id + "-k2j4h5" } }),
})));
// A payment made along with the order has a new id of its own. So does the runner it's given to.
app.post("/orders", member((req, res) => res.json(201, { id: 5, payment: { id: "pay-" + key(), client_secret: key() } })));
app.post("/errands", member((req, res) => res.json(201, { id: 5, runner: { id: 900, access_token: key() }, scooter: { id: 900, refresh_token: key() } })));
// Ids that are text don't run into each other, so a note's parent is known by its id alone.
const notes = [];
const myNote = (req) => notes.find((n) => n.id === req.params.id && n.owner === req.user?.id);
app.post("/notes", member((req, res) => {
  if (!req.body.title) return res.json(400, { error: "title is needed" });
  notes.push({ id: "note-" + key(), title: req.body.title, owner: req.user.id });
  res.json(201, notes.at(-1));
}));
app.get("/notes/:id", (req, res) => (myNote(req) ? res.json(200, myNote(req)) : res.json(404, {})));
app.post("/notes/:id/copy", (req, res) => {
  if (!myNote(req)) return res.json(404, {});
  notes.push({ ...myNote(req), id: "note-" + key() });
  res.json(201, { note_id: notes.at(-1).id });
});
app.get("/notes/:id/parent", (req, res) => (myNote(req) ? res.json(200, { id: req.params.id, parent: { id: notes.find((n) => n.owner === req.user.id).id, share_token: "parent-of-" + req.params.id }, task: { id: first(req).id, edit_token: "task-of-" + req.params.id } }) : res.json(404, {})));
app.post("/tasks/:id/copy", own((task, res, req) => {
  const copy = { ...task, id: nextId(), share_token: key() };
  tasks.push(copy);
  res.json(201, { task_id: copy.id });
}));
app.get("/board", (req, res) => res.json(200, tasks.map((t) => ({ title: t.title, ...(req.user ? { email: users.find((u) => u.id === t.owner).email } : {}) }))));
app.get("/people", member((req, res) => res.json(200, users.map((u) => ({ email: u.email })))));
app.get("/team", member((req, res) => res.json(200, users.map((u) => ({
  id: u.id,
  tokens: { access: "acc-" + u.id + "-k2j4h5", refresh: "ref-" + u.id + "-k2j4h5" },
  api_key: { value: "val-" + u.id + "-k2j4h5", label: "my-laptop-key" },
  password: { salt: "s" + u.id, value: "v" + u.id },
  reset_token: String(100006 + u.id),
  session_tokens: { ["sess_" + key()]: key() },
})))));
app.get("/online", member((req, res) => res.json(200, Object.fromEntries(users.map((u) => ["sess_" + key(), { email: u.email }])))));
// Keys that happen to look like words, and one all by itself.
app.get("/sessions", member((req, res) => res.json(200, Object.fromEntries(users.map((u, i) => [["fabtzrrerow", "maple", "lantern", "harbour", "meadow", "pebble"][i % 6] + "", { email: u.email }])))));
app.get("/session", member((req, res) => res.json(200, { ["sess_" + key()]: { email: users.at(-1).email } })));
const visits = [];
app.get("/visits/recent", (req, res) => res.json(200, visits.filter((v) => !v.by)));
app.post("/visits", (req, res) => {
  visits.push({ visitor_token: key(), by: req.user?.id });
  res.json(201, { pass: visits.at(-1) });
});
app.post("/ping", (req, res) => res.json(200, { visitor_token: key() }));
`),
    readme([["GET /board", "Anyone"], ["GET /visits/recent", "Anyone"], ["POST /visits", "Anyone"], ["POST /ping", "Anyone"]]),
  );
