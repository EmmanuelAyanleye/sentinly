// Which routes count as added to sentinly.yml by hand. The report stops mentioning those, so one that
// nobody tried must never be among them.
import { describe, expect, it } from "vitest";
import { actionsFromCode } from "../src/actions/from-code.js";
import { makeAction, type Method } from "../src/actions/types.js";
import type { LoadedConfig } from "../src/config/load.js";
import { tempDir } from "./helpers.js";

const CRUD = ['get("/"', 'post("/"', 'get("/:id"'];
const router = (routes: string[]) => `const router = require("express").Router();\n${routes.map((r) => `router.${r}, (req, res) => res.json({}));`).join("\n")}\nmodule.exports = router;\n`;
/** An app that mounts these files where nobody can read it, and what's still listed once these are in sentinly.yml. */
function stillListed(files: Record<string, string[]>, entries: string[], mount?: string): string[] {
  const list = Object.keys(files).map((f) => `require("./${f}")`).join(", ");
  const dir = tempDir({
    "package.json": JSON.stringify({ name: "app", dependencies: { express: "4" } }),
    "server.js": `const express = require("express");\nconst app = express();\napp.post("/login", (req, res) => res.json({}));\n${mount ?? `for (const r of [${list}]) app.use(r.path, r);`}\napp.listen(3000);\n`,
    ...Object.fromEntries(Object.entries(files).map(([f, routes]) => [f, router(routes)])),
  });
  const config = { start: { folder: "." }, app: { url: "http://localhost:3000" }, auth: { type: "bearer", login: "POST /login" }, accounts: { method: "list" }, actions: { ignore: [] } };
  const listed = entries.map((e) => makeAction(e.split(" ")[0] as Method, e.split(" ")[1]!, "extra"));
  return actionsFromCode({ config, dir } as unknown as LoadedConfig, listed).notTried.map((s) => `${s.key} ${/\(([^ ):]+\.js)/.exec(s.reason)?.[1]}`).sort();
}
const all = (file: string, at = "") => [`GET ${at || "/"} ${file}`, `GET ${at}/{id} ${file}`, `POST ${at || "/"} ${file}`];
const crud = (path: string) => [`POST ${path}`, `GET ${path}`, `GET ${path}/{id}`];

describe("what's been added by hand", () => {
  it.each([
    ["routers in routes/api", "routes/api/notes.js", "routes/api/orders.js", "/api/notes"],
    ["routers in src/api", "src/api/notes.js", "src/api/orders.js", "/api/notes"],
    ["a router called posts, and a POST", "routes/notes.js", "routes/posts.js", "/notes"],
    ["a folder for each", "src/modules/notes/index.js", "src/modules/orders/routes.js", "/api/notes"],
    ["names with more to them", "controllers/noteController.js", "controllers/orders.controller.js", "/api/v1/notes"],
    ["one name inside another", "routes/notes.js", "routes/keynotes.js", "/api/notes"],
    ["a longer name with the same word", "routes/notes.js", "routes/user-notes.js", "/api/notes"],
    ["the same name in another folder", "routes/notes.js", "routes/admin/notes.js", "/api/notes"],
    ["the same name in another folder, the other way", "routes/admin/notes.js", "routes/notes.js", "/api/admin/notes"],
  ])("leaves the other router's routes listed: %s", (_, added, other, path) => {
    const files = { [added]: CRUD, [other]: CRUD };
    expect(stillListed(files, [])).toHaveLength(6);
    expect(stillListed(files, crud(path))).toEqual(all(other));
    expect(stillListed({ [other]: CRUD, [added]: CRUD }, crud(path))).toEqual(all(other));
  });

  it("counts an entry for one route only", () => {
    const files = { "routes/notes.js": CRUD, "routes/orders.js": CRUD };
    expect(stillListed(files, ["GET /api/notes/{id}"])).toHaveLength(5);
    expect(stillListed(files, [...crud("/api/notes"), ...crud("/api/orders")])).toEqual([]);
    // The same router in two places, and one of them added.
    const twice = (more: string[]) => stillListed({ "routes/notes.js": ['get("/:id"'] }, ["GET /v1/notes/{id}", ...more], 'const one = process.env.ONE || "/x";\nconst two = process.env.TWO || "/y";\napp.use(one, require("./routes/notes"));\napp.use(two, require("./routes/notes"));');
    expect(twice([])).toHaveLength(2);
    expect(twice(["GET /v2/notes/{id}"])).toEqual([]);
  });

  it("keeps listing what an entry may not be about", () => {
    const files = { "routes/notes.js": CRUD, "routes/orders.js": CRUD };
    // Of something else, however many there are.
    expect(stillListed(files, [...crud("/api/things"), ...crud("/api/others")])).toHaveLength(6);
    expect(stillListed({ "routes/orders.js": CRUD }, [...crud("/api/notes"), "GET /health"])).toEqual(all("routes/orders.js"));
    // Two that are called the same.
    expect(stillListed({ "a/notes.js": CRUD, "b/notes.js": CRUD }, crud("/api/notes"))).toHaveLength(6);
    // Under the router, but another route.
    expect(stillListed({ "routes/notes.js": CRUD }, ["GET /api/notes/archive"])).toEqual(all("routes/notes.js"));
    expect(stillListed({ "routes/api.js": CRUD }, crud("/api/notes"))).toEqual(all("routes/api.js"));
    expect(stillListed({ "routes/orders.js": ['get("/search"'], "routes/notes.js": CRUD }, ["GET /api/products/search"])).toContain("GET /search routes/orders.js");
  });

  it("goes by the path where that says it, whatever the file is called", () => {
    const at = 'app.use(BASE + "/orders", require("./routes/shop"));\napp.use(BASE + "/notes", require("./routes/text"));';
    expect(stillListed({ "routes/shop.js": CRUD, "routes/text.js": CRUD }, crud("/v9/orders"), at)).toEqual(all("routes/text.js", "${BASE}/notes"));
    const index = { "routes/index.js": ['get("/orders/:id"', 'get("/notes/:id"'] };
    expect(stillListed(index, ["GET /api/orders/{id}"], 'app.use(BASE, require("./routes"));\napp.use(MORE, other);')).toEqual(["GET ${BASE}/notes/{id} routes/index.js"]);
  });
});
