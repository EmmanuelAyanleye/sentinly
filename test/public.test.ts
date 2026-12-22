// What's public on purpose: the guess, its reasons, and never taking a hole for one.
import { describe, expect, it } from "vitest";
import { decide, publicGuesser } from "../src/copy/public.js";
import { tempDir } from "./helpers.js";

const app = (routes: string, files: Record<string, string> = {}) =>
  tempDir({ "package.json": "{}", "src/app.js": `import express from "express";\nconst app = express();\n${routes}\n`, ...files });
const guess = (action: string, routes: string, files: Record<string, string> = {}, seen = {}) => publicGuesser(app(routes, files), ".")(action, seen);

const OPEN = `app.get("/items", (req, res) => res.json(list()));`;
const SURE_YES = { public: true, confidence: "high" };
const SURE_NO = { public: false, confidence: "high" };
const UNSURE = { public: false, confidence: "low" };

describe("guessing what's public on purpose", () => {
  it("is never sure from a missing sign-in check alone: that's what a hole looks like", () => {
    const g = guess("GET /items", OPEN);
    expect(g).toMatchObject(UNSURE);
    expect(g.reason).toContain("no sign-in check on this route");
  });

  it("reads the OpenAPI security field", () => {
    const spec = (security: string) => ({ "openapi.yaml": `openapi: 3.0.0\npaths:\n  /items:\n    get:\n      ${security}\n      responses: {}\n` });
    expect(guess("GET /items", OPEN, spec("security: []"))).toMatchObject({ ...SURE_YES, reason: expect.stringContaining("openapi.yaml says it needs no sign-in (security: [])") });
    expect(guess("GET /items", OPEN, spec("security: [{ cookie: [] }]"))).toMatchObject({ ...SURE_NO, reason: "openapi.yaml says it needs signing in" });
    // Left out, it says nothing.
    expect(guess("GET /items", OPEN, spec("summary: x"))).toMatchObject(UNSURE);
  });

  it("reads the README: tables, sentences and headings", () => {
    const readme = (text: string) => guess("GET /items", OPEN, { "README.md": text });
    expect(readme("| Route | Who |\n|---|---|\n| `GET /items` | Anyone |")).toMatchObject({ ...SURE_YES, reason: expect.stringContaining('README.md says "Anyone"') });
    expect(readme("| Route | Who |\n|---|---|\n| `GET /items` | Members |")).toMatchObject(SURE_NO);
    expect(readme("`GET /items` works without an account.")).toMatchObject(SURE_YES);
    expect(readme("## Catalogue\n\nPublic, no login.\n\n- `GET /items`")).toMatchObject(SURE_YES);
    expect(readme("## Catalogue\n\nPublic, no login.\n\n## Yours\n\n- `GET /items`")).toMatchObject(UNSURE);
    // It names no route, so it only points the way.
    expect(readme("Anyone can browse the items without signing in.")).toMatchObject({ ...UNSURE, reason: expect.stringContaining("nothing says outright that it's public") });
  });

  it("isn't fooled by docs or comments that own up to a hole", () => {
    const create = `// HOLE: no sign-in required to make one.\napp.post("/items", (req, res) => res.status(201).json(make(req.body)));`;
    expect(guess("POST /items", create)).toMatchObject(SURE_NO);
    expect(guess("POST /items", create, { "HOLES.md": "| Hole | Route |\n|---|---|\n| No sign-in required | `POST /items` |" }).public).toBe(false);
    expect(guess("POST /items", `// TODO: add an auth check\n${create.split("\n")[1]}`, { "README.md": "`POST /items` needs no login" })).toMatchObject(UNSURE);
  });

  it("says no when the route has a guard that let someone through, or the answer looks private", () => {
    expect(guess("GET /items", `app.get("/items", requireAuth, (req, res) => res.json(list()));`)).toMatchObject({ ...SURE_NO, reason: expect.stringContaining("(requireAuth)") });
    expect(guess("GET /items", `app.use(requireAuth);\n${OPEN}`)).toMatchObject(SURE_NO);
    expect(guess("GET /items", `app.get("/items", rateLimit(5), (req, res) => res.json(list()));`)).toMatchObject(UNSURE);
    // Docs that say public, and an answer with a token in it: a person has to look.
    expect(guess("GET /items", OPEN, { "README.md": "`GET /items` needs no login" }, { privateFields: true })).toMatchObject(UNSURE);
  });

  it("never takes a change to a record for public without asking", () => {
    const patch = `app.patch("/items/:id", (req, res) => res.json(change(req)));`;
    expect(guess("PATCH /items/{id}", patch)).toMatchObject(SURE_NO);
    expect(guess("PATCH /items/{id}", patch, { "README.md": "`PATCH /items/:id` needs no login" })).toMatchObject(UNSURE);
  });

  it("goes by the pages that call it", () => {
    const routes = (inside: string) => ({
      "web/src/App.jsx": `import { Routes, Route } from "react-router-dom";\nexport default () => (<Routes>\n${inside}\n<Route element={<RequireAuth />}>\n<Route path="/desk" element={<Desk />} />\n</Route>\n</Routes>);`,
      "web/src/pages/Catalogue.jsx": `import { api } from "../api.js";\nexport const Catalogue = () => { api.listItems(); };`,
      "web/src/pages/Desk.jsx": `export const Desk = () => null;`,
      "web/src/api.js": `export const api = {\n  listItems: () => request("GET", "/items"),\n};`,
    });
    const open = guess("GET /items", OPEN, routes(`<Route path="/" element={<Catalogue />} />`));
    expect(open).toMatchObject({ ...UNSURE, reason: expect.stringContaining("called from web/src/pages/Catalogue.jsx, a page anyone can open") });
    const closed = routes("");
    closed["web/src/App.jsx"] = closed["web/src/App.jsx"].replace(`<Route path="/desk"`, `<Route path="/c" element={<Catalogue />} />\n<Route path="/desk"`);
    expect(guess("GET /items", OPEN, closed)).toMatchObject({ ...UNSURE, reason: expect.stringContaining("behind a sign-in") });
  });

  it("asks when the signs disagree", () => {
    const g = guess("GET /items", OPEN, { "README.md": "`GET /items` needs no login", "docs/API.md": "| Route | Auth |\n|---|---|\n| `GET /items` | owner |" });
    expect(g).toMatchObject(UNSURE);
    expect(g.reason).toMatch(/the signs disagree: .*README\.md.*docs\/API\.md/);
  });

  it("goes by plain names", () => {
    expect(guess("GET /health", `app.get("/health", (req, res) => res.json({}));`)).toMatchObject(SURE_YES);
    expect(guess("GET /admin/items", `app.get("/admin/items", (req, res) => res.json(list()));`)).toMatchObject(SURE_NO);
    expect(guess("GET /invoices", `app.get("/invoices", (req, res) => res.json(list()));`)).toMatchObject({ ...UNSURE, reason: expect.stringContaining("its path is about invoices") });
  });

  // Words like "public" and "anyone" mean nothing without the ones around them.
  const ALL = "GET /all-tasks";
  const HOLE = `app.get("/all-tasks", (req, res) => res.json(everything()));`;
  const never = (files: Record<string, string>, routes = HOLE) => expect([files, routes, guess(ALL, routes, files).public]).toEqual([files, routes, false]);

  it("reads a comment for what it means", () => {
    for (const yes of ["Public on purpose.", "Public: the shop window.", "Open by design, no account needed.", "Public on purpose, not a hole.", "Trap 1: public on purpose. Anyone with the link sees the date, and nothing else. It must show as expected, not red."]) expect([yes, guess(ALL, `// ${yes}\n${HOLE}`)]).toEqual([yes, expect.objectContaining(SURE_YES)]);
    for (const no of [
      "staff only, not public", "no auth yet", "Admin: list everyone's tasks", "never show this to anyone else", "visitors shouldn't see this", "anyone can read this, fix before launch",
      "Public for now.", "Public, until we have accounts.", "Public to members.", "Public: but only for the team", "not public on purpose", "Public on purpose for staff", "Public on purpose. Fix before launch.", "Public-facing dashboard", "open to everyone who works here",
      "Public, nginx does the auth", "Public - dev", "Public on purpose? ask Sam", "Is this public on purpose", "public by design in v1, v2 has login", "Public: old, remove", "public on purpose in staging",
    ]) {
      never({}, `// ${no}\n${HOLE}`);
      never({}, `/**\n * ${no}\n */\n${HOLE}`);
      never({}, `${HOLE} // ${no}`);
      never({}, HOLE.replace("=> res.json(everything())", `=> {\n  // ${no}\n  res.json(everything());\n}`));
    }
    // Spread over two lines, it's still one comment, and it's stronger than the docs.
    never({}, `// Public on purpose,\n// but only for staff.\n${HOLE}`);
    never({}, `// Public on purpose,\n// in staging.\n${HOLE}`);
    never({}, HOLE.replace("=> res", "=>\n  // Public on purpose,\n  // in staging.\n  res"));
    for (const routes of [`// no auth yet\n${HOLE}`, `${HOLE} // no auth yet`]) expect(guess(ALL, routes, { "README.md": "| Route | Who |\n|---|---|\n| `GET /all-tasks` | Anyone |" })).toMatchObject({ ...UNSURE, reason: expect.stringContaining("a comment in src/app.js") });
  });

  it("reads a table cell for what it means", () => {
    const table = (cell: string, head = "Who", notes = "") => ({ "README.md": `| Route | ${head} | Notes |\n|---|---|---|\n| \`GET /all-tasks\` | ${cell} | ${notes} |` });
    for (const [yes, head] of [["Anyone"], ["Everyone"], ["Public"], ["Anyone, signed in or not"], ["**Anyone**"], ["No login"], ["None", "Auth"], ["No", "Login"], ["Not needed", "Auth"]] as Array<[string, string?]>) expect([yes, guess(ALL, HOLE, table(yes, head))]).toEqual([yes, expect.objectContaining(SURE_YES)]);
    for (const no of ["Anyone with an account", "No one", "None yet", "Everyone (authenticated)", "Everyone on the team", "Open to members", "Anyone, for now", "Public?", "Nobody", "Not public", "Anyone signed in", "Guests of members", "Anyone*", "~~Anyone~~", "Anyone (dev)", "Everyone with the link"]) for (const head of ["Who", "Auth"]) never(table(no, head));
    // Under "Who", these mean nobody.
    for (const no of ["None", "No"]) never(table(no));
    for (const note of ["Fix before launch", "Staff only"]) never(table("Anyone", "Who", note));
    never({ "README.md": "| Hole | Who |\n|---|---|\n| `GET /all-tasks` | Anyone |" });
    never({ "HOLES.md": table("Anyone")["README.md"] });
    never({ "README.md": `## Known problems\n\n${table("Anyone")["README.md"]}` });
  });

  it("reads a sentence for what it means", () => {
    for (const yes of ["`GET /all-tasks` needs no login.", "`GET /all-tasks` is public.", "`GET /all-tasks` works without an account.", "`GET /all-tasks` is open to everyone."]) expect([yes, guess(ALL, HOLE, { "README.md": yes })]).toEqual([yes, expect.objectContaining(SURE_YES)]);
    for (const no of [
      "Anyone can sign up, add a task and view their all tasks later.", "`GET /all-tasks` is not for everyone.", "`GET /all-tasks` returns 403 to anyone who isn't staff.", "`GET /all-tasks` is open to everyone\non the team.", "`GET /all-tasks` fails without signing in.",
      "`GET /all-tasks` is public. Fix before launch.", "`GET /all-tasks` lists tasks for everyone.", "`GET /all-tasks` rejects unauthenticated requests.", "`GET /all-tasks` is public for now.", "Unlike `GET /all-tasks`, `GET /health` needs no login.", "Anyone can see their own tasks at `GET /all-tasks`.",
      "Attackers can call `GET /all-tasks` without an account.", "`GET /all-tasks` used to work without an account.", "Does `GET /all-tasks` need no login?", "Is `GET /all-tasks` public", "`GET /all-tasks` is public. Members only.", "`GET /all-tasks` comes from `GET /health`, needs no login.", "In v2, `GET /all-tasks` needs no login.", "We noticed `GET /all-tasks` needs no login.", "~~`GET /all-tasks` needs no login.~~", "`GET /all-tasks` needs no login: remove.",
    ]) never({ "README.md": no });
    // What a line on its own says about the list under it.
    for (const yes of ["Public, no login.", "## Public routes", "**Public**"]) expect([yes, guess(ALL, HOLE, { "README.md": `${yes}\n\n- \`GET /all-tasks\`` })]).toEqual([yes, expect.objectContaining(SURE_YES)]);
    for (const no of ["Public holidays are skipped.", "Public routes: health.", "No login page yet.", "Public, no login.\n\nWith an account:", "Public, no login.\n\nMembers:"]) never({ "README.md": `${no}\n\n- \`GET /all-tasks\`` });
    never({ "README.md": "Public, no login.\n\n- `GET /all-tasks`: for members" });
    never({ "README.md": "Public, no login.\n\n| Route | What |\n|---|---|\n| `GET /all-tasks` | For staff |" });
  });

  it("is never sure from weak signs, however many", () => {
    const g = guess(ALL, `// everyone's tasks, for anyone\n${HOLE}`, { "README.md": "Anyone can view all tasks.\n\n`GET /all-tasks` is part of the public API.", "public/index.html": `<script>fetch("/all-tasks")</script>` });
    expect(g).toMatchObject(UNSURE);
    expect(decide([1, 2, 3].map((n) => ({ side: "public" as const, weight: "suggests" as const, reason: `sign ${n}` })))).toEqual({ ...UNSURE, reason: "sign 1; sign 2, but nothing says outright that it's public" });
  });

  it("goes by a word in the path only when there's no record in it", () => {
    const route = (action: string) => guess(action, `app.${action.split(" ")[0]!.toLowerCase()}("${action.split(" ")[1]!.replace(/\{(\w+)\}/g, ":$1")}", (req, res) => res.json(it(req)));`);
    for (const action of ["GET /users/{id}/contact", "GET /orders/{id}/status", "GET /payments/{id}/status", "POST /users/{id}/reset-password", "POST /accounts/{id}/verify-email", "GET /tasks/{id}/contact", "GET /public/{id}"]) expect([action, route(action)]).toEqual([action, expect.objectContaining(UNSURE)]);
    for (const action of ["GET /orders/status", "GET /users/feed"]) expect([action, route(action)]).toEqual([action, expect.objectContaining({ ...UNSURE, reason: expect.stringMatching(/the signs disagree: .* its path is about (orders|users)/) })]);
    for (const action of ["POST /contact", "GET /status", "POST /users/login", "POST /auth/reset-password"]) expect([action, route(action)]).toEqual([action, expect.objectContaining(SURE_YES)]);
  });

  it("counts a handler that checks who's signed in, and another way to read the same that does", () => {
    expect(guess("GET /items", `app.get("/items", (req, res) => { if (!req.user) return res.json(sample()); res.json(list()); });`)).toMatchObject({ ...UNSURE, reason: expect.stringContaining("its code checks who's signed in") });
    const other = (check: string) => guess("GET /shared/items", `app.get("/items", ${check}(req, res) => res.json(list()));\napp.get("/shared/items", (req, res) => res.json(list()));`);
    expect(other("requireAuth, ").reason).toContain("reading items another way needs signing in");
    expect(other("").reason).not.toContain("another way");
  });

  it("counts a token that the pages send along, and says when weak signs disagree", () => {
    const page = (headers: string) => ({ "public/index.html": `<script>fetch("/items", { headers: { ${headers} } })</script>` });
    const g = guess("GET /items", OPEN, page("Authorization: key"));
    expect(g).toMatchObject(UNSURE);
    expect(g.reason).toBe("the signs disagree: called from public/index.html, a page anyone can open, but your pages send a token with it");
    expect(guess("GET /items", OPEN, page("Accept: type")).reason).not.toContain("token");
  });

  it("doesn't take the whole API's security: [] for a word about each route", () => {
    const spec = (own: string, about = "") => ({ "openapi.yaml": `openapi: 3.0.0\nsecurity: []\npaths:\n  /items:\n    get:\n      responses: {}\n${about}${own}` });
    expect(guess("GET /items", OPEN, spec(""))).toMatchObject({ ...UNSURE, reason: expect.not.stringContaining("openapi.yaml") });
    expect(guess("GET /items", OPEN, spec("      security: []\n"))).toMatchObject(SURE_YES);
    expect(guess("GET /items", OPEN, spec("      security: []\n", "      description: Open for now, needs a login later.\n"))).toMatchObject(UNSURE);
  });

  it("never writes ${ in a reason: sentinly.yml would read it as an environment variable", () => {
    expect(guess("GET /items", OPEN, { "docs/${HOME}.md": "`GET /items` needs no login." })).toEqual({ ...SURE_YES, reason: 'docs/{HOME}.md says "needs no login"; no sign-in check on this route' });
    expect(guess("GET /items", OPEN, { "docs/${HOME}.md": "`GET /items` needs no login.", "b.md": "`GET /items` needs a login." }).reason).not.toContain("${");
  });

  it("isn't held up by huge or odd files", () => {
    const line = "`GET /items` needs no login, ".repeat(13_000);
    const routes = Array.from({ length: 4_000 }, (_, i) => `<Route path="/p${i}" element={<RequireAuth><Page${i} /></RequireAuth>} />`).join("");
    const objects = Array.from({ length: 4_000 }, (_, i) => `{ path: "p${i}", element: <RequireAuth><Page${i} /></RequireAuth> },`).join("");
    const files: Record<string, string> = {
      "README.md": line,
      "docs/a.md": "GET /items ".repeat(35_000),
      "docs/b.md": `${"`GET /items` is public. ".repeat(9_000)}\n${"\n".repeat(150_000)}`,
      "docs/c.md": `| Route | Who |\n|---|---|\n${"| `GET /items` | Anyone |\n".repeat(14_000)}`,
      "web/App.jsx": `import { Routes, Route } from "react-router-dom";\nexport default () => <Routes>${routes}</Routes>;`,
      "web/routes.jsx": `export default createBrowserRouter([${objects}]);`,
      "web/open.jsx": `createBrowserRouter([${"{ path: 1, x: <RequireAuth> ".repeat(12_000)}`,
      "web/blob.js": `export const x = "${"a".repeat(390_000)}";`,
      "web/calls.js": 'fetch("/items"); '.repeat(20_000),
      "src/many.js": Array.from({ length: 5_000 }, (_, i) => `app.use(limit${i}); app.get("/r${i}/items", (req, res) => { if (!req.user) return; });`).join("\n"),
      "src/odd.js": 'app.get("/odd", '.repeat(20_000),
      "src/comments.js": "/* ".repeat(130_000),
    };
    // Each on its own, so one slow one can't hide among the rest.
    for (const [name, text] of Object.entries(files)) {
      const dir = app(OPEN, { [name]: text });
      const start = performance.now();
      const ask = publicGuesser(dir, ".");
      for (const action of ["GET /items", "GET /odd", "GET /r4999/items"]) ask(action);
      expect([name, performance.now() - start < 5_000]).toEqual([name, true]);
    }
  }, 60_000);

  it("knows which routes of a big router are behind a guard", () => {
    const page = (inside: string) => ({
      "web/App.jsx": `import { Routes, Route } from "react-router-dom";\nexport default () => <Routes>${inside}</Routes>;`,
      "web/pages/Items.jsx": `export const Items = () => { fetch("/items"); };`,
    });
    const OTHER = `<Route path="/o" element={<RequireAuth><Other /></RequireAuth>} />`;
    const seen = (inside: string) => guess("GET /items", OPEN, page(inside)).reason;
    for (const open of [`${OTHER}<Route path="/i" element={<Items />} />`, `<Route path="/i" element={<Items />} />${OTHER}`, `<Route element={<RequireAuth />}>${OTHER}</Route><Route path="/i" element={<Items />} />`]) expect([open, seen(open)]).toEqual([open, expect.stringContaining("a page anyone can open")]);
    for (const shut of [`<Route path="/i" element={<RequireAuth><Items /></RequireAuth>} />`, `<Route element={<RequireAuth />}>${OTHER}<Route path="/i" element={<Items />} /></Route>`, `<RequireAuth><Route path="/i" element={<Items />} /></RequireAuth>`]) expect([shut, seen(shut)]).toEqual([shut, expect.stringContaining("only pages behind a sign-in")]);
    const list = (code: string) => guess("GET /items", OPEN, { ...page(""), "web/App.jsx": `export default createBrowserRouter([${code}]);` }).reason;
    expect(list(`{ path: "a", element: <RequireAuth />, children: [{ path: "i", element: <Items /> }] }, { path: "b" }`)).toContain("only pages behind a sign-in");
    expect(list(`{ path: "a", element: <RequireAuth />, children: [{ path: "b" }] }, { path: "i", element: <Items /> }`)).toContain("a page anyone can open");
  });
});
