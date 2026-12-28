// What `sentinly contribute` puts into a container, and what may get out of it. Without Docker itself:
// e2e/contribute-checks.mjs runs the real thing.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isPublic, publicAddress, startGateway } from "../src/contribute/gateway.js";
import { copyTracked, githubOf, nodeFor, repoAt, stepsFor, takesNode } from "../src/contribute/source.js";
import { clean, plain, tail, whatFailed } from "../src/contribute/text.js";
import { clone, git } from "./clone.js";
import { tempDir } from "./helpers.js";

describe("which repo it is", () => {
  it("reads the owner and name from every way GitHub writes an address, and leaves a password behind", () => {
    for (const url of ["https://github.com/some-one/a.repo.git", "git@github.com:some-one/a.repo.git", "ssh://git@github.com/some-one/a.repo", "https://me:not-a-secret@github.com/some-one/a.repo/", "github.com/some-one/a.repo"]) {
      expect(githubOf(url), url).toEqual({ owner: "some-one", repo: "a.repo" });
    }
    for (const url of ["https://gitlab.com/a/b.git", "https://github.com.example.org/a/b", "../here", "https://github.com/only-one"]) expect(githubOf(url), url).toBeUndefined();
  });

  it("knows a clone from any folder in it, and takes the original over a fork", () => {
    const dir = clone(tempDir({ "a/b/c.txt": "x" }), "git@github.com:me/thing.git");
    expect(repoAt(join(dir, "a", "b"))).toMatchObject({ name: "me/thing", changed: false });
    git(dir, "remote", "add", "upstream", "https://github.com/them/thing");
    const repo = repoAt(dir);
    expect(repo.name).toBe("them/thing");
    expect(repo.key).toMatch(/^them-thing-[0-9a-f]{8}$/);
    writeFileSync(join(dir, "a/b/c.txt"), "y");
    expect(repoAt(dir).changed).toBe(true);
  });

  it("says what's missing outside a clone, and in one with no commits", () => {
    const dir = tempDir();
    expect(() => repoAt(dir)).toThrow(/isn't a clone of a repo/);
    git(dir, "init", "-q", ".");
    expect(() => repoAt(dir)).toThrow(/no commits yet/);
  });

  it("doesn't run a program the repo's own settings name", () => {
    const dir = clone(tempDir({ "a.txt": "x" }));
    const mark = join(tempDir(), "ran");
    writeFileSync(join(dir, "monitor.sh"), `#!/bin/sh\ntouch "${mark}"\n`, { mode: 0o755 });
    git(dir, "config", "core.fsmonitor", join(dir, "monitor.sh"));
    repoAt(dir);
    copyTracked(dir, join(tempDir(), "out"));
    expect(existsSync(mark)).toBe(false);
  });
});

describe("what goes into the container", () => {
  it("is what Git tracks, as it is now, and nothing else", () => {
    const dir = clone(tempDir({ ".gitignore": "ignored.txt\nnode_modules\n", "a.js": "1", "deep/b.js": "2", ".env": "KEY=x", "api/.env.local": "KEY=x", ".env.example": "KEY=", "sentinly.yml": "x", "sentinly/sentinly.lock": "x" }));
    writeFileSync(join(dir, "ignored.txt"), "mine");
    writeFileSync(join(dir, "untracked.txt"), "mine");
    writeFileSync(join(dir, "a.js"), "changed");
    const out = join(tempDir(), "out");
    copyTracked(dir, out);
    const files = (readdirSync(out, { recursive: true }) as string[]).filter((f) => statSync(join(out, f)).isFile()).map((f) => f.replaceAll("\\", "/"));
    expect(files.sort()).toEqual([".env.example", ".gitignore", "a.js", "deep/b.js"]);
    expect(readFileSync(join(out, "a.js"), "utf8")).toBe("changed");
  });

  it.skipIf(process.platform === "win32")("has no way out through a link", () => {
    const outside = tempDir({ "key.txt": "private" });
    const dir = tempDir({ "real.txt": "mine", "folder/file.txt": "tracked" });
    symlinkSync(join(outside, "key.txt"), join(dir, "absolute"));
    symlinkSync("../../../../../../etc/hosts", join(dir, "climbs"));
    symlinkSync("real.txt", join(dir, "fine"));
    clone(dir);
    // Swapped after the commit: Git still lists folder/file.txt.
    execFileSync("rm", ["-r", join(dir, "folder")]);
    mkdirSync(join(outside, "folder"));
    writeFileSync(join(outside, "folder", "file.txt"), "private");
    symlinkSync(join(outside, "folder"), join(dir, "folder"));
    const out = join(tempDir(), "out");
    copyTracked(realpathSync(dir), out);
    expect(readdirSync(out).sort()).toEqual(["fine", "real.txt"]);
    expect(readFileSync(join(out, "fine"), "utf8")).toBe("mine");
  });
});

describe("how its packages install", () => {
  const steps = (files: Record<string, string>, folder = ".") => stepsFor(tempDir(files), folder).map((s) => `${s.folder}: ${s.tries[0]}`);
  it("follows the lock file, in the folder it's in", () => {
    expect(steps({ "package.json": "{}", "package-lock.json": "{}" })).toEqual([".: npm ci --no-audit --no-fund"]);
    expect(steps({ "package.json": "{}" })).toEqual([".: npm install --no-audit --no-fund"]);
    expect(steps({ "package.json": "{}", "pnpm-lock.yaml": "", "api/package.json": '{"scripts":{"build":"tsc"}}' }, "api")).toEqual([".: pnpm install --frozen-lockfile", "api: pnpm run build"]);
    expect(steps({ "package.json": '{"workspaces":["api"]}', "yarn.lock": "", "api/package.json": "{}" }, "api")).toEqual([".: yarn install"]);
    // The lock file at the top is only about the top.
    expect(steps({ "package.json": "{}", "package-lock.json": "{}", "api/package.json": "{}" }, "api")).toEqual([".: npm ci --no-audit --no-fund", "api: npm install --no-audit --no-fund"]);
  });

  it("uses a Node the project can run on", () => {
    for (const [range, on22, on24] of [[">=18", true, true], ["^20 || ^22", true, false], ["22.x", true, false], [">=18 <23", true, false], ["18 - 22", true, false], ["~24.1.0", false, true], ["*", true, true], [">22", false, true], ["lts/*", true, true]] as const) {
      expect([takesNode(range, 22), takesNode(range, 24)], range).toEqual([on22, on24]);
    }
    expect(nodeFor(tempDir({ ".nvmrc": "v20.11.0\n", "package.json": "{}" }), ".")).toBe(22);
    expect(nodeFor(tempDir({ "package.json": '{"engines":{"node":"^22"}}', "api/package.json": "{}" }), "api")).toBe(22);
    expect(nodeFor(tempDir({ "package.json": "{}" }), ".")).toBe(24);
  });
});

describe("the way out while packages install", () => {
  it("only leads to public addresses", async () => {
    for (const a of ["1.1.1.1", "140.82.112.3", "2606:4700::1111"]) expect(isPublic(a), a).toBe(true);
    for (const a of ["127.0.0.1", "10.1.2.3", "172.17.0.1", "192.168.65.254", "169.254.169.254", "100.100.100.200", "0.0.0.0", "224.0.0.1", "::1", "::", "fe80::1", "fd00::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::7f00:1", "2002:7f00:1::", "2001:0:1::", "localhost", ""]) expect(isPublic(a), a).toBe(false);
    const says = (...address: string[]) => async () => address.map((a) => ({ address: a }));
    expect(await publicAddress("registry.example", says("1.1.1.1"))).toBe("1.1.1.1");
    // One name with both kinds of address doesn't get to choose.
    expect(await publicAddress("tricky.example", says("1.1.1.1", "127.0.0.1"))).toBeUndefined();
    expect(await publicAddress("nowhere.example", async () => Promise.reject(new Error("no such name")))).toBeUndefined();
    expect(await publicAddress("[::1]")).toBeUndefined();
  });

  it.skipIf(process.platform === "win32")("refuses this computer, by either kind of request", async () => {
    let hits = 0;
    const here = createServer((_q, r) => (hits++, r.end("private")));
    await new Promise<void>((ok) => here.listen(0, "127.0.0.1", ok));
    const { port } = here.address() as { port: number };
    const socketPath = join(tempDir(), "s");
    const gateway = await startGateway(socketPath);
    try {
      const get = (path: string) => new Promise<number>((ok) => request({ socketPath, path }, (r) => (r.resume(), ok(r.statusCode!))).end());
      const tunnel = (path: string) =>
        new Promise<number>((ok) => {
          const r = request({ socketPath, method: "CONNECT", path });
          r.on("connect", (res, s) => (s.destroy(), ok(res.statusCode!))).end();
        });
      expect(await get(`http://127.0.0.1:${port}/`)).toBe(403);
      expect(await get("http://localhost/")).toBe(403);
      expect(await get("/not-a-proxy-request")).toBe(403);
      expect(await tunnel(`127.0.0.1:${port}`)).toBe(403);
      expect(await tunnel("localhost:443")).toBe(403);
      expect(await tunnel("169.254.169.254:80")).toBe(403);
      // A public address, but not one of the web's ports.
      expect(await tunnel("1.1.1.1:22")).toBe(403);
      expect(hits).toBe(0);
    } finally {
      gateway.close();
      here.close();
    }
  });
});

describe("text from somebody else's repo", () => {
  it("can't move the cursor, recolour the terminal or hide what it says", () => {
    expect(plain("a\u001b[31mred\u001b[0m\u001b]0;title\u0007b\u001b[2Jc\rd\u202ee\u0000")).toBe("aredbcde");
    expect(plain("two\nlines\tand a tab")).toBe("two\nlines\tand a tab");
    expect(clean({ "a\u001b[1m": ["b\u0007", { c: 1, d: null }] })).toEqual({ a: ["b", { c: 1, d: null }] });
    expect(tail(`first\n\n${"x".repeat(300)}\nlast`, 2)).toBe(`${"x".repeat(240)}…\nlast`);
    expect(whatFailed("npm warn old\nnpm error code E404\nnpm error 404 Not Found: thing\n    at Error (x.js:1)\nnpm error A complete log of this run is in: /x\nbye")).toBe("npm error code E404\nnpm error 404 Not Found: thing");
    expect(whatFailed("one\ntwo")).toBe("one\ntwo");
  });
});
