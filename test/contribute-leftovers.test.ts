// A run of `sentinly contribute` that's stopped or killed. With a stand-in for the docker command that takes
// its time to make a container, like a busy computer. e2e/contribute-checks.mjs does it with real Docker.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "esbuild";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { isLeft, markOf, removeOldFolders } from "../src/contribute/leftovers.js";
import { tempDir } from "./helpers.js";

describe("what a run that's gone left behind", () => {
  it("is told apart from what a run is still using, here or on another computer", () => {
    const running = (pid: number) => pid === 11;
    expect(isLeft(markOf("0a1b", 22), running)).toBe(true);
    expect(isLeft(markOf("0a1b", 11), running)).toBe(false);
    expect(isLeft(markOf("0a1b"))).toBe(false);
    expect(isLeft(markOf("0a1b", 22).replace(/^./, (c) => (c === "0" ? "1" : "0")), running)).toBe(false);
    for (const mark of ["", "22", "true", markOf("0a1b", 0)]) expect(isLeft(mark, running), mark).toBe(false);
  });

  it("goes from the temp folder, and nothing else does", () => {
    const base = tempDir({ "sentinly-repo-22-aaaaaa/repo/a.js": "x", "sentinly-docker-22-bbbbbb/b": "x", "sentinly-contribute-22-cccccc/c": "x", "sentinly-repo-11-dddddd/d": "x", "sentinly-repo-eeeeee/e": "x", "sentinly-contribute-checks-ffffff/f": "x", "sentinly-docker-22-gggggg": "a file", "mine/keep.txt": "x" });
    if (process.platform !== "win32") {
      symlinkSync(join(base, "mine"), join(base, "sentinly-repo-22-aaaaaa", "link"));
      symlinkSync(join(base, "mine"), join(base, "sentinly-repo-22-hhhhhh"));
    }
    removeOldFolders(base, (pid) => pid === 11);
    expect(readdirSync(base).filter((n) => n !== "sentinly-repo-22-hhhhhh").sort()).toEqual(["mine", "sentinly-contribute-checks-ffffff", "sentinly-docker-22-gggggg", "sentinly-repo-11-dddddd", "sentinly-repo-eeeeee"]);
    expect(existsSync(join(base, "mine", "keep.txt"))).toBe(true);
  });
});

// It's a shell script, and Windows ends a process without asking it anything.
describe.skipIf(process.platform === "win32")("a run in Docker", () => {
  let script = "";
  beforeAll(async () => {
    const dir = tempDir({ "inside.cjs": "" });
    const run = `import { inDocker } from ${JSON.stringify(join(process.cwd(), "src/contribute/docker.ts"))};
await inDocker({ files: process.cwd(), node: 24, firebase: false, steps: [{ what: "packages", folder: ".", tries: ["npm ci"] }] }, () => {}, () => {}, async () => {});`;
    script = join(dir, "run.mjs");
    await build({ stdin: { contents: run, resolveDir: process.cwd(), loader: "ts" }, outfile: script, bundle: true, platform: "node", format: "esm", banner: { js: 'import { createRequire as forPackages } from "node:module"; const require = forPackages(import.meta.url);' }, logLevel: "error" });
  });
  const setUp = () => {
    const dir = tempDir({
      "bin/docker": `#!/bin/sh
cd "$STATE"
case "$1" in
  # Docker goes on making it when the command that asked for it is gone.
  create) echo "$3" >> making; (trap '' INT TERM HUP; sleep 1.5; echo "$3 \${5#*=}" > "there/$3") >/dev/null 2>&1 & wait ;;
  ps) cat there/* 2>/dev/null ;;
  # It answers before they're gone, like a busy one.
  rm) shift 3; (trap '' INT TERM HUP; sleep 0.7; for n in "$@"; do rm -f "there/$n"; done) >/dev/null 2>&1 & ;;
  exec) case "$*" in *npm*) echo installing > installing; [ -n "$SLOW" ] && exec sleep 30 ;; esac ;;
esac
exit 0
`,
    });
    chmodSync(join(dir, "bin/docker"), 0o755);
    for (const d of ["there", "temp"]) mkdirSync(join(dir, d));
    // In a group of its own, the way a terminal starts it: Ctrl+C goes to all of the group.
    const go = (slow = "") => {
      const child = spawn(process.execPath, [script], { cwd: dir, detached: true, env: { ...process.env, PATH: `${join(dir, "bin")}:/usr/bin:/bin`, STATE: dir, TMPDIR: join(dir, "temp"), SLOW: slow }, stdio: "ignore" });
      return { pid: child.pid!, over: new Promise<number | null>((ok) => child.on("close", ok)) };
    };
    const until = (file: string, times = 1) => vi.waitFor(() => expect(readFileSync(join(dir, file), "utf8").trim().split("\n")).toHaveLength(times), { timeout: 15_000, interval: 25 });
    return { go, until, containers: () => readdirSync(join(dir, "there")), folders: () => readdirSync(join(dir, "temp")), dir };
  };

  it.each([["SIGINT", "making", 1], ["SIGINT", "making", 2], ["SIGTERM", "making", 2], ["SIGINT", "installing", 1]] as const)("%s leaves nothing (%s, %i)", async (signal, file, times) => {
    const t = setUp();
    const run = t.go("yes");
    await t.until(file, times);
    process.kill(-run.pid, signal);
    // npx passes it on as well.
    process.kill(run.pid, signal);
    expect(await run.over).toBe(signal === "SIGINT" ? 130 : 143);
    expect(t.containers()).toEqual([]);
    // One that was still being made would only be there by now.
    await new Promise((ok) => setTimeout(ok, 2000));
    expect([t.containers(), t.folders()]).toEqual([[], []]);
  }, 40_000);

  it("removes what a killed one left, and nothing of a run that's still going", async () => {
    const t = setUp();
    const run = t.go("yes");
    await t.until("installing");
    process.kill(run.pid, "SIGKILL");
    await run.over;
    expect(t.containers()).toHaveLength(2);
    expect(t.folders()).toEqual([expect.stringMatching(/^sentinly-docker-/)]);
    const others = { "sentinly-a-work": markOf("0a"), "sentinly-b-work": `00000000-${run.pid}-0b`, "somebody-elses": "" };
    for (const [name, mark] of Object.entries(others)) writeFileSync(join(t.dir, "there", name), `${name} ${mark}\n`);
    expect(await t.go().over).toBe(0);
    expect(t.containers().sort()).toEqual(Object.keys(others).sort());
    // The folders are for the command itself, which starts by looking for old ones.
    removeOldFolders(join(t.dir, "temp"));
    expect(t.folders()).toEqual([]);
  }, 40_000);
});
