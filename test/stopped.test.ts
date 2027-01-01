// An app that stops in the middle of a run with a lock file. What wasn't tried says nothing about it, so
// approving everything can't take a hole out of the lock.
import { spawnSync } from "node:child_process";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { beforeAll, describe, expect, it } from "vitest";
import { formatApprove, runApprove } from "../src/commands/approve.js";
import { runAuto } from "../src/commands/auto.js";
import { formatCheck, runCheck } from "../src/commands/check.js";
import { formatMap, runMap } from "../src/commands/map.js";
import type { LockEntry } from "../src/lock/entries.js";
import { readLock, type Lock } from "../src/lock/file.js";
import { keepUntried } from "../src/lock/scope.js";
import { entry } from "./clone.js";
import { tempDir } from "./helpers.js";
import { smallApp, TASKS } from "./small-app.js";

const lockIn = (dir: string, file = "sentinly.lock"): Lock => readLock(join(dir, "sentinly", file))!;
const looks = (l: Lock) => l.entries.map((e) => `${e.id} ${e.colour} ${e.result}`);
const EMPTY = `app.get("/tasks/:id/notes", (req, res) => (req.user ? res.json(200, tasks.some((t) => t && t.id === Number(req.params.id) && t.owner === req.user.id) ? { text: "mine" } : { text: null }) : res.json(401, {})));\nserver.listen`;

describe("an app that stops with a lock file there", () => {
  let dir: string;
  let cli: string;
  const copy = (): string => {
    const at = tempDir({});
    cpSync(dir, at, { recursive: true });
    return at;
  };
  /** The same app, gone at this request of the run. */
  const stopping = (after: number, more = (main: string) => main): string => {
    const at = copy();
    const main = join(at, "src/router.js");
    writeFileSync(main, readFileSync(main, "utf8").replace("createServer((req, res) => {", `createServer((req, res) => {\n  globalThis.seen = (globalThis.seen ?? 0) + 1; if (globalThis.seen === ${after}) process.exit(1);`));
    writeFileSync(join(at, "src/main.js"), more(readFileSync(join(at, "src/main.js"), "utf8")));
    return at;
  };
  const cliIn = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: "utf8" });

  beforeAll(async () => {
    dir = smallApp(TASKS().replace("server.listen", EMPTY));
    const first = await runAuto({ cwd: dir, env: {}, yes: true });
    expect(first.exit).toBe(0);
    cli = join(tempDir({}), "cli.cjs");
    await build({ entryPoints: ["src/cli.ts"], outfile: cli, bundle: true, platform: "node", format: "cjs", define: { __SENTINLY_VERSION__: '"0"' }, logLevel: "error" });
  }, 60_000);

  it.each([25, 45, 70, 100])("at request %i has no changes, and approve --all leaves the lock as it was", async (after) => {
    const at = stopping(after);
    const o = await runCheck({ cwd: at, env: {}, confirm: { yes: true } });
    expect(o.result.gone).toBeDefined();
    expect(o.changes).toEqual([]);
    expect(o.exit).toBe(2);
    expect(o.result.kept).toBeGreaterThan(0);
    const said = formatCheck(o);
    expect(said).toMatch(/^No changes in what Sentinly got to\./);
    expect(said).toMatch(/entries in sentinly\.lock weren't tried again\. They stay as they were/);
    expect(said).not.toContain("--all");
    expect(formatApprove(runApprove({ cwd: at, env: {}, all: true }))).toMatch(/^Nothing to approve/);
    expect(looks(lockIn(at))).toEqual(looks(lockIn(dir)));
    expect(lockIn(at).entries.filter((e) => e.colour === "red").map((e) => e.action)).toContain("DELETE /tasks/{id}");
  }, 60_000);

  it("still says what it did see change", async () => {
    // Everybody's list is open to all now, which comes before the stop.
    const at = stopping(45, (m) => m.replace("tasks.filter((t) => t.owner === req.user.id)", "tasks.filter(Boolean)").replace('app.get("/tasks", (req, res) => (req.user ?', 'app.get("/tasks", (req, res) => (true ?'));
    const o = await runCheck({ cwd: at, env: {}, confirm: { yes: true } });
    expect(o.exit).toBe(1);
    expect([...new Set(o.changes.map((c) => c.entry.action))]).toEqual(["GET /tasks"]);
  }, 60_000);

  it("keeps them in a new map as well, and in one that's forced", async () => {
    const at = stopping(45);
    const o = await runMap({ cwd: at, env: {}, confirm: { yes: true } });
    expect(looks(lockIn(at, "sentinly.lock.new"))).toEqual(looks(lockIn(dir)));
    expect(formatMap(o)).toMatch(/0 new, 0 changed, 0 gone[\s\S]*weren't tried again/);
    await runMap({ cwd: at, env: {}, confirm: { yes: true }, force: true });
    expect(looks(lockIn(at))).toEqual(looks(lockIn(dir)));
  }, 60_000);

  it("ends map, check and the one command with 2", () => {
    const at = stopping(45);
    const map = cliIn(at, "map", "--yes", "--no-open");
    expect([map.status, map.stdout]).toEqual([2, expect.stringContaining("The app stopped answering")]);
    const check = cliIn(at, "check", "--yes", "--json");
    expect(check.status).toBe(2);
    expect(JSON.parse(check.stdout)).toMatchObject({ exit: 2, changes: [], kept: expect.any(Number), gone: expect.any(String) });
    const one = cliIn(at, "--yes", "--json");
    expect(one.status).toBe(2);
    // How many entries stay as they were: the same as check says.
    expect(JSON.parse(one.stdout)).toMatchObject({ exit: 2, changes: [], kept: (JSON.parse(check.stdout) as { kept: number }).kept, gone: expect.any(String) });
    expect(cliIn(copy(), "check", "--yes").status).toBe(0);
  }, 90_000);
});

describe("what a stopped run leaves as it was", () => {
  const config = { roles: ["user"] } as Parameters<typeof keepUntried>[3];
  const read = (over: Partial<LockEntry> = {}) => entry({ action: "GET /notes/{id}", ...over });
  const skipped = { result: "skipped", status: undefined, colour: "grey", why: "not tried", leaks: [] } as unknown as Partial<LockEntry>;
  const keep = (old: LockEntry[], now: LockEntry[], over: { gone?: string; actions?: string[] } = {}) => keepUntried(old, now, { gone: "it stopped", actions: ["GET /notes/{id}"], skipped: [], ...over }, config);

  it("is what it didn't try, or got no answer about", () => {
    const was = read();
    for (const now of [skipped, { result: "error", status: undefined, colour: "yellow", why: "no answer", leaks: [] } as unknown as Partial<LockEntry>]) expect(keep([was], [read(now)])).toEqual({ entries: [was], kept: 1 });
    expect(keep([was], [])).toEqual({ entries: [was], kept: 1 });
    // One that it never had isn't news, and one that was seen is.
    expect(keep([], [read(skipped)])).toEqual({ entries: [], kept: 0 });
    expect(keep([], [was])).toEqual({ entries: [was], kept: 0 });
    const closed = read({ result: "denied", status: 404, colour: "green", why: "refused", leaks: [] });
    expect(keep([was], [closed])).toEqual({ entries: [closed], kept: 0 });
  });

  it("isn't an action that's out of the code, or anything in a run that got to the end", () => {
    expect(keep([read()], [], { actions: ["GET /tasks"] })).toEqual({ entries: [], kept: 0 });
    const now = [read(skipped)];
    expect(keepUntried([read()], now, { actions: [], skipped: [] }, config)).toEqual({ entries: now, kept: 0 });
  });

  it("is also the same answer, where only a check at the end says more", () => {
    const nothing = read({ result: "denied", status: 200, colour: "green", why: "refused", leaks: [] });
    const seen = read({ result: "allowed", status: 200, colour: "red", leaks: [] });
    expect(keep([nothing], [seen])).toEqual({ entries: [nothing], kept: 0 });
    // Not with somebody's data in it, with something new noticed, or for a write that does something now.
    for (const more of [{ leaks: ["user 2"] }, { notes: ["cors_any_origin"] }]) expect(keep([nothing], [{ ...seen, ...more }]).entries[0]!.colour).toBe("red");
    const [idle, does] = [{ result: "unclear", colour: "grey" } as const, { result: "allowed", colour: "red" } as const].map((x) => entry({ ...x, action: "DELETE /notes/{id}", status: 200, leaks: [] }));
    expect(keep([idle!], [does!], { actions: ["DELETE /notes/{id}"] }).entries).toEqual([does]);
  });
});
