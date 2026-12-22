// What's public on purpose: the guess, its reasons, and never taking a hole for one.
import { describe, expect, it } from "vitest";
import { publicGuesser } from "../src/copy/public.js";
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
    expect(readme("Anyone can browse the items without signing in.")).toMatchObject(SURE_YES);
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
    expect(open).toMatchObject({ ...SURE_YES, reason: expect.stringContaining("called from web/src/pages/Catalogue.jsx, a page anyone can open") });
    const closed = routes("");
    closed["web/src/App.jsx"] = closed["web/src/App.jsx"].replace(`<Route path="/desk"`, `<Route path="/c" element={<Catalogue />} />\n<Route path="/desk"`);
    expect(guess("GET /items", OPEN, closed)).toMatchObject({ ...SURE_NO, reason: expect.stringContaining("behind a sign-in") });
  });

  it("asks when the signs disagree", () => {
    const g = guess("GET /items", OPEN, { "README.md": "`GET /items` needs no login", "docs/API.md": "| Route | Auth |\n|---|---|\n| `GET /items` | owner |" });
    expect(g).toMatchObject(UNSURE);
    expect(g.reason).toMatch(/the signs disagree: .*README\.md.*docs\/API\.md/);
  });

  it("goes by plain names", () => {
    expect(guess("GET /health", `app.get("/health", (req, res) => res.json({}));`)).toMatchObject(SURE_YES);
    expect(guess("GET /admin/items", `app.get("/admin/items", (req, res) => res.json(list()));`)).toMatchObject(SURE_NO);
    expect(guess("GET /invoices", `app.get("/invoices", (req, res) => res.json(list()));`)).toMatchObject(SURE_NO);
  });
});
