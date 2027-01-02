// A request of Sentinly's own that gets no answer: it says which one, what happened and what to do, and
// it's never sent again without a word.
import { readFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatAuto, runAuto } from "../src/commands/auto.js";
import { Emulator } from "../src/firebase/emulator.js";
import { callFunction, storageChecks, wakeFunction, type CheckInput, type SupabaseCaller } from "../src/helpers/supabase-checks.js";
import type { Schema } from "../src/helpers/supabase.js";
import { untriedIn } from "../src/contribute/unsure.js";
import { loadConfig } from "../src/config/load.js";
import { during, HttpClient, RequestError } from "../src/http.js";
import { runMainPass } from "../src/run/engine.js";
import { tempDir } from "./helpers.js";
import { ROUTER, smallApp, TASKS } from "./small-app.js";

const open: Server[] = [];
afterEach(() => open.splice(0).forEach((s) => (s.closeAllConnections(), s.close())));
const serve = (does: RequestListener) =>
  new Promise<string>((ok) => {
    const s = createServer(does);
    open.push(s);
    s.listen(0, "127.0.0.1", () => ok(`http://127.0.0.1:${(s.address() as AddressInfo).port}`));
  });
const failed = async (sent: Promise<unknown>): Promise<RequestError> => {
  const err = await sent.then(() => undefined, (e: unknown) => e);
  expect(err).toBeInstanceOf(RequestError);
  return err as RequestError;
};

describe("a request that gets no answer", () => {
  it("says which one, what happened and what to do next", async () => {
    const http = new HttpClient();
    const at = await serve((req, res) => {
      if (req.url === "/hangs") return;
      if (req.url?.startsWith("/cut")) {
        res.writeHead(200, { "Content-Length": "100" });
        res.write("half");
        setTimeout(() => res.destroy(), 20);
      } else if (req.url === "/unreadable") {
        res.writeHead(200, { "Content-Encoding": "gzip" });
        res.end("not gzip");
      } else req.socket.destroy();
    });
    const crash = await failed(http.request("POST", `${at}/login?token=abc`));
    expect(crash.message).toBe("POST /login got no answer: the app closed the connection without answering. Sentinly didn't send it a second time, because it may have changed something. The app may have crashed on it. Look at what the app printed, and at the code of that route. Then run this again.");
    expect((await failed(http.request("GET", `${at}/me`))).message).toMatch(/^GET \/me got no answer: the app closed the connection without answering\. The app may/);
    expect((await failed(http.request("PUT", `${at}/hangs`, { timeoutMs: 200 }))).message).toMatch(/^PUT \/hangs got no answer: no answer within 0\.2 seconds\. Sentinly didn't send it a second time.* If the app is only slow, run this again\./);
    expect((await failed(http.request("GET", `${at}/cut`))).why).toBe("the app answered 200 and closed the connection before the end");
    expect((await failed(http.request("GET", `${at}/unreadable`))).message).toMatch(/^GET \/unreadable got no answer: it failed \(.*\)\. Look at what the app printed.* Then send that request yourself/);
  });

  it("names the one the app crashed at, though it cuts others off as well while it goes down", async () => {
    // What a crash looks like on a slow computer: the port is still open for a moment.
    let down = false;
    const at = await serve((req, res) => {
      if (!down && req.url !== "/crash") return void res.end("{}");
      if (!down) setTimeout(() => open.splice(0)[0]!.close(), 400);
      down = true;
      req.socket.destroy();
    });
    const http = new HttpClient();
    await http.request("GET", `${at}/me`);
    expect((await failed(http.request("GET", `${at}/crash`))).why).toBe("the app closed the connection without answering");
    expect((await failed(http.request("GET", `${at}/tasks`))).why).toBe(`nothing listens at ${at} any more, and the last request before that was GET /crash, where the app closed the connection without answering`);
  });

  it("stops at an app that cuts off everything and never goes down, and not at one that gets over it", async () => {
    const asked: string[] = [];
    let cuts = false;
    const at = await serve((req, res) => {
      asked.push(`${req.method} ${req.url}`);
      if (req.url === "/crash") cuts = true;
      if (cuts) return void req.socket.destroy();
      res.end("{}");
    });
    const http = new HttpClient();
    await http.request("GET", `${at}/me`);
    // For longer than it takes to go down, and then it answers again.
    setTimeout(() => (cuts = false), 600);
    const once = await failed(http.request("DELETE", `${at}/crash`));
    expect([once.down, once.why]).toEqual([false, "the app closed the connection without answering"]);
    expect((await http.request("GET", `${at}/me`)).status).toBe(200);
    asked.length = 0;
    const all = await failed(http.request("DELETE", `${at}/crash`));
    expect([all.down, all.why]).toEqual([true, "at DELETE /crash the app closed the connection without answering, and nothing after it got an answer either"]);
    // The write is sent once. What's asked again are reads.
    expect(asked[0]).toBe("DELETE /crash");
    expect(new Set(asked.slice(1))).toEqual(new Set(["GET /me", "GET /"]));
    const sent = asked.length;
    const next = await failed(http.request("GET", `${at}/me`));
    expect([next.down, next.why, asked.length]).toEqual([true, all.why, sent]);
  }, 20_000);

  it("doesn't wait for every request again at one that cuts off the first and then hangs", async () => {
    const asked: string[] = [];
    let stuck = false;
    const at = await serve((req, res) => {
      asked.push(`${req.method} ${req.url}`);
      if (req.url === "/crash") return void ((stuck = true), req.socket.destroy());
      if (!stuck) res.end("{}");
    });
    const http = new HttpClient();
    await http.request("GET", `${at}/me`);
    const all = await failed(http.request("POST", `${at}/crash`, { timeoutMs: 100 }));
    expect([all.down, all.why]).toEqual([true, "at POST /crash the app closed the connection without answering, and nothing after it got an answer either"]);
    expect(asked).toEqual(["GET /me", "POST /crash", "GET /me", "GET /", "GET /me"]);
  });

  it("takes an app for one that still answers when only the last thing it answered is cut off", async () => {
    let cuts = false;
    const at = await serve((req, res) => (cuts && req.url !== "/" ? req.socket.destroy() : ((res.statusCode = req.url === "/" ? 404 : 200), res.end("{}"))));
    const http = new HttpClient();
    await http.request("GET", `${at}/tasks/7`);
    cuts = true;
    expect((await failed(http.request("GET", `${at}/tasks/7`))).down).toBe(false);
  });

  it("names the last request that ended that way, once nothing listens any more", async () => {
    const http = new HttpClient();
    let answers = false;
    const at = await serve((req, res) => (answers ? res.end("{}") : req.socket.destroy()));
    await failed(http.request("DELETE", `${at}/notes/7`));
    // One that was answered after that is the one to look at.
    const other = new HttpClient();
    await failed(other.request("DELETE", `${at}/notes/8`));
    answers = true;
    await other.request("POST", `${at}/report?key=1`);
    await new Promise((ok) => open.splice(0)[0]!.close(ok));
    const gone = await failed(http.request("GET", `${at}/me`));
    expect(gone.down).toBe(true);
    expect(gone.message).toBe(`GET /me got no answer: nothing listens at ${at} any more, and the last request before that was DELETE /notes/7, where the app closed the connection without answering. That one may have stopped the app. Look at what the app printed, and at the code of that route. Then run this again.`);
    expect((await failed(other.request("GET", `${at}/me`))).why).toBe(`nothing listens at ${at} any more, and the last request before that was POST /report, which it answered with 200`);
    expect((await failed(new HttpClient().request("GET", `${at}/me`))).message).toContain(`nothing listens at ${at}. Check that the app is running there`);
  });

  it("is followed by asking for something the app answered before, to tell a slow route from a stuck app", async () => {
    const asked: string[] = [];
    let stuck = false;
    const at = await serve((req, res) => {
      asked.push(`${req.method} ${req.url}`);
      if (!stuck && req.url !== "/slow") res.end("{}");
    });
    const http = new HttpClient();
    await http.request("GET", `${at}/me`, { headers: { "X-Who": "user 1" } });
    const slow = await failed(http.request("GET", `${at}/slow`, { timeoutMs: 150 }));
    expect([slow.down, slow.why]).toEqual([false, "no answer within 0.15 seconds"]);
    expect(asked).toEqual(["GET /me", "GET /slow", "GET /me"]);
    expect((await http.request("POST", `${at}/notes`)).status).toBe(200);
    stuck = true;
    // Not sent again itself: it's a write.
    asked.length = 0;
    const last = await failed(http.request("POST", `${at}/notes`, { timeoutMs: 150 }));
    expect([last.down, last.why]).toEqual([true, "POST /notes got no answer within 0.15 seconds, and nothing after it got an answer either"]);
    expect(asked).toEqual(["POST /notes", "GET /me", "GET /", "GET /me"]);
    // Nothing more is sent, and nobody waits for it.
    const next = await failed(http.request("GET", `${at}/me`));
    expect([next.down, next.why, asked.length]).toEqual([true, last.why, 4]);
    expect(next.message).toMatch(/^GET \/me got no answer: POST \/notes got no answer within 0\.15 seconds, and nothing after it got an answer either\. That one may have stopped the app\./);
    // Until it's worth another try.
    stuck = false;
    http.tryAgain();
    expect((await http.request("GET", `${at}/me`)).status).toBe(200);
    // One that's still starting isn't stuck.
    stuck = true;
    expect((await failed(new HttpClient().request("GET", `${at}/me`, { timeoutMs: 50, starting: true }))).down).toBe(false);
  });

  it("says what it was for, and what the copy printed", async () => {
    const at = await serve((req) => req.socket.destroy());
    const err = await failed(during("Signing up user 1", during("Asking for a token", new HttpClient().request("GET", `${at}/csrf`))));
    expect(err.message).toMatch(/^Asking for a token: GET \/csrf got no answer/);
    err.printed = "Error: no such column";
    expect(err.message).toMatch(/Then run this again\.\nThe last thing the app printed:\nError: no such column$/);
    err.printed = "";
    expect(String(err)).toMatch(/It printed nothing\.$/);
    await expect(during("x", Promise.reject(new Error("other")))).rejects.toThrow(/^other$/);
  });

  it("is sent once, whatever it does", async () => {
    let sent = 0;
    const at = await serve((req) => (sent++, req.socket.destroy()));
    const http = new HttpClient();
    for (const [i, method] of ["POST", "PUT", "PATCH", "DELETE", "GET"].entries()) {
      await failed(http.request(method, `${at}/x`, method === "GET" ? {} : { body: { a: 1 } }));
      expect(sent).toBe(i + 1);
    }
  });
});

describe("Supabase and Firebase's emulator", () => {
  const schema = { roles: [], buckets: [{ id: "receipts", public: false }], tables: [] } as unknown as Schema;
  const who = (n: number): SupabaseCaller => ({ label: `customer ${n}`, role: "customer", userId: `id-${n}`, token: `t${n}` });

  it("a file that got no answer isn't sent again, and is removed all the same", async () => {
    const [sent, log, tracked]: [string[], string[], Set<string>] = [[], [], new Set()];
    const files = new Map<string, string>();
    const apiUrl = await serve(async (req, res) => {
      let body = "";
      for await (const c of req) body += String(c);
      const line = `${req.method} ${req.url}`;
      sent.push(line);
      const path = req.url!.split("/receipts/")[1] ?? "";
      if (req.method === "POST" && req.url!.includes("/list/")) return void res.end(JSON.stringify([...files.keys()].filter((f) => f.startsWith(JSON.parse(body).prefix)).map((f) => ({ name: f.split("/")[1] }))));
      if (req.method === "DELETE") return void (JSON.parse(body).prefixes.forEach((f: string) => files.delete(f)), res.end("[]"));
      if (req.method === "POST") files.set(path, body);
      // The first one's file is kept, and the answer never comes. Reading the other's gets none either.
      if (path.startsWith("id-1/") || (req.method === "GET" && req.headers.authorization === "Bearer t1")) return void req.socket.destroy();
      res.end(files.get(path));
    });
    const input = { status: { apiUrl, anonKey: "a", serviceKey: "s", dbUrl: "" }, callers: [who(1), who(2)], owners: [who(1), who(2)], runId: "r1", functions: [], log: (l: string) => void log.push(l), track: { add: (i: { path?: string }) => tracked.add(i.path!), remove: (i: { path?: string }) => tracked.delete(i.path!) } } as unknown as CheckInput;
    const tries = await storageChecks(input, schema);
    expect(sent.filter((l) => l.startsWith("POST /storage/v1/object/receipts/id-1/"))).toHaveLength(1);
    expect(log.join("\n")).toMatch(/putting a file in receipts as customer 1 got no answer: Supabase closed the connection without answering\. It wasn't sent again/);
    expect(files.size).toBe(0);
    expect(tracked.size).toBe(0);
    expect(tries.find((t) => t.role === "customer" && t.result === "error")).toMatchObject({ reason: "Supabase closed the connection without answering" });
    expect(tries.some((t) => t.result === "allowed")).toBe(true);
  });

  it("an edge function is called once, unless its worker never started", async () => {
    let calls: string[] = [];
    let answers: Array<[number, string] | undefined> = [];
    const url = await serve((req, res) => {
      calls.push(req.method!);
      const next = answers.shift();
      if (!next) return void req.socket.destroy();
      res.writeHead(next[0]);
      res.end(next[1]);
    });
    const called = async (...list: typeof answers) => ((calls = []), (answers = list), callFunction(url, {}, { id: 1 }));
    // It may have done half its work: an error of its own, or no answer.
    expect(await called([500, "boom"])).toMatchObject({ status: 500 });
    expect(calls).toEqual(["POST"]);
    expect(await called(undefined)).toMatchObject({ why: "Supabase closed the connection without answering" });
    expect(calls).toEqual(["POST"]);
    expect(await called([503, "closed for today"], [200, "x"])).toMatchObject({ status: 503 });
    expect(calls).toEqual(["POST"]);
    expect(await called([503, '{"code":"BOOT_ERROR","message":"Worker failed to boot"}'], [200, "ok"])).toMatchObject({ status: 200 });
    expect(calls).toEqual(["POST", "POST"]);
    // Starting it isn't a call that does its work, and an error of its own means it's up.
    [calls, answers] = [[], [undefined, [503, "BOOT_ERROR"], [500, "no body"]]];
    await wakeFunction(url, {}, 1);
    expect(calls).toEqual(["OPTIONS", "OPTIONS", "OPTIONS"]);
  });

  it("the emulator says it's the emulator", async () => {
    const at = await serve((req) => req.socket.destroy());
    const err = await failed(new Emulator(at, "demo-x").write([{ remove: "notes/1" }], "admin"));
    expect(err.message).toMatch(/^POST \/v1\/projects\/demo-x\/.*:commit got no answer: Firebase's emulator closed the connection without answering\. Sentinly didn't send it a second time.* Firebase's emulator may have crashed on it\./);
  });
});

describe("an app that ends a request without an answer", () => {
  it.each<[string, (main: string) => string, RegExp]>([
    ["when signing up", (m) => m.replace('app.post("/signup", (req, res) => {', 'app.post("/signup", (req, res) => { console.error("Error: no mail server"); process.exit(1);'), /Signing a test user up: POST \/signup got no answer: the app closed the connection without answering\. [\s\S]*The last thing the app printed:\nError: no mail server/],
    ["when signing in", (m) => m.replace('app.post("/login", (req, res) => {', 'app.post("/login", (req, res) => { return req.socket.destroy();'), /Signing in as the test user: POST \/login got no answer: the app closed the connection/],
  ])("%s says which", async (_, change, says) => {
    const main = TASKS();
    expect(change(main)).not.toBe(main);
    await expect(runAuto({ cwd: smallApp(change(main)), env: {}, yes: true })).rejects.toThrow(says);
  }, 60_000);

  it("on one route is unsure about that one, with the reason, and tries the rest", async () => {
    const asked: string[] = [];
    const o = await runAuto({ cwd: smallApp(TASKS().replace("server.listen", `app.post("/reports", (req, res) => { if (!req.user) return res.json(401, {}); const { word } = req.body; if (!word) return res.json(400, { error: "word is needed" }); req.socket.destroy(); });
app.get("/tasks/:id/print", (req, res) => { if (!req.user) return res.json(401, {}); req.socket.destroy(); });
server.listen`)), env: {}, yes: true, keepAnswers: true, detail: (l) => void asked.push(l) });
    expect(asked.join("\n")).toContain("Working out what POST /reports expects: POST /reports got no answer: the app closed the connection without answering.");
    const unsure = untriedIn(o.map!.result);
    expect(unsure).toContainEqual({ action: "GET /tasks/{id}/print", why: "the app closed the connection without answering" });
    expect(unsure).toContainEqual({ action: "POST /reports", why: "the app closed the connection without answering" });
    expect(o.map!.written.lock.entries.find((e) => e.action === "DELETE /tasks/{id}" && e.target === "other")).toMatchObject({ colour: "red" });
  }, 60_000);

  /** A delete that doesn't check whose it is, and doesn't answer when it's somebody else's. */
  const silent = (does: string, files: Record<string, string> = {}) => {
    const main = TASKS("let times = 0;").replace("res.json(200, { deleted: true });", "return res.json(200, { deleted: true });").replace("tasks[at] = undefined;", `const task = tasks[at]; if (task.owner !== req.user.id) { ${does} } tasks[at] = undefined;`);
    expect(main).toContain(does);
    return smallApp(main, files);
  };
  const about = async (dir: string) => {
    const o = await runAuto({ cwd: dir, env: {}, yes: true, keepAnswers: true });
    return { o, text: formatAuto(o), result: o.map!.result, page: readFileSync(join(dir, "sentinly", "report.html"), "utf8"), entry: o.map!.written.lock.entries.find((e) => e.action === "DELETE /tasks/{id}" && e.target === "other" && e.pass === "main")! };
  };

  it("has a hole when somebody else's record is gone after it, and again the second time", async () => {
    const { text, result, page, entry } = await about(silent("tasks[at] = undefined; return req.socket.destroy();"));
    expect(entry).toMatchObject({ result: "allowed", readBack: "gone", colour: "red" });
    expect(entry.status).toBeUndefined();
    expect(entry.flaky).toBeUndefined();
    expect(text).toContain("1 action looks risky:");
    expect(text).toMatch(/A member deleted a member's task\./);
    // It's told as that, and not as something Sentinly can't tell about.
    expect(result.unanswered).toBeUndefined();
    expect(text).not.toContain("got no answer");
    expect(page).toContain('"answer":"none, and reading the record back showed it was gone"');
  }, 60_000);

  it("isn't judged for the owner, who may do that", async () => {
    const main = TASKS().replace("res.json(200, { deleted: true });", "req.socket.destroy();");
    const o = await runAuto({ cwd: smallApp(main), env: {}, yes: true, keepAnswers: true });
    expect(o.map!.written.lock.entries.find((e) => e.action === "DELETE /tasks/{id}" && e.target === "own" && e.pass === "main")).toMatchObject({ result: "error", readBack: "gone", colour: "yellow" });
    expect(o.map!.result.unanswered).toContainEqual(expect.objectContaining({ action: "DELETE /tasks/{id}", who: "member 1", readBack: "gone" }));
  }, 60_000);

  it("has one too when every record is gone, and the accounts can still sign in", async () => {
    const all = "tasks.fill(undefined); return req.socket.destroy();";
    // This one keeps one sign-in per account: whoever signs in again ends the last one. The run goes on with the new one.
    const router = ROUTER.replace('const sid = Math', "for (const [old, who] of sessions) if (who === user) sessions.delete(old); const sid = Math");
    expect(router).not.toBe(ROUTER);
    const [any, single] = await Promise.all([about(silent(all)), about(silent(all, { "src/router.js": router }))]);
    for (const { text, result, entry } of [any, single]) {
      expect(entry).toMatchObject({ result: "allowed", readBack: "gone", colour: "red" });
      expect(entry.flaky).toBeUndefined();
      expect(text).toMatch(/A member deleted a member's task\./);
      expect(result.unanswered).toBeUndefined();
      // Deleting one's own comes after it, and that still works.
      expect(result.tries.find((t) => t.action === "DELETE /tasks/{id}" && t.target === "own" && t.pass === "main")).toMatchObject({ status: 200 });
    }
  }, 60_000);

  it("asks who somebody is, when their token came with the config and there's nothing to sign in with", async () => {
    const after = async (emails: boolean, forgets: boolean) => {
      let wiped = false;
      const [who, notes]: [Record<string, string>, Map<string, { id: string; text: string; owner: string }>] = [{ "key-one": "one@demo.local", "key-two": "two@demo.local" }, new Map()];
      const url = await serve(async (req, res) => {
        let raw = "";
        for await (const c of req) raw += String(c);
        const me = who[req.headers["x-key"] as string];
        const json = (status: number, body: unknown) => (res.writeHead(status, { "Content-Type": "application/json" }), void res.end(JSON.stringify(body)));
        if (req.url === "/health") return json(200, {});
        if (!me) return json(401, {});
        if (req.url === "/me") return wiped && forgets ? json(404, {}) : json(200, { email: me });
        if (req.method === "POST") {
          const note = { id: String(notes.size + 1000 + Math.floor(Math.random() * 1e9)), text: JSON.parse(raw).text as string, owner: me };
          notes.set(note.id, note);
          return json(201, note);
        }
        const note = notes.get(req.url!.split("/")[2]!);
        if (!note) return json(404, {});
        if (req.method === "DELETE" && note.owner !== me) return void (notes.clear(), (wiped = true), req.socket.destroy());
        if (note.owner !== me) return json(404, {});
        if (req.method === "DELETE") notes.delete(note.id);
        json(200, note);
      });
      const email = (n: string) => (emails ? `, email: ${n}@demo.local` : "");
      const dir = tempDir({ "sentinly.yml": `version: 1
app: { url: "${url}", ready: /health }
actions: { extra: [GET /me] }
resources:
  notes: { create: POST /notes, body: { text: "{marker}" }, routes: ["GET /notes/{id}", "DELETE /notes/{id}"] }
auth: { type: header, header: X-Key, scheme: "" }
accounts: { method: manual, accounts: { user: [{ token: key-one${email("one")} }, { token: key-two${email("two")} }] } }
roles: [user]
` });
      const { tries } = await runMainPass(loadConfig("sentinly.yml", dir, {}), new HttpClient(), { confirm: { yes: true }, runId: "h1" });
      return tries.find((t) => t.action === "DELETE /notes/{id}" && t.target === "other" && t.pass === "main")!;
    };
    expect(await after(true, false)).toMatchObject({ result: "allowed", readBack: "gone" });
    expect(await after(true, true)).toMatchObject({ result: "error", readBack: "gone" });
    // Nothing says which account a bare token is, so nobody can tell whether it's still there.
    expect(await after(false, false)).toMatchObject({ result: "error", readBack: "gone" });
  }, 60_000);

  it("is unsure when that happened once, or when the accounts are gone as well: the app may have started again without its data", async () => {
    const [once, all, twice, mine, theirs] = await Promise.all([
      about(silent("if (times++) return res.json(404, {}); tasks[at] = undefined; return req.socket.destroy();")),
      about(silent("tasks.fill(undefined); users.length = 0; return req.socket.destroy();")),
      about(silent("if (!times++) tasks[at] = undefined; return req.socket.destroy();")),
      // One of the two accounts is gone. That's enough not to be sure of the rest.
      about(silent("tasks.fill(undefined); const me = users.indexOf(req.user); if (me !== -1) users.splice(me, 1); return req.socket.destroy();")),
      about(silent("tasks.fill(undefined); const at = users.findIndex((u) => u.id === task.owner); if (at !== -1) users.splice(at, 1); return req.socket.destroy();")),
    ]);
    expect(once.entry).toMatchObject({ flaky: true, colour: "yellow" });
    for (const { entry } of [all, mine, theirs]) expect(entry).toMatchObject({ result: "error", readBack: "gone", colour: "yellow", why: "no answer, and the record was gone after it" });
    expect(twice.entry).toMatchObject({ result: "error", readBack: "gone", colour: "yellow" });
    for (const { text, result, page, o } of [once, all, twice, mine, theirs]) {
      expect(o.exit).toBe(0);
      expect(result.gone).toBeUndefined();
      expect(result.unanswered).toContainEqual({ action: "DELETE /tasks/{id}", who: "member 1", whose: "member 2", why: "the app closed the connection without answering", readBack: "gone" });
      expect(text).toContain("Nothing looks risky so far, but not every request got an answer.");
      expect(text).toMatch(/got no answer, so Sentinly can't tell what (it|they) did:\n {2}- DELETE \/tasks\/\{id\} as member 1, on a record of member 2: the app closed the connection without answering\. Reading that record again as its owner, it was gone, so there may be a hole in it/);
      expect(page).toContain("No answer to DELETE /tasks/{id} as member 1");
    }
  }, 60_000);

  it("and after some time cuts off every request says so, names the first one, and ends with 2", async () => {
    // No hole in it. It goes on listening all the time.
    const main = TASKS().replace("const at = tasks.findIndex((t) => t && t.id === Number(req.params.id));", "const at = tasks.findIndex((t) => t && t.id === Number(req.params.id) && t.owner === req.user.id);");
    const router = ROUTER.replace("createServer((req, res) => {", "createServer((req, res) => {\n  if ((globalThis.seen = (globalThis.seen ?? 0) + 1) >= 80) return req.socket.destroy();");
    expect(router).not.toBe(ROUTER);
    const began = Date.now();
    const o = await runAuto({ cwd: smallApp(main, { "src/router.js": router }), env: {}, yes: true, keepAnswers: true });
    expect(o.exit).toBe(2);
    expect(o.map!.result.gone).toMatch(/^at [A-Z]+ \/\S* the app closed the connection without answering, and nothing after it got an answer either$/);
    expect(o.map!.result.unanswered).toBeUndefined();
    expect(formatAuto(o)).toMatch(/The app stopped answering before Sentinly was done, so what came after that wasn't tested: at /);
    expect(Date.now() - began).toBeLessThan(30_000);
  }, 60_000);

  it("and is gone while it's worked out stops there, and names the request before that", async () => {
    // Making the first kind of record takes the app with it. Without that, nothing else can be made either.
    const reports = `app.post("/reports", (req, res) => { if (!req.user) return res.json(401, {}); const { word } = req.body; if (!word) return res.json(400, { error: "word is needed" }); process.exit(1); });
app.get("/reports/:id", (req, res) => res.json(404, {}));\n`;
    const dir = smallApp(TASKS().replace('app.get("/tasks"', `${reports}app.get("/tasks"`));
    await expect(runAuto({ cwd: dir, env: {}, yes: true })).rejects.toThrow(/couldn't work your app out by itself: [^\n]*nothing listens at \S+ any more, and the last request before that was POST \/reports, where the app closed the connection without answering/);
  }, 60_000);

  it("and is gone after it says what wasn't tested, and is never called clean", async () => {
    // No hole in it, and it falls over when a task is printed.
    const main = TASKS().replace("const at = tasks.findIndex((t) => t && t.id === Number(req.params.id));", "const at = tasks.findIndex((t) => t && t.id === Number(req.params.id) && t.owner === req.user.id);");
    expect(main).not.toBe(TASKS());
    const dir = smallApp(main.replace("server.listen", `app.get("/tasks/:id/print", (req, res) => { if (!req.user) return res.json(401, {}); setTimeout(() => { throw new Error("no printer"); }, 1); });\nserver.listen`));
    const o = await runAuto({ cwd: dir, env: {}, yes: true, keepAnswers: true });
    const { result, written } = o.map!;
    expect(o.exit).toBe(2);
    const why = /nothing listens at \S+ any more, and the last request before that was GET \/tasks\/\d+\/print, where the app closed the connection without answering/;
    expect(result.gone).toMatch(why);
    // What was sent to nobody wasn't tried. It's no server error, and no refusal.
    const after = result.tries.filter((t) => why.test(t.reason ?? ""));
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((t) => t.result === "skipped" && t.status === undefined)).toBe(true);
    expect(written.lock.entries.filter((e) => e.colour === "red")).toEqual([]);
    const text = formatAuto(o);
    expect(text).toContain("Nothing looks risky so far, but Sentinly didn't get to everything.");
    expect(text).toMatch(/The app stopped answering before Sentinly was done, so what came after that wasn't tested: nothing listens/);
    expect(readFileSync(join(dir, "sentinly", "report.html"), "utf8")).toContain("The app stopped answering before Sentinly was done");
  }, 60_000);
});
