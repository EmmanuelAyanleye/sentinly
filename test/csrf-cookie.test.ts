// An app that compares a cookie with a header, and leaves making the value up to its own page. Sentinly reads the
// cookie's name from the code, however it's written there.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { runAuto } from "../src/commands/auto.js";
import { ROUTER_MAIN, smallApp } from "./small-app.js";

/** Every write has to have the same value in the cookie and the header. `reads` is how the app gets the cookie's. */
const GUARD = (reads: string) => `
const cookiesOf = (req) => Object.fromEntries(String(req.headers.cookie ?? "").split("; ").filter(Boolean).map((c) => [c.slice(0, c.indexOf("=")), c.slice(c.indexOf("=") + 1)]));
const safe = (req, res) => {
  req.cookies = cookiesOf(req);
  ${reads}
  return (sent && sent === req.headers["x-csrf-token"]) || (res.json(403, { error: "Bad CSRF token" }), false);
};
const notes = [];
app.post("/notes", (req, res) => {
  if (!safe(req, res)) return;
  if (!req.user) return res.json(401, {});
  const note = { id: notes.length + 1, title: String(req.body.title ?? ""), owner: req.user.id };
  notes.push(note);
  res.json(201, note);
});
app.get("/notes/:id", (req, res) => {
  const note = notes.find((n) => n.id === Number(req.params.id));
  return !req.user ? res.json(401, {}) : note ? res.json(200, note) : res.json(404, {});
});
`;

describe("the cookie of a CSRF guard", () => {
  it.each([
    ["in quotes", 'const sent = req.cookies["csrf_token"];'],
    ["after a dot", "const sent = req.cookies.csrf_token;"],
    ["after a question mark and a dot", "const sent = req.cookies?.XSRF;"],
    ["taken out of the cookies", "const { csrf_token } = req.cookies; const sent = csrf_token;"],
    ["taken out under another name", "const { theme, csrfToken: sent } = req.cookies;"],
  ])("is found when it's %s", async (_name, reads) => {
    const main = ROUTER_MAIN(GUARD(reads)).replace(/app\.post\("([^"]*(?:signup|login)[^"]*)", \((req, res)\) => \{/g, 'app.post("$1", ($2) => {\n  if (!safe(req, res)) return;');
    expect(main.match(/if \(!safe\(req, res\)\) return;/g)!.length).toBeGreaterThanOrEqual(3);
    const dir = smallApp(main);
    const out = await runAuto({ cwd: dir, env: {}, yes: true });
    const { auth } = parse(readFileSync(join(dir, "sentinly.yml"), "utf8")) as { auth: { csrf?: object } };
    expect(auth.csrf).toEqual({ cookie: /(csrf_token|XSRF|csrfToken)/.exec(reads)![1], header: "x-csrf-token" });
    expect(out.map!.written.lock.entries.filter((e) => e.colour === "red").map((e) => `${e.role} ${e.action}`)).toEqual(["member GET /notes/{id}"]);
  });
});
