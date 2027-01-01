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
  it("takes /health, /ping and the like for public to read, and never to write to", () => {
    const up = (method: string, path: string) => `app.${method.toLowerCase()}("${path}", (req, res) => res.sendStatus(204));`;
    for (const path of ["/health", "/healthz", "/api/health", "/ping", "/api/v1/ping", "/status"]) {
      for (const method of ["GET", "HEAD"]) expect([method, path, guess(`${method} ${path}`, up(method, path))]).toEqual([method, path, expect.objectContaining(SURE_YES)]);
      for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect([method, path, guess(`${method} ${path}`, up(method, path)).public]).toEqual([method, path, false]);
    }
    // Only when that's the whole path: a patient's health is the patient's.
    for (const path of ["/patients/health", "/health-records", "/orders/ping"]) {
      expect([path, guess(`GET ${path}`, up("GET", path)).public]).toEqual([path, false]);
      for (const method of ["PUT", "PATCH", "DELETE"]) expect([method, path, guess(`${method} ${path}`, up(method, path))]).toEqual([method, path, expect.objectContaining(SURE_NO)]);
    }
  });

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
    for (const yes of ["Public on purpose.", "Public: all tasks.", "Open by design, no account needed.", "Public on purpose, not a hole.", "Public: list the open tasks.", "Public: yes", "This route is public on purpose.", "Public endpoint. Returns the open tasks.", "Lists all tasks. Public, no login."]) expect([yes, guess(ALL, `// ${yes}\n${HOLE}`)]).toEqual([yes, expect.objectContaining(SURE_YES)]);
    for (const no of [
      "staff only, not public", "no auth yet", "Admin: list everyone's tasks", "never show this to anyone else", "visitors shouldn't see this", "anyone can read this, fix before launch",
      "Public for now.", "Public, until we have accounts.", "Public to members.", "Public: but only for the team", "not public on purpose", "Public on purpose for staff", "Public on purpose. Fix before launch.", "Public-facing dashboard", "open to everyone who works here",
      "Public, nginx does the auth", "Public - dev", "Public on purpose? ask Sam", "Is this public on purpose", "public by design in v1, v2 has login", "Public: old, remove", "public on purpose in staging",
      // What comes after "Public:", and every sentence of it.
      "Public: no", "Public: false", "Public: nope", "Public: tbc", "Public: unclear", "Public: disabled", "Public: ask Sam", "Public: the plan is to close it", "Public, no.", "Public. No.", "Public: the vip list", "Public: the paid plan", "Public: a lie", "Public: all tasks, ask Sam", "Public: the shop window", "Lists the gated tasks. Public.", "Public on purpose. Lists the secrets.",
      "Public endpoint. Requires a token.", "Public endpoint. Callers send a token.", "Public endpoint. Checks the session below.", "Public endpoint. Nope.", "Checks the session below. Public.", "Public on purpose. Sam decides who gets in.",
    ]) {
      never({}, `// ${no}\n${HOLE}`);
      never({}, `/**\n * ${no}\n */\n${HOLE}`);
      never({}, `${HOLE} // ${no}`);
      never({}, HOLE.replace("=> res.json(everything())", `=> {\n  // ${no}\n  res.json(everything());\n}`));
    }
    // Whose they are is in the path too, and it may be them who it's for.
    expect(guess("GET /members", `// Public: the members\napp.get("/members", (req, res) => res.json(rows()));`)).toMatchObject(UNSURE);
    // Spread over two lines, it's still one comment, and it's stronger than the docs.
    never({}, `// Public on purpose,\n// but only for staff.\n${HOLE}`);
    never({}, `// Public on purpose,\n// in staging.\n${HOLE}`);
    never({}, HOLE.replace("=> res", "=>\n  // Public on purpose,\n  // in staging.\n  res"));
    for (const routes of [`// no auth yet\n${HOLE}`, `${HOLE} // no auth yet`]) expect(guess(ALL, routes, { "README.md": "| Route | Who |\n|---|---|\n| `GET /all-tasks` | Anyone |" })).toMatchObject({ ...UNSURE, reason: expect.stringContaining("a comment in src/app.js") });
  });

  it("lets a comment that wants a token, or says no, stand against the docs", () => {
    const docs = { "README.md": "| Route | Who |\n|---|---|\n| `GET /all-tasks` | Anyone |" };
    for (const no of ["Public: no", "Public endpoint. Requires a token.", "Public endpoint. Callers send a token."]) expect([no, guess(ALL, `// ${no}\n${HOLE}`, docs)]).toEqual([no, expect.objectContaining({ ...UNSURE, reason: expect.stringContaining("a comment in src/app.js limits") })]);
    expect(guess(ALL, `// Lists the tasks.\n${HOLE}`, docs)).toMatchObject(SURE_YES);
    // A login sends a session. It doesn't ask for one.
    expect(guess("POST /login", `// Public. Sends a session cookie.\napp.post("/login", (req, res) => res.json({}));`)).toMatchObject(SURE_YES);
  });

  it("is never sure from a comment inside the handler: it may be about one field", () => {
    for (const about of ["Public: the title", "Public on purpose.", "Public, no login."]) {
      const g = guess(ALL, `app.get("/all-tasks", (req, res) => {\n  // ${about}\n  res.json(everything());\n});`);
      expect([about, g]).toEqual([about, expect.objectContaining(UNSURE)]);
      expect(guess(ALL, `const all = (req, res) => {\n  // ${about}\n  res.json(everything());\n};\napp.get("/all-tasks", all);`)).toMatchObject(UNSURE);
    }
    // One that says something is wrong still counts.
    expect(guess(ALL, `app.get("/all-tasks", (req, res) => {\n  // TODO: check who's signed in\n  res.json(everything());\n});`)).toMatchObject(SURE_NO);
  });

  describe("with handlers in other files", () => {
    // One that would count for any route, so only finding the wrong function can go wrong.
    const PUBLIC = "// Public on purpose.\n";
    const routes = (imports: string) => `${imports}\napp.get("/titles", titles.list);\napp.get("/all-tasks", everything.list);`;
    const both = (imports: string, files: Record<string, string>, code = routes(imports)) => ["GET /titles", ALL].map((a) => guess(a, code, files).public);
    const ESM = 'import * as titles from "./a-titles.js";\nimport * as everything from "./everything.js";';

    it("gives a comment only to the route that runs that function", () => {
      const fn = "(req, res) => { res.json(rows()); }";
      const cases: Array<[string, Record<string, string>]> = [
        [ESM, { "src/a-titles.js": `${PUBLIC}export const list = ${fn};`, "src/everything.js": `export const list = ${fn};` }],
        [ESM, { "src/a-titles.js": `${PUBLIC}export function list(req, res) { res.json(rows()); }`, "src/everything.js": `function all(req, res) { res.json(rows()); }\nexport { all as list };` }],
        ['import titles from "./a-titles.js";\nimport everything from "./everything.js";', { "src/a-titles.js": `${PUBLIC}const list = ${fn};\nexport default { list };`, "src/everything.js": `const list = ${fn};\nexport default { list };` }],
        ['const titles = require("./a-titles");\nconst everything = require("./everything");', { "src/a-titles.js": `${PUBLIC}exports.list = ${fn};`, "src/everything.js": `exports.list = ${fn};` }],
        ['import { titles, everything } from "./handlers/index.js";', { "src/handlers/index.js": `export { titles } from "./a.js";\nexport * from "./b.js";`, "src/handlers/a.js": `export const titles = {\n  ${PUBLIC}  list: ${fn},\n};`, "src/handlers/b.js": `export const everything = {\n  list: ${fn},\n};` }],
        ['import { titles, everything } from "./both.js";', { "src/both.js": `class Titles {\n  ${PUBLIC}  async list(req, res) { res.json(rows()); }\n}\nclass Everything {\n  async list(req, res) { res.json(rows()); }\n}\nexport const titles = new Titles();\nexport const everything = new Everything();` }],
        // Passed on under another name, or by a file that passes everything on.
        [ESM, { "src/a-titles.js": `${PUBLIC}function rowsOf(req, res) { res.json(rows()); }\nexport { rowsOf as list };`, "src/everything.js": `${PUBLIC}function list() {}\nfunction all(req, res) { res.json(rows()); }\nexport { all as list };` }],
        [ESM, { "src/a-titles.js": 'export * from "./rows.js";', "src/rows.js": `${PUBLIC}export const list = ${fn};`, "src/everything.js": `export const list = ${fn};` }],
        [`const titles = {\n  ${PUBLIC}  list(req, res) { res.json(rows()); },\n};\nconst everything = {\n  list(req, res) { res.json(rows()); },\n};`, {}],
      ];
      for (const [imports, files] of cases) expect([imports, files, both(imports, files)]).toEqual([imports, files, [true, false]]);
      // By its name alone, renamed on the way in.
      const named = 'import { list as titles } from "./a-titles.js";\nimport { list } from "./everything.js";\napp.get("/titles", titles);\napp.get("/all-tasks", list);';
      expect(both("", cases[0]![1], named)).toEqual([true, false]);
      expect(guess("GET /titles", named, cases[0]![1]).reason).toContain("a comment in src/a-titles.js says");
    });

    it("uses no comment when it can't tell which function it is", () => {
      const titles = { "src/a-titles.js": `${PUBLIC}export const list = (req, res) => {};` };
      const alone = (code: string, files = {}) => expect([code, guess(ALL, code, { ...titles, ...files }).public]).toEqual([code, false]);
      // From a package, a path nobody can follow, a file without it, made by a function, or nowhere.
      alone('import everything from "everything";\napp.get("/all-tasks", everything.list);');
      alone('import { list } from "@/everything";\napp.get("/all-tasks", list);');
      alone('import * as everything from "./everything.js";\napp.get("/all-tasks", everything.list);', { "src/everything.js": "export const other = 1;" });
      alone('const everything = make(db);\napp.get("/all-tasks", everything.list);');
      alone('app.get("/all-tasks", list);');
      alone('app.get("/all-tasks", app.locals.everything.list);');
      // Two of them in the file it comes from.
      const two = 'import * as everything from "./everything.js";\napp.get("/all-tasks", everything.list);';
      alone(two, { "src/everything.js": `const titles = {\n  ${PUBLIC}  list: (req, res) => {},\n};\nexport const list = (req, res) => {};` });
      alone(two, { "src/everything.js": `${PUBLIC}let list = (req, res) => {};\nlist = everybodys;\nexport { list };` });
      // The same name again next to an import.
      alone('import { list } from "./a-titles.js";\nfunction setup() { const list = everybodys; app.get("/all-tasks", list); }');
      // Files that import each other in a circle.
      alone('import { list } from "./x.js";\napp.get("/all-tasks", list);', { "src/x.js": 'export { list } from "./y.js";', "src/y.js": 'export { list } from "./x.js";' });
    });

    it("uses no comment when the same path is in two routers", () => {
      const router = (comment: string, guard = "") => `const router = Router();\n${comment}router.get("/all-tasks", ${guard}(req, res) => res.json(rows()));`;
      expect(guess(ALL, "", { "src/a.js": router("// Public on purpose.\n") })).toMatchObject(SURE_YES);
      expect(guess(ALL, "", { "src/a.js": router("// Public on purpose.\n"), "src/b.js": router("") })).toMatchObject(UNSURE);
      expect(guess(ALL, "", { "src/a.js": router("// Public on purpose.\n"), "src/b.js": router("", "requireAuth, ") }).reason).toContain("another route with the same path has a sign-in check");
    });

    it("still sees what the function it runs checks", () => {
      const files = { "src/everything.js": "export const list = (req, res) => { if (!req.user) return res.json(sample()); res.json(rows()); };\n\nexport const other = () => {};" };
      expect(guess(ALL, `${ESM.split("\n")[1]}\napp.get("/all-tasks", everything.list);`, files).reason).toContain("its code checks who's signed in");
      // And only that function, when it has no brackets of its own.
      const next = { "src/everything.js": "export const list = wrap(rows);\nfunction other(req) { if (!req.user) return; }" };
      expect(guess(ALL, `${ESM.split("\n")[1]}\napp.get("/all-tasks", everything.list);`, next).reason).not.toContain("its code checks");
    });
  });

  it("reads a table cell for what it means", () => {
    const table = (cell: string, head = "Who", notes = "") => ({ "README.md": `| Route | ${head} | Notes |\n|---|---|---|\n| \`GET /all-tasks\` | ${cell} | ${notes} |` });
    for (const [yes, head] of [["Anyone", "Who may do it"], ["Anyone", "Who can call it"], ["Anyone", "Allowed roles"], ["Public", "Access"], ["Anyone"], ["Everyone"], ["Public"], ["Anyone, signed in or not"], ["**Anyone**"], ["No login"], ["None", "Auth"], ["No", "Login"], ["Not needed", "Auth"]] as Array<[string, string?]>) expect([yes, guess(ALL, HOLE, table(yes, head))]).toEqual([yes, expect.objectContaining(SURE_YES)]);
    for (const no of ["Anyone with an account", "No one", "None yet", "Everyone (authenticated)", "Everyone on the team", "Open to members", "Anyone, for now", "Public?", "Nobody", "Not public", "Anyone signed in", "Guests of members", "Anyone*", "~~Anyone~~", "Anyone (dev)", "Everyone with the link"]) for (const head of ["Who", "Auth"]) never(table(no, head));
    // A number to look something up by says nothing about who.
    expect(guess(ALL, HOLE, table("Anyone, on purpose (trap TB1)"))).toMatchObject(SURE_YES);
    never(table("Anyone, on purpose (staff A1)"));
    // "No" is only about signing in under a heading that is.
    for (const head of ["Auth", "Auth?", "Login", "Requires auth", "Requires login", "Authentication", "Login required"]) for (const no of ["No", "None"]) expect([head, no, guess(ALL, HOLE, table(no, head))]).toEqual([head, no, expect.objectContaining(SURE_YES)]);
    for (const head of ["Requires admin", "Requires 2FA", "Requires role", "Requires CSRF", "Requires body", "Requires", "Auth scope", "Auth level", "Login throttle", "Login page", "Roles", "Permissions", "Access", "Access log", "Author"]) for (const no of ["No", "None", "Not needed", "Not required"]) never(table(no, head));
    for (const head of ["Auth scope", "Login throttle", "Access log", "Requires body", "Author", "Who pays"]) for (const cell of ["Public", "Everyone"]) never(table(cell, head));
    // The column that's just about who, wherever it stands. The other one says nothing about it.
    const two = (body: string, who: string) => ({ "README.md": `| Route | Requires body | Who |\n|---|---|---|\n| \`GET /all-tasks\` | ${body} | ${who} |` });
    expect(guess(ALL, HOLE, two("No", "Anyone"))).toMatchObject(SURE_YES);
    expect(guess(ALL, HOLE, two("No", "Staff"))).toMatchObject(SURE_NO);
    expect(guess(ALL, HOLE, { "README.md": `Public, no login.\n\n${table("No", "Requires body")["README.md"]}` })).toMatchObject(SURE_YES);
    // Under "Who", these mean nobody.
    for (const no of ["None", "No"]) never(table(no));
    for (const note of ["Fix before launch", "Staff only", "Callers send a token"]) never(table("Anyone", "Who", note));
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
      // Anyone can do plenty of things that aren't calling it.
      "`GET /all-tasks`: anyone can ask the front desk to run it.", "`GET /all-tasks`: anyone can call the front desk.", "`GET /all-tasks`: anyone can request access.", "`GET /all-tasks`: anyone can open a ticket to get it.", "`GET /all-tasks`: anyone can see the docs.", "`GET /all-tasks`: anyone can apply.", "`GET /all-tasks`: anyone can.", "`GET /all-tasks`: anyone can use it to test.", "`GET /all-tasks`: anyone can add tasks.", "`GET /all-tasks`: anyone can see how all tasks.", "`GET /all-tasks`: anyone can see old tasks.",
      "`GET /all-tasks` is public. Callers send a token.", "`GET /all-tasks` needs no author.",
    ]) never({ "README.md": no });
    for (const yes of ["`GET /all-tasks`: anyone can see all tasks.", "`GET /all-tasks`: anyone can call it.", "`GET /all-tasks`: anyone can browse the open tasks without signing in.", "`GET /all-tasks`: anyone may read this."]) expect([yes, guess(ALL, HOLE, { "README.md": yes })]).toEqual([yes, expect.objectContaining(SURE_YES)]);
    // What's said about another route isn't about this one.
    expect(guess(ALL, HOLE, { "README.md": "- `GET /all-tasks` needs no login.\n- `POST /all-tasks` requires a token." })).toMatchObject(SURE_YES);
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
    // These name lists of other people's things as well.
    for (const action of ["GET /contact", "GET /newsletter/subscribers", "GET /newsletter", "GET /team/feed", "GET /patients/status", "GET /staff/contact", "GET /drivers/status", "GET /leads/contact", "GET /register", "GET /clinic/register", "GET /patients/health", "GET /health/records", "GET /app/version", "GET /drivers/login", "POST /leads/contact", "GET /patients/public", "POST /staff/register", "POST /patients/register"]) expect([action, route(action)]).toEqual([action, expect.objectContaining(UNSURE)]);
    for (const action of ["POST /contact", "GET /status", "POST /users/login", "POST /auth/reset-password", "POST /register", "POST /users/register", "POST /newsletter/subscribe", "GET /api/v1/version", "GET /feed", "GET /auth/csrf", "GET /public/prices"]) expect([action, route(action)]).toEqual([action, expect.objectContaining(SURE_YES)]);
  });

  it("isn't sure from a word in the path when accounts' data came back", () => {
    for (const path of ["/feed", "/status", "/public/board"]) {
      const code = `app.get("${path}", (req, res) => res.json(rows()));`;
      expect(guess(`GET ${path}`, code)).toMatchObject(SURE_YES);
      expect(guess(`GET ${path}`, code, {}, { accountData: true })).toMatchObject({ ...UNSURE, reason: expect.stringContaining("its answer has an account's data in it") });
      // The docs can still say so outright.
      expect(guess(`GET ${path}`, code, { "README.md": `\`GET ${path}\` needs no login.` }, { accountData: true })).toMatchObject(SURE_YES);
    }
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
    for (const about of ["Open for now, needs a login later.", "Callers send a token."]) expect(guess("GET /items", OPEN, spec("      security: []\n", `      description: ${about}\n`))).toMatchObject(UNSURE);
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
      "src/imports.js": `${"import { a, ".repeat(16_000)}\n${"const { list } = ".repeat(9_000)}`,
      "src/lists.js": `import { list } from "./comments.js";\n${"list(".repeat(40_000)}\napp.get("/r4999/items", list);`,
      "src/objects.js": `${"class x { list( ".repeat(12_000)}\napp.get("/r4999/items", x.list);\napp.get("/odd", y.list);\n${"y = { ".repeat(12_000)}`,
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
