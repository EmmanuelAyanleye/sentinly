// An app can send lists inside lists as deep as it likes. Reading that must not stop the run: the action is
// marked unsure, with the reason, and everything else is tried as always.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { jsonIn } from "../src/ai/ask.js";
import { formatAuto, runAuto, type AutoOutcome } from "../src/commands/auto.js";
import { untriedIn } from "../src/contribute/unsure.js";
import { DEEPEST, readJson } from "../src/http.js";
import { brokenJwts } from "../src/run/passes.js";
import { ROUTER_MAIN, smallApp, TASKS } from "./small-app.js";

const lists = (levels: number) => "[".repeat(levels) + "]".repeat(levels);
const objects = (levels: number, inside = "1") => '{"a":'.repeat(levels) + inside + "}".repeat(levels);

describe("reading JSON", () => {
  it("goes as deep as DEEPEST, and says how deep the rest is", () => {
    expect(readJson(lists(DEEPEST))).toHaveProperty("json");
    expect(readJson(objects(DEEPEST))).toHaveProperty("json");
    for (const levels of [DEEPEST + 1, 3_200, 100_000, 1_000_000]) expect([readJson(lists(levels)), readJson(objects(levels))]).toEqual([{ tooDeep: levels }, { tooDeep: levels }]);
    // As deep as its deepest part.
    expect(readJson(`{"a":[1,2],"b":${lists(700)},"c":{}}`)).toEqual({ tooDeep: 701 });
  });

  it("isn't misled by brackets in a text, or many beside each other", () => {
    const text = `\\" ${"[{".repeat(5000)} \\\\`;
    expect(readJson(JSON.stringify({ text }))).toEqual({ json: { text } });
    expect(readJson(JSON.stringify(text))).toEqual({ json: text });
    expect(readJson(`[${Array(5000).fill("[]").join(",")}]`).json).toHaveLength(5000);
    expect(readJson("[".repeat(5000))).toEqual({});
    expect(readJson("")).toEqual({});
    expect(readJson("null")).toEqual({ json: null });
  });

  it("holds for what an AI answers and for a sign-in token too", () => {
    expect(jsonIn(`{"ideas":${lists(3200)}}`)).toBeUndefined();
    expect(jsonIn('Here: {"ideas":[]}')).toEqual({ ideas: [] });
    const part = (text: string) => Buffer.from(text).toString("base64url");
    expect(brokenJwts(`${part('{"alg":"HS256"}')}.${part(objects(3200))}.x`, "admin")).toEqual([]);
  });
});

const DEEP = (levels: number) => `
const deep = (inside) => '{"a":'.repeat(${levels - 1}) + JSON.stringify(inside) + "}".repeat(${levels - 1});
const send = (res, status, text) => { res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(text); };
const find = (req) => tasks.find((t) => t && t.id === Number(req.params.id));
`;
const RUN = async (main: string) => runAuto({ cwd: smallApp(main), env: {}, yes: true, keepAnswers: true });
const entriesOf = (o: AutoOutcome, action: string, pass = "main") => o.map!.written.lock.entries.filter((e) => e.action === action && e.pass === pass);

describe.each([3_200, 100_000])("an app that answers %i levels deep", (levels) => {
  const said = `${levels.toLocaleString("en-US")} levels deep, and Sentinly reads 500`;

  it("has those actions marked unsure, and the rest tried", async () => {
    const dir = smallApp(TASKS().replace("server.listen", `${DEEP(levels)}
app.get("/tasks/:id/tree", (req, res) => (req.user ? send(res, 200, deep(find(req) ?? {})) : res.json(401, {})));
app.get("/threads", (req, res) => (req.user ? send(res, 200, "[".repeat(${levels}) + "]".repeat(${levels})) : res.json(401, {})));
app.get("/tasks/:id/closed", (req, res) => (find(req)?.owner === req.user?.id ? res.json(200, { title: find(req).title }) : send(res, 403, deep({}))));
app.post("/tasks/:id/finish", (req, res) => { if (!req.user) return res.json(401, {}); if (!find(req)) return res.json(404, {}); find(req).title = "finished " + find(req).title; send(res, 200, deep({})); });
server.listen`));
    const o = await runAuto({ cwd: dir, env: {}, yes: true, keepAnswers: true });
    const tree = entriesOf(o, "GET /tasks/{id}/tree");
    expect(tree.filter((e) => e.role !== "anonymous").map((e) => [e.target, e.result, e.colour, e.why]).sort()).toEqual([
      ["other", "unclear", "yellow", "unclear: answered with JSON too deep to read"],
      ["own", "unclear", "grey", "answered with JSON too deep to read"],
    ]);
    const unsure = untriedIn(o.map!.result);
    expect(unsure.filter((u) => /tree|threads/.test(u.action))).toEqual([
      { action: "GET /tasks/{id}/tree", why: `the answer (200) is nested ${said}` },
      { action: "GET /threads", why: `the answer (200) is nested ${said}` },
    ]);
    // Somebody who was refused was refused, however deep that's said.
    expect(entriesOf(o, "GET /tasks/{id}/closed").find((e) => e.target === "other")).toMatchObject({ result: "denied", colour: "green" });
    // And a change is still seen by reading the record back.
    expect(entriesOf(o, "POST /tasks/{id}/finish").find((e) => e.target === "other")).toMatchObject({ result: "allowed", readBack: "changed", colour: "red" });
    expect(entriesOf(o, "DELETE /tasks/{id}").find((e) => e.target === "other")).toMatchObject({ colour: "red" });
    expect(formatAuto(o)).toContain("Sentinly is unsure about GET /tasks/{id}/tree, GET /threads: the JSON in their answers is nested too deep to read. Everything else was tried.");
    expect(readFileSync(join(dir, "sentinly", "report.html"), "utf8")).toContain("<code>GET /threads</code>: the JSON it answers with is nested too deep to read");
  }, 60_000);

  it("isn't said to have changed nothing when it's the record that can't be read", async () => {
    const read = 'return task && task.owner === req.user.id ? res.json(200, { task }) : res.json(404, {});';
    const main = TASKS();
    expect(main).toContain(read);
    const o = await RUN(main.replace(read, "return task && task.owner === req.user.id ? send(res, 200, deep(task)) : res.json(404, {});").replace("server.listen", `${DEEP(levels)}\napp.post("/tasks/:id/finish", (req, res) => { if (!req.user) return res.json(401, {}); if (!find(req)) return res.json(404, {}); find(req).title += "!"; res.json(200, { done: true }); });\nserver.listen`));
    expect(entriesOf(o, "POST /tasks/{id}/finish").find((e) => e.target === "other")).toMatchObject({ result: "allowed", colour: "red" });
    for (const e of o.map!.written.lock.entries) expect(e.readBack, e.action).not.toBe("unchanged");
  }, 60_000);

  it("is told from one that gave no token or no id", async () => {
    const [cookie, token] = ['signIn(res, user);\n  res.json(200, { ok: true });', `send(res, 200, deep({ token: "x".repeat(30) }));`];
    const noToken = await RUN(ROUTER_MAIN(DEEP(levels).replace(/const find.*\n/, "")).replace(cookie, token)).catch((e: Error) => e);
    expect(String((noToken as Error).message ?? formatAuto(noToken as AutoOutcome))).toContain(`nested ${said}`);
    const log: string[] = [];
    await runAuto({ cwd: smallApp(TASKS().replace("res.json(201, { task });", "send(res, 201, deep(task));").replace("server.listen", `${DEEP(levels)}server.listen`)), env: {}, yes: true, detail: (l) => void log.push(l) });
    expect(log.join("\n")).toContain(`POST /tasks made something, but its answer is nested ${said}`);
  }, 60_000);
});
