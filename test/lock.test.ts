import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config/load.js";
import type { Config } from "../src/config/schema.js";
import { buildEntries, entryId, type LockEntry } from "../src/lock/entries.js";
import { carryVerdicts, diffLocks, formatLock, makeLock, readLock, writeMapLock } from "../src/lock/file.js";
import { madeUpAddress } from "../src/run/answers.js";
import type { Try } from "../src/run/results.js";
import { minimalConfig, tempDir } from "./helpers.js";

function config(extra: Partial<Config> = {}): Config {
  const base = parseConfig(minimalConfig("http://localhost:1"));
  return { ...base, roles: ["customer", "staff"], can_access_others: ["staff"], ...extra };
}

const t = (over: Partial<Try>): Try => ({
  action: "GET /api/bookings/{id}",
  pass: "main",
  role: "customer",
  caller: "customer 1",
  target: "other",
  request: { method: "GET", path: "/api/bookings/2" },
  result: "denied",
  status: 404,
  fields: [],
  leaks: [],
  ...over,
});

const colour = (tries: Try[], cfg = config()) => buildEntries(tries, cfg).map((e) => [e.role, e.target, e.pass, e.colour]);
const one = (over: Partial<Try>, cfg = config()) => buildEntries([t(over)], cfg)[0]!;

describe("colours", () => {
  it("reds a customer on another's record, and shows staff doing it as expected by config", () => {
    expect(one({ result: "allowed", status: 200 }).colour).toBe("red");
    expect(one({ result: "allowed", status: 200, role: "staff" })).toMatchObject({ colour: "expected", why: "allowed by can_access_others" });
    expect(one({}).colour).toBe("green");
  });

  it("asks for review instead of red when can_access_others isn't set", () => {
    const e = one({ result: "allowed", status: 200 }, config({ can_access_others: undefined }));
    expect(e).toMatchObject({ colour: "yellow", why: "needs review: can_access_others isn't set" });
  });

  it("reds a signed-out write, another organisation, and a leak", () => {
    expect(one({ role: "anonymous", target: "other:customer", action: "POST /api/x/{id}/cancel", result: "allowed", status: 200 }).why).toContain("signed out can write");
    expect(one({ role: "staff", target: "other_tenant", result: "allowed", status: 200 }).why).toBe("reaches another organisation");
    expect(one({ target: "none", action: "GET /api/bookings", result: "allowed", status: 200, leaks: ["customer 2"] }).why).toBe("gets another account's data back");
    expect(one({ role: "staff", target: "none", action: "GET /api/bookings", result: "allowed", status: 200, leaks: ["staff 3 (org 2)"] }).why).toBe(
      "gets another organisation's data back",
    );
  });

  it("reds the extra passes' findings", () => {
    expect(one({ pass: "variant:letter_case", target: "none", action: "GET /api/admin/stats", result: "allowed", status: 200 }).why).toContain("letter case variant");
    expect(one({ pass: "extra_fields", target: "none", action: "PATCH /api/me", result: "allowed", status: 200, stuck: ["role"] }).why).toBe("extra field stuck: role");
    expect(one({ action: "PUT /api/x/{id}/note", result: "allowed", status: 403, readBack: "changed" }).why).toContain("answered 403 but changed the record");
    expect(one({ target: "none", action: "GET /api/me", result: "allowed", status: 200, notes: ["cors_any_origin"] }).colour).toBe("red");
  });

  it("reds a broken token only where signed out doesn't get through anyway", () => {
    const broken = t({ pass: "broken_token", role: "broken_token", caller: "broken token (alg_none)", target: "none", action: "GET /api/admin/stats", result: "allowed", status: 200 });
    expect(buildEntries([broken], config())[0]).toMatchObject({ pass: "broken_token:alg_none", colour: "red" });
    const openToAll = t({ role: "anonymous", caller: "signed out", target: "none", action: "GET /api/admin/stats", result: "allowed", status: 200 });
    expect(buildEntries([broken, openToAll], config()).find((e) => e.role === "broken_token")?.colour).toBe("green");
  });

  it("reds a role outside an action's only list, and never flags a public action", () => {
    const cfg = config({ only: { "GET /api/reports": ["staff"] }, public: ["GET /api/bookings/{id}/public"] });
    expect(one({ target: "none", action: "GET /api/reports", result: "allowed", status: 200 }, cfg).why).toBe("only staff may use it");
    expect(one({ action: "GET /api/bookings/{id}/public", result: "allowed", status: 200 }, cfg)).toMatchObject({ colour: "expected", why: "public on purpose" });
  });

  it("turns a red that didn't repeat into a yellow flaky", () => {
    expect(one({ result: "allowed", status: 200, flaky: true })).toMatchObject({ colour: "yellow", why: "flaky: allowed on another account's record, but not on the second try" });
  });

  it("yellows unclear results, server errors and notes; greys what wasn't tried", () => {
    expect(one({ target: "own", result: "unclear", status: 200 }).colour).toBe("yellow");
    expect(one({ result: "rejected", status: 422, ownerStatus: 200 }).why).toBe("unclear: rejected the owner's own valid body");
    expect(one({ target: "own", result: "error", status: 500 }).why).toBe("server error");
    expect(one({ target: "own", result: "error", status: undefined })).toMatchObject({ colour: "yellow", why: "no answer" });
    expect(one({ target: "none", action: "GET /api/me", result: "allowed", status: 200, notes: ["private_field"] }).why).toBe("private field");
    expect(one({ result: "skipped", status: undefined }).colour).toBe("grey");
  });

  it("makes one entry per action, role, target and pass, taking the worst result", () => {
    const entries = buildEntries(
      [t({ target: "seen", request: { method: "GET", path: "/a/1" } }), t({ target: "seen", result: "allowed", status: 200, request: { method: "GET", path: "/a/2" } })],
      config(),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ result: "allowed", status: 200, colour: "red" });
  });
});

describe("a page the app may send for any address", () => {
  const page = { result: "unclear" as const, status: 200, notes: ["any_page"] };

  it("is never green or grey where getting through would be a hole", () => {
    expect(one(page)).toMatchObject({ colour: "yellow", why: "unclear: answered with a page that any address may get" });
    expect(one({ ...page, action: "DELETE /api/bookings/{id}", role: "anonymous", caller: "signed out" }).colour).toBe("yellow");
    // Read back, it says what happened.
    expect(one({ ...page, action: "DELETE /api/bookings/{id}", readBack: "unchanged" }).why).toBe("unclear: answered 2xx but nothing changed");
    expect(one({ ...page, target: "own" })).toMatchObject({ colour: "grey", why: "not tried" });
  });

  it("is looked for at an address with a word of the route made up, and never the id", () => {
    expect(madeUpAddress("/api/alerts/{id}", "/api/alerts/7")).toBe("/api/sentinly-no-such-page/7");
    expect(madeUpAddress("/api/alerts/{id}/pin", "/api/alerts/7/pin?x=1")).toBe("/api/alerts/7/sentinly-no-such-page?x=1");
    // The other spellings of an address.
    expect(madeUpAddress("/api/alerts/{id}", "/api//alerts/7/")).toBe("/api//sentinly-no-such-page/7/");
    expect(madeUpAddress("/api/alerts/{id}.json", "/API/ALERTS/7.json")).toBe("/API/sentinly-no-such-page/7.json");
    // Nothing to make up.
    expect(madeUpAddress("/{kind}/{id}", "/alerts/7")).toBeUndefined();
    expect(madeUpAddress("/", "/")).toBeUndefined();
    expect(madeUpAddress("/files/{name}", "/files/a/b.txt")).toBeUndefined();
  });
});

describe("the lock file", () => {
  const tries = [
    t({ role: "staff", result: "allowed", status: 200 }),
    t({}),
    t({ role: "anonymous", caller: "signed out", target: "other:customer", status: 401 }),
    t({ action: "DELETE /api/bookings/{id}", request: { method: "DELETE", path: "/x" } }),
  ];

  it("never gives two entries the same id", () => {
    // About 2,000 entries made 6-character ids collide on the Express demo.
    const many = Array.from({ length: 5000 }, (_, i) => t({ action: `GET /api/thing${i}/{id}` }));
    const entries = buildEntries(many, config());
    expect(new Set(entries.map((e) => e.id)).size).toBe(entries.length);
    expect(entries[0]!.id).toMatch(/^e[0-9a-f]{8}$/);
  });

  it("keeps the most that any of several tries had in it", () => {
    const tried = (...holds: Array<Try["holds"]>) => buildEntries(holds.map((h) => t({ result: "allowed", status: 200, target: "own", ...(h ? { holds: h } : {}) })), config())[0]!.holds;
    expect([tried("nothing", "own", "other"), tried("nothing", "other"), tried("nothing", undefined), tried(undefined)]).toEqual(["own", "other", "nothing", undefined]);
  });

  it("has stable ids, a fixed order and one entry per line", () => {
    const lock = makeLock(config(), buildEntries(tries, config()));
    const text = formatLock(lock);
    const lines = text.trimEnd().split("\n");
    expect(lines[0]).toBe('{"version":1,"app":"http://localhost:1","roles":["anonymous","customer","staff"],"can_access_others":["staff"],"entries":[');
    expect(lines.at(-1)).toBe("]}");
    expect(lines).toHaveLength(2 + tries.length);
    expect(lock.entries.map((e) => `${e.action} ${e.role}`)).toEqual([
      "GET /api/bookings/{id} anonymous",
      "GET /api/bookings/{id} customer",
      "GET /api/bookings/{id} staff",
      "DELETE /api/bookings/{id} customer",
    ]);
    expect(lock.entries[1]!.id).toBe(entryId("GET /api/bookings/{id}", "customer", "other", "main"));
    expect(formatLock(makeLock(config(), buildEntries([...tries].reverse(), config())))).toBe(text);
  });

  it("writes sentinly.lock first, then sentinly.lock.new, and overwrites only with force", () => {
    const dir = tempDir();
    const first = writeMapLock(dir, config(), buildEntries(tries, config()));
    expect(first).toMatchObject({ path: "sentinly/sentinly.lock", asNew: false });
    const before = readFileSync(join(dir, "sentinly", "sentinly.lock"), "utf8");
    const second = writeMapLock(dir, config(), buildEntries(tries, config()));
    expect(second).toMatchObject({ path: "sentinly/sentinly.lock.new", asNew: true });
    expect(readFileSync(join(dir, "sentinly", "sentinly.lock"), "utf8")).toBe(before);
    expect(readFileSync(join(dir, "sentinly", "sentinly.lock.new"), "utf8")).toBe(before);
    expect(second.diff).toEqual({ added: [], removed: [], changed: [] });
    expect(writeMapLock(dir, config(), buildEntries(tries, config()), true)).toMatchObject({ asNew: false });
    expect(readFileSync(join(dir, "sentinly", ".gitignore"), "utf8")).toContain("sentinly.lock.new");
    expect(existsSync(join(dir, "sentinly", "sentinly.lock"))).toBe(true);
  });

  it("keeps a verdict while the entry stays the same, and drops it when it changes", () => {
    const dir = tempDir();
    writeMapLock(dir, config(), buildEntries(tries, config()));
    const lock = readLock(join(dir, "sentinly", "sentinly.lock"))!;
    const marked: LockEntry[] = lock.entries.map((e) => ({ ...e, verdict: "expected", approved: true }));
    const old = { ...lock, entries: marked };
    const now = buildEntries([...tries.slice(0, 3), t({ action: "DELETE /api/bookings/{id}", result: "allowed", status: 204, request: { method: "DELETE", path: "/x" } })], config());
    const carried = carryVerdicts(now, old);
    expect(carried.filter((e) => e.verdict === "expected")).toHaveLength(3);
    expect(carried.find((e) => e.action.startsWith("DELETE"))).toMatchObject({ verdict: "unreviewed", approved: false, colour: "red" });
    const diff = diffLocks(old, makeLock(config(), carried));
    expect(diff.changed.map((c) => [c.before.colour, c.after.colour])).toEqual([["green", "red"]]);
  });
});
