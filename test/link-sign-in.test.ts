// Apps that sign people in with a link and no password, and print it where a developer sees it.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { csrfHeaders, fetchCsrf } from "../src/auth/csrf.js";
import { askForLink, linkTokens, type Printed } from "../src/auth/link.js";
import { whoseIs, whoseSession } from "../src/auth/whose.js";
import { canRun, formatAuto, runAuto } from "../src/commands/auto.js";
import { ConfigError, loadConfig, parseConfig } from "../src/config/load.js";
import { linkSignIn } from "../src/copy/people.js";
import { findApi } from "../src/copy/project.js";
import { HttpClient, type HttpResponse } from "../src/http.js";
import { runCheck, unsureOf } from "../src/commands/check.js";
import { smallApp } from "./small-app.js";

const START = `
import { randomBytes } from "node:crypto";
import { app, server, signIn } from "./router.js";
const users = [], notes = [], links = new Map();
const personOf = (email) => { let u = users.find((x) => x.email === email); if (!u) users.push((u = { id: users.length + 1, email })); return u; };
const base = "http://localhost:5173";
app.get("/health", (req, res) => res.json(200, { ok: true }));
`;
const SEND = (print: string, at = "/auth/magic-link") => `
app.post("${at}", (req, res) => {
  const { email } = req.body;
  if (!/@/.test(email ?? "")) return res.json(400, { error: "email is needed" });
  const token = randomBytes(24).toString("hex");
  links.set(token, personOf(email));
  ${print}
  res.json(202, {});
});
`;
const PRINT = "console.log(`Sign-in link for ${email}:\\n${base}/verify?token=${token}`);";
const VERIFY = `
app.post("/auth/verify", (req, res) => {
  const { token } = req.body;
  const user = links.get(token);
  links.delete(token);
  if (!user) return res.json(401, { error: "old link" });
  signIn(res, user);
  res.json(201, { id: user.id, email: user.email });
});
`;
/** HOLE, when it isn't safe: anyone signed in can read anyone's note. */
const NOTES = (safe = false) => `
app.post("/notes", (req, res) => {
  if (!req.user) return res.json(401, {});
  const note = { title: String(req.body.title ?? ""), owner: req.user.id, id: notes.length + 1 };
  notes.push(note);
  res.json(201, { insertId: note.id });
});
app.get("/notes/:id", (req, res) => {
  const note = notes.find((n) => n.id === Number(req.params.id));
  if (!req.user) return res.json(401, {});
  return note && ${safe ? "note.owner === req.user.id" : "true"} ? res.json(200, note) : res.json(404, {});
});
`;
const END = "server.listen(process.env.PORT ?? 3000);\n";

const files = (dir: string, at = ""): string[] => readdirSync(join(dir, at)).flatMap((n) => (n === "node_modules" ? [] : statSync(join(dir, at, n)).isDirectory() ? files(dir, join(at, n)) : [join(at, n)]));
async function first(main: string) {
  const dir = smallApp(main);
  const said: string[] = [];
  const out = await runAuto({ cwd: dir, env: {}, yes: true, keepAnswers: true, log: (l) => said.push(l), detail: (l) => said.push(l) });
  const config = parse(readFileSync(join(dir, "sentinly.yml"), "utf8")) as Record<string, any>;
  const red = [...new Set(out.map!.written.lock.entries.filter((e) => e.colour === "red").map((e) => `${e.role} ${e.action}`))].sort();
  return { dir, out, config, red, said };
}

describe("an app that prints its sign-in links", () => {
  it("is signed in to with them, the hole is found, and no link is kept", async () => {
    const { dir, config, red, out, said } = await first(START + SEND(PRINT) + VERIFY + NOTES() + END);
    expect(config.auth).toMatchObject({ type: "cookie", login: "POST /auth/verify", body: { token: "{link_token}" }, link: { send: "POST /auth/magic-link", body: { email: "{email}" } } });
    expect(config.accounts).toMatchObject({ signup: "POST /auth/magic-link", signup_body: { email: "{email}" } });
    expect(JSON.stringify(config.accounts.signup_body)).not.toContain("password");
    expect(red).toEqual(["user GET /notes/{id}"]);
    expect(said.join("\n")).toContain("Signed in with POST /auth/verify, and the link the app printed after POST /auth/magic-link");
    // Who each account is comes from following the link, as asking for it says nothing.
    expect(new Set(out.map!.result.accounts.map((a) => a.userId)).size).toBe(2);
    expect(await runAuto({ cwd: dir, env: {} })).toMatchObject({ kind: "check", exit: 0 });
    const kept = files(dir).filter((f) => f.startsWith("sentinly")).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
    expect(kept.match(/(?<![0-9a-f])[0-9a-f]{48}(?![0-9a-f])/g)).toBeNull();
  });

  it.each([
    ["late", "setTimeout(() => console.log(`${base}/verify?token=${token}`), 300);"],
    ["twice, the second time late", "const say = () => console.log(`${base}/verify?token=${token}`); say(); setTimeout(say, 120);"],
    ["among others' links", "console.log(`Docs: https://example.com/docs/a-page-that-is-long-1\\nFor ${email}: ${base}/verify?token=${token}&lang=en.`);"],
  ])("never signs one account in with another's link, printed %s", async (_name, print) => {
    const { red, out } = await first(START + SEND(print) + VERIFY + NOTES(true) + END);
    expect(red).toEqual([]);
    expect(out.map!.result.accounts.map((a) => a.userId)).toHaveLength(2);
    expect(new Set(out.map!.result.accounts.map((a) => a.userId)).size).toBe(2);
    expect(out.map!.written.lock.entries.find((e) => e.action === "GET /notes/{id}" && e.target === "other")?.result).toBe("denied");
  });

  /** Prints the link of whoever asked before, and the address of whoever asks now. */
  const BEFORE = "const had = last; last = token; console.log(`Sign-in link: ${base}/verify?token=${had ?? token}`);";
  const LAST = "let last;\n";
  /** Says nothing about who it signed in. */
  const QUIET = VERIFY.replace("{ id: user.id, email: user.email }", "{}");
  const ME = (path: string, body: string) => `
app.get("${path}", (req, res) => (req.user ? res.json(200, ${body}) : res.json(401, {})));
`;
  it.each([
    ["what it answers", VERIFY, ""],
    ["the account's own page", QUIET, ME("/me", "{ email: req.user.email }")],
    ["the account's own page, where the person is further in", QUIET, ME("/account/profile", "{ data: { user: { email: req.user.email } } }")],
  ])("stops when the link signed in somebody else, by %s", async (_name, verify, me) => {
    const dir = smallApp(START + LAST + SEND(BEFORE) + verify + me + NOTES(true) + END);
    await expect(runAuto({ cwd: dir, env: {} })).rejects.toThrow(/POST \/auth\/verify signed in a different account from the one the link was for/);
    expect(existsSync(join(dir, "sentinly.lock"))).toBe(false);
  }, 60_000);

  /** HOLE: anybody can read all the notes, signed out too. */
  const EXPORT = `
app.get("/export", (req, res) => res.json(200, { notes }));
`;
  /** With no address beside it. */
  const BARE = "console.log(`Sign-in link: ${base}/verify?token=${token}`);";
  it("says so when nothing tells whose account it is, and is only sure of what signed out gets", async () => {
    const { dir, out, red, said } = await first(START + SEND(BARE) + QUIET + NOTES() + EXPORT + END);
    expect(red).toEqual(["anonymous GET /export", "broken_token GET /export"]);
    const note = out.map!.written.lock.entries.find((e) => e.action === "GET /notes/{id}" && e.target === "other")!;
    expect(note).toMatchObject({ colour: "yellow", why: expect.stringMatching(/^unsure: .*nothing says whose account the sign-in link opened$/) });
    for (const text of [said.join("\n"), formatAuto(out), readFileSync(join(dir, "sentinly", "report.html"), "utf8").replaceAll("&#39;", "'")]) expect(text).toContain("nothing in it says whose account a link opened");
    expect(await runAuto({ cwd: dir, env: {} })).toMatchObject({ kind: "check", exit: 0 });
  });

  it("never calls it clean then, on the screen, in the report or in JSON", async () => {
    const { dir, out, red } = await first(START + SEND(BARE) + QUIET + NOTES() + END);
    expect(red).toEqual([]);
    const html = readFileSync(join(dir, "sentinly", "report.html"), "utf8").replaceAll("&#39;", "'");
    for (const text of [formatAuto(out), html]) {
      expect(text).toContain("Sentinly can't say if this is safe, because it couldn't judge what anybody signed in got");
      expect(text).not.toMatch(/Nothing looks risky|Every red rule passed/);
    }
    const check = await runCheck({ cwd: dir, env: {} });
    expect(check).toMatchObject({ exit: 0, open: [], changes: [] });
    expect(unsureOf(check.result)).toEqual({ whoseUnknown: true, unsure: [expect.stringContaining("nothing in it says whose account a link opened")] });
  });

  it.each([
    ["on the line above", PRINT],
    ["on the same line", "console.log(`Sign-in link for ${email}: ${base}/verify?token=${token}`);"],
    ["in a message, twice", "console.log({ from: 'hello@shop.example', to: email, subject: 'Sign in' }); console.log(`<a href=\"${base}/verify?token=${token}\">Sign in</a> or open ${base}/verify?token=${token}`);"],
    ["in the link itself", "console.log(`${base}/verify?email=${encodeURIComponent(email)}&token=${token}`);"],
  ])("takes the app's word for whose link it is when it prints it beside the address, %s", async (_name, print) => {
    const { red, out } = await first(START + SEND(print) + QUIET + NOTES() + END);
    expect(red).toEqual(["user GET /notes/{id}"]);
    expect(out.map!.result.whoseUnknown).toBeUndefined();
  });

  it("still stops when a page says it's another account, whatever was printed beside the link", async () => {
    const wrong = "const had = last; last = token; console.log(`Sign-in link for ${email}: ${base}/verify?token=${had ?? token}`);";
    const dir = smallApp(START + LAST + SEND(wrong) + QUIET + ME("/me", "{ email: req.user.email }") + NOTES(true) + END);
    await expect(runAuto({ cwd: dir, env: {} })).rejects.toThrow(/signed in a different account from the one the link was for/);
  }, 60_000);

  it.each([
    ["before the account's own", "/account", "/me"],
    ["in what signing in answers", "", "/me"],
  ])("goes on when a page has the address of the one who pays for it on it, %s", async (_name, page, mine) => {
    const owner = "{ plan: 'free', seats: 5, email: users[0].email }";
    const verify = page ? QUIET : VERIFY.replace("{ id: user.id, email: user.email }", `{ account: ${owner} }`);
    const { red, out } = await first(START + SEND(BARE) + verify + (page ? ME(page, owner) : "") + ME(mine, "{ email: req.user.email }") + NOTES() + END);
    expect(red).toEqual(["user GET /notes/{id}"]);
    expect(out.map!.result.whoseUnknown).toBeUndefined();
  });

  it("doesn't take the id a link was given for the account's", async () => {
    // The second account's link has the first account's id, and the other way around.
    const send = SEND(BARE).replace("res.json(202, {});", "const { id } = personOf(email); res.json(202, { id: id % 2 ? id + 1 : id - 1 });");
    const { red, out } = await first(START + send + QUIET + ME("/me", "{ user_id: req.user.id }") + NOTES() + END);
    expect(red).toEqual([]);
    expect(out.map!.result.whoseUnknown).toBe(true);
  });

  it("is sure again when a page says it, and not when it says the same to anybody", async () => {
    const me = await first(START + SEND(BARE) + QUIET + ME("/session", "{ user: { email: req.user.email } }") + NOTES() + END);
    expect(me.red).toEqual(["user GET /notes/{id}"]);
    const newest = `
app.get("/newest", (req, res) => res.json(200, { email: users.at(-1)?.email }));
`;
    const anybody = await first(START + SEND(BARE) + QUIET + newest + NOTES() + END);
    expect(anybody.red.filter((r) => r.startsWith("user"))).toEqual([]);
  });

  it("works when the link is opened with GET, with its token in the path or the address, and a guarded cookie", async () => {
    const GUARD = `
const NAME = "__Host-csrf";
const same = (req, res) => { const c = String(req.headers.cookie ?? "").split("; ").find((x) => x.startsWith(NAME + "="))?.slice(NAME.length + 1); return (c && c === req.headers["x-csrf-token"]) || (res.json(403, { error: "csrf" }), false); };
`;
    const get = (path: string, from: string) => `
app.get("${path}", (req, res) => {
  const user = links.get(${from});
  if (!user) return res.json(401, { error: "old link" });
  user.session = randomBytes(16).toString("base64url");
  res.json(200, { token: user.session, user: { id: user.id, email: user.email } });
});
`;
    const byToken = `
const who = (req) => users.find((u) => u.session && req.headers.authorization === "Bearer " + u.session);
`;
    const notes = NOTES().replaceAll("{\n  if (!req.user)", "{\n  req.user = who(req);\n  if (!req.user)").replace("  if (!req.user) return res.json(401, {});\n  const note = { ", "  if (!same(req, res)) return;\n  if (!req.user) return res.json(401, {});\n  const note = { ").replace("  const note = notes.find", "  req.user = who(req);\n  const note = notes.find");
    const send = SEND("console.log(`${base}/auth/magic/${token}`);", "/auth/passwordless").replace("(req, res) => {\n", "(req, res) => {\n  if (!same(req, res)) return;\n");
    const path = await first(START + GUARD + byToken + send + get("/auth/magic/:token", "req.params.token") + notes + END);
    expect(path.config.auth).toMatchObject({ type: "token", token_field: "token", login: "GET /auth/magic/{link_token}", csrf: { cookie: "__Host-csrf", header: "x-csrf-token" } });
    expect(path.config.auth.csrf).not.toHaveProperty("from");
    expect(path.red).toEqual(["user GET /notes/{id}"]);

    const query = await first(START + byToken + SEND(PRINT) + get("/auth/verify", 'new URL(req.url, base).searchParams.get("token")') + notes.replaceAll("  if (!same(req, res)) return;\n", "") + END);
    expect(query.config.auth).toMatchObject({ login: "GET /auth/verify", body: { token: "{link_token}" } });
    expect(query.red).toEqual(["user GET /notes/{id}"]);
  });

  it("says so when no link is printed, and writes nothing", async () => {
    const dir = smallApp(START + SEND("") + VERIFY + NOTES() + END);
    await expect(runAuto({ cwd: dir, env: {} })).rejects.toThrow(/POST \/auth\/magic-link answered 202, but the app printed no sign-in link/);
    expect(existsSync(join(dir, "sentinly.yml"))).toBe(false);
  }, 60_000);

  it("isn't used when there's a password too", async () => {
    const both = `
app.post("/signup", (req, res) => { const { email, password } = req.body; if (!email || !password) return res.json(400, { error: "email and password are needed" }); const u = personOf(email); u.password = password; res.json(201, { id: u.id, email }); });
app.post("/login", (req, res) => { const { email, password } = req.body; const u = users.find((x) => x.email === email && x.password === password); if (!u) return res.json(401, {}); signIn(res, u); res.json(200, {}); });
`;
    const { config } = await first(START + SEND(PRINT) + VERIFY + both + NOTES() + END);
    expect(config.auth.login).toBe("POST /login");
    expect(config.auth).not.toHaveProperty("link");
  });
});

describe("what's taken for a sign-in link", () => {
  const of = (...routes: string[]) => {
    const found = linkSignIn(findApi(smallApp(START + routes.map((r) => `app.${r.split(" ")[0]!.toLowerCase()}("${r.split(" ")[1]}", (req, res) => { const { ${r.split(" ").slice(2).join(" ")} } = req.body; res.json(200, {}); });`).join("\n") + END))!);
    return found && [found.send.path, `${found.verify.method} ${found.verify.path}`, found.field];
  };
  it("needs one that sends it and one that takes it", () => {
    expect(of("POST /auth/magic-link email", "POST /auth/verify token")).toEqual(["/auth/magic-link", "POST /auth/verify", "token"]);
    expect(of("POST /login email", "POST /login/verify code")).toEqual(["/login", "POST /login/verify", "code"]);
    expect(of("POST /auth/email-link email", "GET /auth/callback", "POST /auth/verify-email token")).toEqual(["/auth/email-link", "GET /auth/callback", "token"]);
    expect(of("POST /auth/magic-link email")).toBeUndefined();
    expect(of("POST /login email, password", "POST /auth/verify token")).toBeUndefined();
    expect(of("POST /links url", "GET /links/:id")).toBeUndefined();
    expect(of("POST /auth/magic-link email", "POST /orders/confirm token")).toBeUndefined();
  });
  it("is enough to know before anything runs", () => {
    expect(canRun(smallApp(START + SEND(PRINT) + VERIFY + END))).toMatchObject({ firebase: false });
  });
  it("reads the token where links have it", () => {
    const tokens = (text: string) => linkTokens(text).map((l) => l.token);
    expect(tokens("Open http://localhost:3000/verify?email=a%40example.com&token=abc%2Bdef123.")).toEqual(["abc+def123"]);
    expect(tokens('<a href="http://localhost:3000/#/verify?code=123456">')).toEqual(["123456"]);
    expect(tokens("\u001b[36mhttp://localhost:3000/auth/magic/a1b2c3d4e5f6a7b8c9d0\u001b[39m")).toEqual(["a1b2c3d4e5f6a7b8c9d0"]);
    expect(tokens("Listening on http://localhost:3000 and http://localhost:3000/documentation-pages http://localhost:3000/?v=1")).toEqual([]);
  });
});

describe("waiting for a link", () => {
  const ok = { status: 200, text: "" } as HttpResponse;
  const link = (token: string) => `http://localhost/verify?token=${token}\n`;
  const output = () => {
    let text = "";
    const printed: Printed = { mark: () => text.length, since: (n) => text.slice(n) };
    return { printed, say: (more: string) => void (text += more) };
  };
  it("goes one at a time, and never takes one it has seen", async () => {
    const { printed, say } = output();
    const ask = (email: string, token: string, after: number) => askForLink(printed, email, async () => (setTimeout(() => say(link(token)), after), ok), 1_000);
    const both = await Promise.all([ask("a@example.com", "token-of-a", 150), ask("b@example.com", "token-of-b", 5)]);
    expect(both.map((b) => b.token)).toEqual(["token-of-a", "token-of-b"]);
    say(link("token-of-a"));
    expect((await askForLink(printed, "a@example.com", async () => (say(link("token-of-a")), ok), 100)).token).toBeUndefined();
  });
  it("lets what was asked for before be printed first", async () => {
    const { printed, say } = output();
    // Somebody else's, on its way already when this one is asked for.
    setTimeout(() => say("Sending\n"), 20);
    setTimeout(() => say(link("token-of-other")), 60);
    const got = await askForLink(printed, "me@example.com", async () => (setTimeout(() => say(link("token-of-mine")), 200), ok), 2_000);
    expect(got.token).toBe("token-of-mine");
  });
  it("says when the app printed it for that address, and only then", async () => {
    const [me, other] = ["sentinly-me-1@example.com", "sentinly-you-2@example.com"];
    const named = async (text: string) => {
      const { printed, say } = output();
      return (await askForLink(printed, me, async () => (say(text), ok), 1_000)).named;
    };
    const url = (token: string) => link(token).trim();
    expect(await named(`To: Me <${me}>\nFrom: shop <no-reply@shop.example>\n\nHello,\nsign in here: ${url("token-1")}\n`)).toBe(true);
    expect(await named(`{ to: [ '${me}' ], html: '<a href="${url("token-1")}">${url("token-1")}</a>' }\n`)).toBe(true);
    expect(await named(`link for ${other}: ${url("token-of-other")}\nlink for ${me}: ${url("token-of-mine")}\n`)).toBe(true);
    for (const text of [
      url("token-1"),
      `POST /auth/magic-link { to: '${me}' }\n${url("token-1")}\n`,
      `{ email: '${me}' }\n${url("token-1")}\n`,
      `select * from users where email = '${me}' for update\nparams: for ${me}\n${url("token-1")}\n`,
      `link for ${other}: ${url("token-1")}\n`,
      `to ${me} and to ${other}: ${url("token-1")}\n`,
      `for ${me}: ${url("token-1")} ${url("token-2")}\n`,
      `to: ${me}\n${"x".repeat(3_000)}\n${url("token-1")}\n`,
    ]) expect([text, await named(text)]).toEqual([text, undefined]);
  });
  it("takes the one beside the address, and waits for none when asking was refused", async () => {
    const { printed, say } = output();
    const got = await askForLink(printed, "me@example.com", async () => (say(`${link("token-of-other")}for ME@example.com: ${link("token-of-mine")}`), ok), 1_000);
    expect(got.token).toBe("token-of-mine");
    const first = await askForLink(printed, "me@example.com", async () => (say(`for me@example.com: ${link("token-of-mine-2")}${link("token-of-other-2")}`), ok), 1_000);
    expect(first.token).toBe("token-of-mine-2");
    const since = Date.now();
    expect(await askForLink(printed, "me@example.com", async () => ({ status: 429, text: "" }) as HttpResponse, 5_000)).toEqual({ res: { status: 429, text: "" } });
    expect(Date.now() - since).toBeLessThan(2_000);
  });
});

describe("whose account it is", () => {
  const me = { email: "sentinly-me@example.com", userId: 7, others: [8] };
  const other = "sentinly-other@example.com";
  it.each([
    [{ email: "Sentinly-Me@example.com" }, "theirs"],
    [{ data: { user: { email: me.email } } }, "theirs"],
    [{ email: other }, "somebody else's"],
    [{ email: "help@company.example" }, undefined],
    [[{ email: other }], undefined],
    [{ latest: { email: other } }, undefined],
    [{ user_id: "7" }, "theirs"],
    [{ user: { id: 8 } }, "somebody else's"],
    [{ user: { id: 9 } }, undefined],
    [{ id: 8 }, undefined],
    [null, undefined],
  ])("%j", (json, whose) => {
    expect(whoseIs(json, me, true)).toBe(whose);
    // A page about somebody else may name them.
    if (whose !== "theirs") expect(whoseIs(json, me, false)).toBeUndefined();
  });
});

describe("asking the app whose account it is", () => {
  const me = { email: "sentinly-me@example.com", userId: 7, others: [8] };
  const other = "sentinly-other@example.com";
  /** An app with these pages: what somebody signed in gets, and somebody signed out. */
  const ask = (pages: Record<string, [unknown, unknown]>) => {
    const request = async (_method: string, url: string, { headers }: { headers: Record<string, string> }) => {
      const [signedIn, signedOut] = pages[new URL(url).pathname]!;
      const json = headers.Cookie ? signedIn : signedOut;
      return { status: json === undefined ? 401 : 200, json } as HttpResponse;
    };
    return whoseSession({ request } as unknown as HttpClient, "http://localhost:1", { Cookie: "sid=x" }, me, {}, Object.keys(pages));
  };
  it("doesn't go by what anybody gets there, signed out too", async () => {
    expect(await ask({ "/me": [{ email: me.email }, undefined] })).toBe("theirs");
    expect(await ask({ "/me": [{ email: other }, undefined] })).toBe("somebody else's");
    expect(await ask({ "/newest": [{ email: me.email }, { email: me.email }] })).toBeUndefined();
    expect(await ask({ "/account": [{ email: other }, { email: other }] })).toBeUndefined();
  });
  it("can't tell when the account's own page names somebody else and only another page names them", async () => {
    expect(await ask({ "/me": [{ email: other }, undefined], "/dashboard": [{ email: me.email }, undefined] })).toBeUndefined();
    expect(await ask({ "/account": [{ email: other }, undefined], "/me": [{ email: me.email }, undefined] })).toBe("theirs");
    expect(await ask({ "/dashboard": [{ email: me.email }, undefined] })).toBe("theirs");
  });
});

describe("auth.link and a made-up CSRF value", () => {
  const yml = (auth: string, start = "start: { command: npm start }\n") => `version: 1\napp: { url: http://localhost:3000 }\n${start}auth: { type: cookie, login: POST /verify, body: { token: "{link_token}" }, ${auth} }\nroles: [user]\naccounts: { method: signup, signup: POST /magic, signup_body: { email: "{email}" } }\n`;
  const LINK = 'link: { send: POST /magic, body: { email: "{email}" } }';
  const problems = (text: string) => {
    try {
      parseConfig(text, {});
      return "";
    } catch (err) {
      return (err as ConfigError).problems.join("\n");
    }
  };
  it("only work where they can", () => {
    expect(problems(yml(LINK))).toBe("");
    expect(problems(yml(LINK, ""))).toMatch(/auth\.link.*only works with start/);
    expect(problems(yml(`${LINK}, csrf: { cookie: x }`))).toBe("");
    expect(problems(yml(`${LINK}, csrf: { field: x }`))).toMatch(/set from/);
    const dir = smallApp("");
    writeFileSync(join(dir, "sentinly.yml"), yml(LINK));
    expect(() => loadConfig("sentinly.yml", dir, { SENTINLY_URL: "http://localhost:4000" })).toThrow(/auth\.link/);
  });
  it("sends the same new value in both places, beside the cookies that are there", async () => {
    const csrf = { cookie: "__Host-csrf", header: "x-csrf-token" };
    const [one, two] = [await fetchCsrf(new HttpClient(), "http://localhost:1", csrf, "sid=abc"), await fetchCsrf(new HttpClient(), "http://localhost:1", csrf)];
    expect(csrfHeaders(csrf, one)).toEqual({ Cookie: `sid=abc; __Host-csrf=${one.token}`, "x-csrf-token": one.token });
    expect(one.token).not.toBe(two.token);
  });
});
