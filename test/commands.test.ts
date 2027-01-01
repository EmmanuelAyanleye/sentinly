import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ApproveError, formatApprove, runApprove } from "../src/commands/approve.js";
import type { LockEntry } from "../src/lock/entries.js";
import { CheckError, formatCheck, runCheck } from "../src/commands/check.js";
import { runMap } from "../src/commands/map.js";
import { formatReplay, runReplay } from "../src/commands/replay.js";
import { startReview } from "../src/commands/review.js";
import { readLock } from "../src/lock/file.js";
import { ScopeError } from "../src/run/engine.js";
import { startFakeBookings, type FakeBookings } from "./fake-bookings.js";
import { tempDir } from "./helpers.js";

let app: FakeBookings;
afterEach(async () => app?.close());

function config(url: string, mayCross = "[staff]"): string {
  return `version: 1
app:
  url: ${url}
  ready: /health
actions:
  extra:
    - GET /api/me
resources:
  bookings:
    create: POST /api/bookings
    body: { note: "{marker}" }
    routes:
      - GET /api/bookings/{id}
      - DELETE /api/bookings/{id}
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
can_access_others: ${mayCross}
`;
}

const opts = (dir: string) => ({ cwd: dir, env: {}, confirm: { yes: true } });
const lockOf = (dir: string) => readLock(join(dir, "sentinly", "sentinly.lock"))!;

async function mapped(): Promise<string> {
  app = await startFakeBookings();
  const dir = tempDir({ "sentinly.yml": config(app.url) });
  await runMap(opts(dir));
  return dir;
}

describe("sentinly check and approve", () => {
  it("needs a lock file first", async () => {
    app = await startFakeBookings();
    const dir = tempDir({ "sentinly.yml": config(app.url) });
    await expect(runCheck(opts(dir))).rejects.toThrow(CheckError);
  });

  it("reports nothing on the same code, and never changes the lock", async () => {
    const dir = await mapped();
    const before = readFileSync(join(dir, "sentinly", "sentinly.lock"), "utf8");
    const outcome = await runCheck(opts(dir));
    expect(outcome).toMatchObject({ exit: 0, changes: [], open: [] });
    expect(formatCheck(outcome)).toMatch(/^No changes since your last approval\./);
    expect(readFileSync(join(dir, "sentinly", "sentinly.lock"), "utf8")).toBe(before);
  });

  it("shows exactly a planted change, and approve brings the next check back to 0", async () => {
    const dir = await mapped();
    // The planted change: staff may no longer act on others' records.
    writeFileSync(join(dir, "sentinly.yml"), config(app.url, "[]"));
    const outcome = await runCheck(opts(dir));
    expect(outcome.exit).toBe(1);
    expect(outcome.changes.length).toBeGreaterThan(0);
    expect(outcome.changes.every((c) => c.kind === "changed" && c.entry.role === "staff" && c.before!.colour !== "red" && c.entry.colour === "red")).toBe(true);
    const approved = runApprove({ all: true, ...opts(dir) });
    expect(approved.approved).toHaveLength(outcome.changes.length);
    expect(formatApprove(approved)).toMatch(/^Approved \d+ into sentinly\/sentinly.lock, from the last sentinly check, [\d-]+ [\d:]+ UTC:/);
    expect(lockOf(dir).entries.filter((e) => e.role === "staff" && e.colour === "red").every((e) => e.verdict === "expected" && e.approved)).toBe(true);
    expect((await runCheck(opts(dir))).exit).toBe(0);
  });

  it("keeps an entry marked wrong open until its result changes, then calls it fixed", async () => {
    const dir = await mapped();
    const lock = lockOf(dir);
    const target = lock.entries.find((e) => e.role === "staff" && e.colour === "expected")!;
    const path = join(dir, "sentinly", "sentinly.lock");
    writeFileSync(path, readFileSync(path, "utf8").replace(`"id":"${target.id}"`, `"id":"${target.id}"`).replace(new RegExp(`("id":"${target.id}"[^\\n]*)"verdict":"unreviewed"`), '$1"verdict":"wrong"'));
    const open = await runCheck(opts(dir));
    expect(open).toMatchObject({ exit: 1, changes: [] });
    expect(open.open.map((e) => e.id)).toEqual([target.id]);
    writeFileSync(join(dir, "sentinly.yml"), config(app.url, "[]"));
    const fixed = await runCheck(opts(dir));
    expect(fixed.open).toEqual([]);
    expect(fixed.fixed.map((f) => f.before.id)).toContain(target.id);
  });

  it("approves the newest of the last check and the last map, and says which", async () => {
    const dir = await mapped();
    writeFileSync(join(dir, "sentinly.yml"), config(app.url, "[]"));
    expect((await runCheck(opts(dir))).exit).toBe(1);
    writeFileSync(join(dir, "sentinly.yml"), config(app.url));
    await runMap(opts(dir));
    const outcome = runApprove({ all: true, ...opts(dir) });
    expect(outcome.approved).toEqual([]);
    expect(outcome.from).toMatch(/^sentinly map, /);
    expect(formatApprove(outcome)).toContain("already matches the last sentinly map");
    expect((await runCheck(opts(dir))).exit).toBe(0);
  });

  it("--all leaves a risky one that wasn't tested as it was, and its id still approves it", async () => {
    const dir = await mapped();
    const proposed = join(dir, "sentinly", "runs", "proposed.lock");
    const path = join(dir, "sentinly", "sentinly.lock");
    const [red, green] = ["red", "green"].map((c) => lockOf(dir).entries.find((e) => e.colour === c)!);
    await runCheck(opts(dir));
    const untested = (e: LockEntry): LockEntry => ({ ...e, result: "skipped", colour: "grey", why: "not tried" });
    writeFileSync(proposed, readFileSync(path, "utf8").split("\n").map((l) => {
      const e = [red, green].find((x) => l.includes(`"id":"${x!.id}"`));
      return e ? JSON.stringify(untested(e)) + (l.endsWith(",") ? "," : "") : l;
    }).join("\n"));
    const all = runApprove({ all: true, ...opts(dir) });
    expect([all.approved.map((a) => a.id), all.left.map((e) => e.id)]).toEqual([[green!.id], [red!.id]]);
    expect(formatApprove(all)).toMatch(new RegExp(`Left 1 as it was\\. It was risky before, and the last run got no answer about it or didn't try it:\\n  ${red!.id}  red`));
    expect(formatApprove(all)).not.toContain("not approved yet");
    expect(lockOf(dir).entries.find((e) => e.id === red!.id)!.colour).toBe("red");
    expect(formatApprove(runApprove({ all: true, ...opts(dir) }))).toMatch(/^Left 1 as it was/);
    expect(runApprove({ ids: [red!.id], ...opts(dir) }).approved).toHaveLength(1);
    expect(lockOf(dir).entries.find((e) => e.id === red!.id)!.colour).toBe("grey");
  });

  it("only approves ids it knows, and says what to do with none", async () => {
    const dir = await mapped();
    await runCheck(opts(dir));
    expect(() => runApprove({ ids: ["enope0000"], ...opts(dir) })).toThrow(/No entry with id enope0000/);
    expect(() => runApprove({ ...opts(dir) })).toThrow(ApproveError);
  });

  it("finds no changes on the same code whichever role a check is scoped to", async () => {
    const dir = await mapped();
    // File links here come only from other accounts' bookings: a scoped run can't make them all again.
    expect(lockOf(dir).entries.some((e) => e.pass === "file_link")).toBe(true);
    for (const role of ["anonymous", "customer", "staff"]) {
      const outcome = await runCheck({ ...opts(dir), scope: { roles: [role] } });
      expect({ role, exit: outcome.exit, changes: outcome.changes.map((c) => `${c.kind} ${c.entry.action} ${c.entry.role} ${c.entry.pass}`) }).toEqual({ role, exit: 0, changes: [] });
    }
  });

  it("stops on a role or action that doesn't exist, instead of passing with nothing tried", async () => {
    const dir = await mapped();
    const sent = app.requests.length;
    await expect(runCheck({ ...opts(dir), scope: { roles: ["custmer"] } })).rejects.toThrow('No role called "custmer"');
    await expect(runMap({ ...opts(dir), force: true, scope: { roles: ["custmer"] } })).rejects.toThrow(ScopeError);
    expect(app.requests.length).toBe(sent);
    await expect(runCheck({ ...opts(dir), scope: { actions: ["GET /api/nope"] } })).rejects.toThrow('No action found matching "GET /api/nope"');
  });

  it("runs part of the app with --role and --action, keeping the rest of the lock", async () => {
    const dir = await mapped();
    const before = lockOf(dir);
    writeFileSync(join(dir, "sentinly.yml"), config(app.url, "[]"));
    const outcome = await runCheck({ ...opts(dir), scope: { roles: ["customer"], actions: ["GET /api/bookings/{x}"] } });
    // Customers weren't affected by the change, and nothing outside the scope is compared.
    expect(outcome).toMatchObject({ exit: 0, changes: [] });
    expect(outcome.result.tries.every((t) => t.action === "GET /api/bookings/{id}" && t.role === "customer")).toBe(true);
    await runMap({ ...opts(dir), force: true, scope: { roles: ["staff"] } });
    const after = lockOf(dir);
    expect(after.entries.length).toBe(before.entries.length);
    expect(after.entries.filter((e) => e.role === "customer")).toEqual(before.entries.filter((e) => e.role === "customer"));
  });
});

describe("sentinly review", () => {
  it("serves the page only with its token, and saves each mark into the lock", async () => {
    const dir = await mapped();
    const server = await startReview(opts(dir));
    try {
      const url = new URL(server.url);
      expect(url.hostname).toBe("127.0.0.1");
      expect((await fetch(`${url.origin}/`)).status).toBe(403);
      const page = await fetch(server.url);
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain("Review mode");
      expect(html).toContain('id="review"');

      const entry = lockOf(dir).entries.find((e) => e.colour === "red")!;
      const post = (headers: Record<string, string>, body: unknown) =>
        fetch(`${url.origin}/api/verdict`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
      expect((await post({}, { id: entry.id, verdict: "expected" })).status).toBe(403);
      const token = url.searchParams.get("token")!;
      expect((await post({ "X-Sentinly-Token": token }, { id: entry.id, verdict: "maybe" })).status).toBe(400);
      const ok = await post({ "X-Sentinly-Token": token }, { id: entry.id, verdict: "wrong" });
      expect(await ok.json()).toEqual({ ok: true, id: entry.id, verdict: "wrong", approved: false });
      expect(lockOf(dir).entries.find((e) => e.id === entry.id)).toMatchObject({ verdict: "wrong", approved: false });
      await post({ "X-Sentinly-Token": token }, { id: entry.id, verdict: "expected" });
      expect(lockOf(dir).entries.find((e) => e.id === entry.id)).toMatchObject({ verdict: "expected", approved: true });
    } finally {
      await server.close();
    }
  });
});

describe("sentinly replay", () => {
  it("sends the request behind a finding again and reproduces it", async () => {
    const dir = await mapped();
    const red = lockOf(dir).entries.find((e) => e.colour === "red" && e.action === "GET /api/bookings/{id}" && e.role === "customer" && e.target === "other")!;
    const outcome = await runReplay(red.id, opts(dir));
    expect(outcome).toMatchObject({ reproduced: true, status: 200, request: { method: "GET" } });
    expect(outcome.answer).toContain("sn-mark-");
    expect(outcome.curl).toMatch(/^curl -i -X GET 'http:\/\/127\.0\.0\.1:\d+\/api\/bookings\/\d+' -H "\$SENTINLY_AUTH"$/);
    const text = formatReplay(outcome);
    expect(text).toContain("Reproduced: allowed, red, as in the lock.");
    expect(text).not.toMatch(/Bearer [0-9a-f]{6,}/);
  });

  it("puts what got a variant through into the curl line", async () => {
    const dir = await mapped();
    const variant = lockOf(dir).entries.find((e) => e.pass === "variant:method_override" && e.action === "DELETE /api/bookings/{id}" && e.role === "customer")!;
    expect(variant).toBeTruthy();
    const outcome = await runReplay(variant.id, opts(dir));
    expect(outcome.request?.headers).toEqual({ "X-HTTP-Method-Override": "DELETE" });
    expect(outcome.curl).toMatch(/^curl -i -X POST '.+\/api\/bookings\/\d+' -H "\$SENTINLY_AUTH" -H 'X-HTTP-Method-Override: DELETE'$/);
    expect(formatReplay(outcome)).toContain("  X-HTTP-Method-Override: DELETE");
  });

  it("names an id it doesn't know", async () => {
    const dir = await mapped();
    await expect(runReplay("enope0000", opts(dir))).rejects.toThrow(/No entry with id enope0000/);
  });
});
