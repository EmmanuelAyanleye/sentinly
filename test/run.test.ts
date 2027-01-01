import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { formatMap, runMap } from "../src/commands/map.js";
import { loadConfig } from "../src/config/load.js";
import { SafetyError } from "../src/config/safety.js";
import { HttpClient } from "../src/http.js";
import { runMainPass, type RunResult } from "../src/run/engine.js";
import { signupPassword } from "../src/run/keys.js";
import { readLock } from "../src/lock/file.js";
import { classify, fieldsOf, findLeaks } from "../src/run/results.js";
import { startFakeBookings, type FakeBookings } from "./fake-bookings.js";
import { tempDir } from "./helpers.js";

let app: FakeBookings;
afterEach(async () => app?.close());
const http = new HttpClient();

function config(url: string, extra = ""): string {
  return `version: 1
app:
  url: ${url}
  ready: /health
actions:
  extra:
    - GET /api/me
    - GET /api/bookings
    - GET /api/users/{user_id}
    - GET /api/bookings/{bookingId}/comments/{id}
    - DELETE /api/bookings/{bookingId}/comments/{id}
resources:
  bookings:
    create: POST /api/bookings
    body: { note: "{marker}" }
    routes:
      - GET /api/bookings/{id}
      - DELETE /api/bookings/{id}
    destructive:
      - POST /api/bookings/{id}/cancel
  comments:
    parent: bookings
    create: "POST /api/bookings/{booking_id}/comments"
    body: { text: "{marker}" }
auth:
  type: token
  login: POST /api/login
  body: { email: "{email}", password: "{password}" }
accounts:
  method: signup
  signup: POST /api/signup
  signup_body: { email: "{email}", password: "{password}" }
  signup_role: customer
  set_role: PATCH /api/admin/users/{user_id}
  set_role_body: { role: "{role}" }
  admin: { email: admin@demo.local, password: admin-pass }
roles: [customer, staff]
can_access_others: [staff]
${extra}`;
}

async function run(extra = ""): Promise<{ result: RunResult; dir: string }> {
  app = await startFakeBookings();
  const dir = tempDir({ "sentinly.yml": config(app.url, extra) });
  const result = await runMainPass(loadConfig("sentinly.yml", dir, {}), http, { confirm: { yes: true }, runId: "t1" });
  return { result, dir };
}

const find = (r: RunResult, action: string, role: string, target: string) =>
  r.tries.filter((t) => t.pass === "main" && t.action === action && t.role === role && t.target === target);

describe("reading answers", () => {
  it("puts statuses into the build spec's classes", () => {
    expect([200, 204, 400, 409, 422, 401, 403, 404, 405, 500, 302, 429].map(classify)).toEqual([
      "allowed", "allowed", "rejected", "rejected", "rejected", "denied", "denied", "denied", "denied", "error", "other", "other",
    ]);
  });
  it("lists field names of an object or a list's first item", () => {
    expect(fieldsOf({ b: 1, a: 2 })).toEqual(["a", "b"]);
    expect(fieldsOf([{ id: 1, note: "x" }])).toEqual(["id", "note"]);
    expect(fieldsOf("text")).toEqual([]);
  });
  it("finds other accounts' marks, not the caller's own", () => {
    const accounts = [
      { label: "customer 1", marks: ["sn-mark-1"] },
      { label: "customer 2", marks: ["sn-mark-2", "two@sentinly.test"] },
    ];
    expect(findLeaks('{"email":"two@sentinly.test","note":"sn-mark-1"}', accounts, new Set(["customer 1"]))).toEqual(["customer 2"]);
  });
});

describe("the main pass", () => {
  it("tries record actions on own, other and other-role records, owner first", async () => {
    const { result } = await run();
    const read = "GET /api/bookings/{id}";
    const targets = result.tries.filter((t) => t.pass === "main" && t.action === read && t.role === "customer" && t.target !== "seen").map((t) => t.target);
    expect(targets).toEqual(["other", "other:staff", "own"]);

    // The hole: a customer reads the other customer's booking, and its marker comes back.
    const [other] = find(result, read, "customer", "other");
    expect(other).toMatchObject({ result: "allowed", status: 200, ownerStatus: 200, targetOwner: "customer 2", leaks: ["customer 2"] });
    expect(other?.fields).toEqual(["file", "id", "note", "status", "user_id"]);

    // Signed out is tried on every role's record and refused.
    expect(result.tries.filter((t) => t.pass === "main" && t.action === read && t.role === "anonymous" && t.target !== "seen").map((t) => [t.target, t.result])).toEqual([
      ["other:customer", "denied"],
      ["other:staff", "denied"],
    ]);
  });

  it("runs destructive actions on fresh copies, so later tries still find the records", async () => {
    const { result } = await run();
    const del = find(result, "DELETE /api/bookings/{id}", "customer", "other")[0];
    expect(del).toMatchObject({ result: "denied", ownerStatus: 204 });
    expect(find(result, "DELETE /api/bookings/{id}", "staff", "other:customer")[0]?.result).toBe("allowed");
    // Cancel is listed as destructive and comes after DELETE: every owner still has a record to cancel.
    const own = find(result, "POST /api/bookings/{id}/cancel", "customer", "own")[0];
    expect(own).toMatchObject({ result: "allowed", ownerStatus: 200 });
    // Each destructive try had its own copy, so no two tries hit the same id.
    const paths = result.tries.filter((t) => t.pass === "main" && t.action === "DELETE /api/bookings/{id}").map((t) => t.request.path);
    expect(new Set(paths).size).toBe(paths.length);
  });

  it("tries a nested record with the caller's own parent and another account's child", async () => {
    const { result } = await run();
    const mixed = find(result, "GET /api/bookings/{bookingId}/comments/{id}", "customer", "mixed")[0];
    expect(mixed).toMatchObject({ result: "allowed", targetOwner: "customer 2", leaks: ["customer 2"] });
    // The plain cross try on the other's booking is refused, as it should be.
    expect(find(result, "GET /api/bookings/{bookingId}/comments/{id}", "customer", "other")[0]?.result).toBe("denied");
  });

  it("fills ids that name an account, like {user_id}, from what the app said about each account", async () => {
    const { result } = await run();
    const users = find(result, "GET /api/users/{user_id}", "customer", "other")[0];
    expect(users).toMatchObject({ result: "allowed", leaks: ["customer 2"] });
    expect(users?.request.path).toMatch(/^\/api\/users\/\d+$/);
  });

  it("tries ids seen in answers that Sentinly didn't make, reads only", async () => {
    const { result } = await run();
    const seen = result.tries.filter((t) => t.pass === "main" && t.target === "seen");
    expect(seen.map((t) => `${t.action} ${t.role} ${t.request.path}`)).toEqual([
      "GET /api/bookings/{id} anonymous /api/bookings/900",
      "GET /api/bookings/{id} customer /api/bookings/900",
      "GET /api/bookings/{id} staff /api/bookings/900",
    ]);
  });

  it("cleans up every record it made when there's no reset", async () => {
    const { result } = await run();
    // Comment deletes are admin-only, but each comment went with its booking, so none is listed.
    // The ownerless booking a signed-out variant made can't be deleted by anyone: it's listed.
    // (The repeat sends that create again and makes another: it's tracked and listed too.)
    const ownerless = app.bookings.filter((b) => b.user_id === 0).map((b) => b.id);
    expect(ownerless.length).toBeGreaterThan(0);
    expect(app.bookings.map((b) => b.id)).toEqual([900, ...ownerless]);
    expect(app.comments).toEqual([]);
    expect(result.leftovers).toEqual([...ownerless.reverse().map((id) => `bookings ${id} (made signed out)`), "4 test accounts (set reset to remove them)"]);
  });

  it("runs reset before and after instead of cleaning up by hand", async () => {
    const { result, dir } = await run("reset: echo reset >> resets.txt");
    expect(readFileSync(join(dir, "resets.txt"), "utf8")).toBe("reset\nreset\n");
    expect(result.reset).toEqual({ before: true, after: true });
    expect(result.leftovers).toEqual([]);
  });

  it("gives the same tries in the same order on a second run", async () => {
    const first = (await run()).result;
    await app.close();
    const second = (await run()).result;
    const shape = (r: RunResult) => r.tries.map((t) => [t.action, t.role, t.target, t.result, t.leaks.join()]);
    expect(shape(second)).toEqual(shape(first));
    // Two whole runs, every pass included: more than the default 5 s on a slow machine.
  }, 30_000);

  it("stops before any request when the address isn't local", async () => {
    let calls = 0;
    const counting = new HttpClient(async () => {
      calls++;
      return new Response("{}");
    });
    const dir = tempDir({ "sentinly.yml": config("https://example.com") });
    await expect(runMainPass(loadConfig("sentinly.yml", dir, {}), counting, { confirm: { yes: true } })).rejects.toThrow(SafetyError);
    expect(calls).toBe(0);
  });
});

describe("without reset", () => {
  it("skips writes that aren't aimed at its own records, and lists them as not tried", async () => {
    app = await startFakeBookings();
    const dir = tempDir({ "sentinly.yml": config(app.url).replace("    - GET /api/me\n", "    - GET /api/me\n    - POST /api/purge\n") });
    const result = await runMainPass(loadConfig("sentinly.yml", dir, {}), http, { confirm: { yes: true }, runId: "t2" });
    expect(result.skipped).toContainEqual({ action: "POST /api/purge", reason: "a write Sentinly can't undo without reset: set reset to have it tried" });
    expect(app.requests.some((r) => r.startsWith("POST /api/purge"))).toBe(false);
  });

  function leaveJournal(dir: string, app: string, record: object): void {
    mkdirSync(join(dir, "sentinly", "runs"), { recursive: true });
    writeFileSync(
      join(dir, "sentinly", "runs", "journal.json"),
      JSON.stringify({ runId: "old1", startedAt: "2026-12-20T00:00:00.000Z", app, accounts: 4, orgs: 0, records: [record] }),
    );
  }

  it("finishes the clean-up an interrupted earlier run left in its journal", async () => {
    app = await startFakeBookings();
    const dir = tempDir({ "sentinly.yml": config(app.url) });
    // The earlier run's signup account: its password is worked out again, never read from the journal.
    app.users.push({ id: 50, email: "left@sentinly.test", password: signupPassword(dir, "old1", "left@sentinly.test"), role: "customer" });
    app.bookings.push({ id: 777, user_id: 50, note: "from a killed run", status: "active" });
    leaveJournal(dir, app.url, { resource: "bookings", id: 777, deletePath: "/api/bookings/777", owner: { label: "customer 1", email: "left@sentinly.test" } });
    const result = await runMainPass(loadConfig("sentinly.yml", dir, {}), http, { confirm: { yes: true }, runId: "t3" });
    expect(app.bookings.some((b) => b.id === 777)).toBe(false);
    expect(result.leftovers[0]).toBe("4 test accounts from run old1 (set reset to remove them)");
    expect(existsSync(join(dir, "sentinly", "runs", "journal.json"))).toBe(false);
  });

  it("never acts on a journal from another app, and keeps it aside", async () => {
    app = await startFakeBookings();
    const dir = tempDir({ "sentinly.yml": config(app.url) });
    app.bookings.push({ id: 777, user_id: 1, note: "someone else's", status: "active" });
    leaveJournal(dir, "http://127.0.0.1:9", { resource: "bookings", id: 777, deletePath: "/api/bookings/777", owner: { label: "customer 1", email: "x@sentinly.test" } });
    const result = await runMainPass(loadConfig("sentinly.yml", dir, {}), http, { confirm: { yes: true }, runId: "t5" });
    expect(app.bookings.some((b) => b.id === 777)).toBe(true);
    expect(app.requests).not.toContain("DELETE /api/bookings/777");
    expect(result.leftovers[0]).toMatch(/^an unfinished run \(old1\) for another app, http:\/\/127\.0\.0\.1:9: its journal is kept as sentinly\/runs\/journal-old1-other-app\.json/);
    expect(existsSync(join(dir, "sentinly", "runs", "journal-old1-other-app.json"))).toBe(true);
  });

  it("never writes a password or token under sentinly/runs/, with manual accounts from the environment", async () => {
    app = await startFakeBookings();
    const testPw = randomBytes(8).toString("hex");
    for (const [id, email, role] of [[60, "m1@t.test", "customer"], [61, "m2@t.test", "customer"], [62, "s1@t.test", "staff"], [63, "s2@t.test", "staff"]] as const) {
      app.users.push({ id, email, password: testPw, role });
    }
    const manual = `accounts:
  method: manual
  accounts:
    customer: [{ email: m1@t.test, password: "\${TEST_PW}" }, { email: m2@t.test, password: "\${TEST_PW}" }]
    staff: [{ email: s1@t.test, password: "\${TEST_PW}" }, { email: s2@t.test, password: "\${TEST_PW}" }]
roles:`;
    const dir = tempDir({ "sentinly.yml": config(app.url).replace(/accounts:[\s\S]*?roles:/, manual) });
    const runs = join(dir, "sentinly", "runs");
    const filesUnderRuns = () =>
      existsSync(runs) ? readdirSync(runs).map((name) => readFileSync(join(runs, name), "utf8")) : [];
    let duringRun: string[] = [];
    // Read every file while the journal is full: just before the clean-up starts.
    const log = (line: string) => {
      if (line.endsWith(" tries")) duringRun = filesUnderRuns();
    };
    await runMap({ cwd: dir, env: { TEST_PW: testPw }, confirm: { yes: true }, log });
    const tokens = [...app.tokens.keys()];
    expect(tokens.length).toBeGreaterThan(0);
    expect(duringRun.join("")).toContain('"records"');
    for (const text of [...duringRun, ...filesUnderRuns()]) {
      expect(text).not.toContain(testPw);
      for (const token of tokens) expect(text).not.toContain(token);
      expect(text).not.toMatch(/"(password|token)"/);
    }
  });

  it("stops on Ctrl+C, removes what it made, and says what's left", async () => {
    app = await startFakeBookings();
    const dir = tempDir({ "sentinly.yml": config(app.url) });
    const log = (line: string) => {
      if (line.endsWith("accounts signed in")) setImmediate(() => process.emit("SIGINT"));
    };
    const loaded = loadConfig("sentinly.yml", dir, {});
    const stopped = runMainPass(loaded, http, { confirm: { yes: true }, runId: "t4", log });
    await expect(stopped).rejects.toThrow(/^Stopped before the end\. Still in the app: 4 test accounts/);
    expect(app.bookings.map((b) => b.id)).toEqual([900]);
    expect(app.comments).toEqual([]);
    expect(existsSync(join(dir, "sentinly", "runs", "journal.json"))).toBe(false);
    expect(process.listenerCount("SIGINT")).toBe(0);
  });
});

describe("sentinly map", () => {
  it("stops before any request on a lock with a merge conflict, and --force writes a new one", async () => {
    app = await startFakeBookings();
    const dir = tempDir({ "sentinly.yml": config(app.url) });
    mkdirSync(join(dir, "sentinly"));
    writeFileSync(join(dir, "sentinly", "sentinly.lock"), '<<<<<<< HEAD\n{"version": 1, "entries": []}\n=======\n{"version": 1, "entries": []}\n>>>>>>> other\n');
    await expect(runMap({ cwd: dir, env: {}, confirm: { yes: true } })).rejects.toThrow(
      "sentinly.lock has a merge conflict: fix it, or run npx sentinly map --force to write a new one.",
    );
    expect(app.requests).toEqual([]);
    const outcome = await runMap({ cwd: dir, env: {}, confirm: { yes: true }, force: true });
    expect(outcome.written).toMatchObject({ path: "sentinly/sentinly.lock", asNew: false });
    expect(readLock(join(dir, "sentinly", "sentinly.lock"))?.entries.length).toBeGreaterThan(0);
  });

  it("saves the raw results in sentinly/runs/ with a .gitignore, and sums them up", async () => {
    app = await startFakeBookings();
    const dir = tempDir({ "sentinly.yml": config(app.url) });
    const outcome = await runMap({ cwd: dir, env: {}, confirm: { yes: true } });
    expect(outcome.saved).toMatch(/^sentinly\/runs\/\d{8}-\d{6}Z-[0-9a-f]{6}\.json$/);
    const saved = JSON.parse(readFileSync(join(dir, outcome.saved), "utf8")) as RunResult;
    expect(saved.tries.length).toBe(outcome.result.tries.length);
    expect(readFileSync(join(dir, "sentinly", ".gitignore"), "utf8")).toContain("runs/");
    expect(readdirSync(join(dir, "sentinly", "runs"))).toHaveLength(1);
    expect(formatMap(outcome)).toMatch(/^3 roles, 10 actions, \d+ tries\. \d+ look risky, \d+ need a look\. Report: sentinly\/report\.html\nLock file: sentinly\/sentinly.lock \(\d+ entries\)/);
    expect(existsSync(join(dir, "sentinly", "state.json"))).toBe(true);
  });
});

describe("actions that close the caller's own account", () => {
  it("are told apart from every other action, so they can run last", async () => {
    const { endsOwnAccount } = await import("../src/run/engine.js");
    for (const [m, p] of [["DELETE", "/api/v1/users/me"], ["DELETE", "/api/account"], ["POST", "/api/me/deactivate"], ["PATCH", "/me/close"]]) expect(endsOwnAccount(m!, p!)).toBe(true);
    for (const [m, p] of [["GET", "/api/v1/users/me"], ["PATCH", "/api/v1/users/me"], ["DELETE", "/api/v1/users/{user_id}"], ["DELETE", "/api/items/{id}"], ["POST", "/api/me/avatar"]]) expect(endsOwnAccount(m!, p!)).toBe(false);
  });
});

describe("a test account's password", () => {
  it("is the same every time, and always has a digit, a capital and a small letter", () => {
    const dir = tempDir();
    const emails = Array.from({ length: 400 }, (_, i) => `sentinly-user-${i}@example.com`);
    const all = emails.map((e) => signupPassword(dir, "run1", e));
    expect(all.filter((p) => !/\d/.test(p) || !/[A-Z]/.test(p) || !/[a-z]/.test(p))).toEqual([]);
    expect(emails.map((e) => signupPassword(dir, "run1", e))).toEqual(all);
    expect(new Set(all).size).toBe(all.length);
  });
});
