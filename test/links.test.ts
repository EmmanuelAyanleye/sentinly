// The copy's packages are links to the developer's own. Whatever goes through one of those links
// is on the real packages, so each way there is tried here, and the real ones compared after it.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { copyEnv, makeCopy } from "../src/copy/copy.js";
import { tempDir } from "./helpers.js";

const hasSqlite = (() => {
  try {
    return Boolean(createRequire(import.meta.url)("node:sqlite"));
  } catch {
    return false;
  }
})();

/** Everything in a folder: what's in each file, who may use it, when it was changed, and where each link leads. */
const everything = (dir: string, at = ""): string[] =>
  readdirSync(dir).sort().flatMap((name) => {
    const path = join(dir, name);
    const s = lstatSync(path);
    if (s.isSymbolicLink()) return [`${at}${name} -> ${readlinkSync(path)}`];
    if (s.isDirectory()) return [`${at}${name}/ ${s.mode}`, ...everything(path, `${at}${name}/`)];
    return [`${at}${name} ${s.mode} ${s.mtimeMs} ${readFileSync(path, "latin1")}`];
  });

function project(): string {
  const dir = realpathSync(
    tempDir({
      "package.json": '{"name":"linked"}',
      "server.js": "// mine",
      "node_modules/left/index.js": "left",
      "node_modules/left/sub/deep.js": "deep",
      "node_modules/right/index.js": "right",
      "node_modules/right/cli.js": "#!/usr/bin/env node\n",
      "node_modules/@scope/pack/index.js": "pack",
      "patches/right/index.js": "patched",
      "patches/fresh.js": "fresh",
      "extra/right/added.js": "added",
      "scoped/@scope/pack/index.js": "patched",
      "bins/tool": "patched",
      "packages/one/dist/a.js": "built",
      "out/old.js": "old",
    }),
  );
  mkdirSync(join(dir, "node_modules/.bin"));
  symlinkSync("../right/cli.js", join(dir, "node_modules/.bin/tool"));
  chmodSync(join(dir, "node_modules/right/cli.js"), 0o755);
  return dir;
}

interface Tried {
  said: string;
  blocked: string;
  unwatched: string;
  /** Whether each of these is in the copy afterwards. */
  has: (path: string) => boolean;
  read: (path: string) => string;
}

/** Run some code in a copy of the project. The project itself always has to come out as it was. */
function inCopy(code: string, look: (t: Tried) => void): void {
  const dir = project();
  const before = everything(dir);
  const files = makeCopy(dir);
  try {
    const main = `const fs = require("fs"), cp = require("child_process"), T = { recursive: true, force: true }; const sh = (line, o) => { try { cp.execSync(line, { stdio: "pipe", ...o }); } catch (e) { throw Object.assign(new Error(String(e.stderr)), { code: e.code === "EACCES" || /EACCES/.test(e.stderr) ? "EACCES" : "failed: " + e.stderr }); } }; (async () => { ${code} })().then(() => console.log("done"), (e) => console.log(e.code || e.message));`;
    const run = spawnSync(process.execPath, ["-e", main], { cwd: files.dir, env: copyEnv(files, 4999, {}), encoding: "utf8" });
    expect(everything(dir), run.stdout + run.stderr).toEqual(before);
    const noted = (kind: string) => (existsSync(join(files.temp, "control", kind)) ? readFileSync(join(files.temp, "control", kind), "utf8") : "");
    look({ said: run.stdout.trim(), blocked: noted("blocked"), unwatched: noted("unwatched"), has: (p) => existsSync(join(files.dir, p)), read: (p) => readFileSync(join(files.dir, p), "utf8") });
  } finally {
    files.remove();
    rmSync(dir, { recursive: true, force: true });
  }
}

const callback = (name: string, args: string) => `await new Promise((ok, no) => fs.${name}(${args}, (e) => (e ? no(e) : ok())));`;

/** A slash at the end, and "..", are read by the system after it went through the link. */
const PATHS: Record<string, string> = {
  "rmSync, with a slash at the end": `fs.rmSync("node_modules/left/", T);`,
  "rm, with a slash at the end": callback("rm", `"node_modules/left/", T`),
  "promises.rm, with a slash at the end": `await fs.promises.rm("node_modules/left/", T);`,
  "rmSync, with a dot at the end": `fs.rmSync("node_modules/left/.", T);`,
  "rmSync, as bytes": `fs.rmSync(Buffer.from("node_modules/left/"), T);`,
  "rmSync, a package with a scope": `fs.rmSync("node_modules/@scope/pack/", T);`,
  "rmdirSync": `fs.rmdirSync("node_modules/left/", { recursive: true });`,
  "mkdtempSync, inside a package": `fs.mkdtempSync("node_modules/left/");`,
  "renameSync, of what's behind it": `fs.renameSync("node_modules/left/", "mine");`,
  "rmSync, the folder above it": `fs.rmSync("node_modules/left/..", T);`,
  "rmSync, the one next to it": `fs.rmSync("node_modules/left/../right", T);`,
  "promises.rm, the one next to it": `await fs.promises.rm("node_modules/left/../right", T);`,
  "writeFileSync, back up to the project": `fs.writeFileSync("node_modules/left/../../server.js", "gone");`,
  "openSync, back up to the project": `fs.openSync("node_modules/left/../../server.js", "w");`,
  "unlinkSync, back up to the project": `fs.unlinkSync("node_modules/left/../../server.js");`,
  "renameSync, back up to the project": `fs.renameSync("node_modules/left/../../server.js", "mine.js");`,
  "mkdirSync, next to it": `fs.mkdirSync("node_modules/left/../new");`,
  "symlinkSync, next to it": `fs.symlinkSync("x", "node_modules/left/../new");`,
  "through a link that goes up by itself": `fs.symlinkSync("node_modules/left/../right/index.js", "own.js"); fs.writeFileSync("own.js", "gone");`,
  "through a link of the app's own": `fs.symlinkSync("node_modules/left/../right", "own"); fs.rmSync("own/", T);`,
};
/** Copying goes into the folders both sides have. */
const COPIES: Record<string, string> = {
  "cpSync, over a package's file": `fs.cpSync("patches", "node_modules", { recursive: true });`,
  "cp, over a package's file": callback("cp", `"patches", "node_modules", { recursive: true }`),
  "promises.cp, over a package's file": `await fs.promises.cp("patches", "node_modules", { recursive: true });`,
  "cpSync, a new file in a package": `fs.cpSync("extra", "node_modules", { recursive: true, force: false });`,
  "cpSync, one folder deeper": `fs.cpSync("scoped", "node_modules", { recursive: true });`,
  "cpSync, with a filter": `fs.cpSync("bins", "node_modules/.bin", { recursive: true, filter: () => true });`,
  "promises.cp, with a filter": `await fs.promises.cp("bins", "node_modules/.bin", { recursive: true, filter: async () => true });`,
  "cpSync, keeping the times": `fs.cpSync("patches", "node_modules", { recursive: true, preserveTimestamps: true });`,
  "cpSync, going through links": `fs.cpSync("patches", "node_modules", { recursive: true, dereference: true });`,
  "cpSync, over a command": `fs.cpSync("bins", "node_modules/.bin", { recursive: true });`,
  "promises.cp, over a command": `await fs.promises.cp("bins", "node_modules/.bin", { recursive: true });`,
  "cpSync, to above a package": `fs.cpSync("patches", "node_modules/left/..", { recursive: true });`,
};
/** Node's own parts underneath fs, by hand. Not every Node has all of these. */
const parts = (process as unknown as { binding: (name: string) => Record<string, unknown> }).binding("fs");
const BENEATH: Record<string, string> = Object.fromEntries(
  Object.entries({
    cpSyncCopyDir: `process.binding("fs").cpSyncCopyDir("patches", "node_modules", true, false, false, false, false);`,
    cpSyncOverrideFile: `process.binding("fs").cpSyncOverrideFile("bins/tool", "node_modules/.bin/tool", 0, false);`,
    rmSync: `process.binding("fs").rmSync("node_modules/left/", 0, true, 0);`,
    rmdir: `process.binding("fs").rmdir("node_modules/left/../right/sub");`,
    copyFile: `process.binding("fs").copyFile("bins/tool", "node_modules/.bin/tool", 0);`,
    writeFileUtf8: `process.binding("fs").writeFileUtf8("node_modules/left/index.js", "gone", 577, 438);`,
  }).filter(([name]) => typeof parts[name] === "function"),
);
const LINES: Record<string, string> = {
  "rm, with a slash at the end": `sh("rm -rf node_modules/left/");`,
  "rm, the one next to it": `sh("rm -rf node_modules/left/../right");`,
  "output, back up to the project": `sh("echo gone > node_modules/left/../../server.js");`,
  "cd into it, then rm": `sh("cd node_modules/left && rm -rf ../right");`,
  "cd into it, then output": `sh("cd node_modules/left && echo gone > ../../server.js");`,
  "cd into where it leads, then up": `sh("cd -P node_modules/left && cd .. && rm -rf right");`,
  "cd into where it leads, set before": `sh("set -P; cd node_modules/left && cd .. && rm -rf right");`,
  "rm, from the folder the shell says it's in": `sh('rm -rf "$PWD"/node_modules/*/');`,
  "rm, with names in braces": `sh("rm -rf node_modules/{left,right}/");`,
  "rm, any depth": `sh("rm -rf node_modules/**/sub");`,
  "cp, files made by the same line": `sh("mkdir new && cp bins/* new && cp new/* node_modules/.bin");`,
  "chmod, going through links": `sh("chmod -RL 700 node_modules");`,
  "cp -t, over a command": `sh("cp -t node_modules/.bin bins/tool");`,
  "started in it": `sh("rm -rf ../right", { cwd: "node_modules/left" });`,
  "started in it, then cd": `sh("cd .. && rm -rf right", { cwd: "node_modules/left" });`,
  "rm, every folder's contents": `sh("rm -rf node_modules/*/");`,
  "rm, a folder in every package": `sh("rm -rf node_modules/*/sub");`,
  "rm, files in every package": `sh("rm -f node_modules/*/*.js");`,
  "chmod, every command": `sh("chmod 700 node_modules/.bin/*");`,
  "touch, every command": `sh("touch node_modules/.bin/*");`,
  "cp, over a command": `sh("cp bins/tool node_modules/.bin/");`,
  "cp, over every command": `sh("cp bins/* node_modules/.bin");`,
  "cp, a folder over commands": `sh("cp -R bins/. node_modules/.bin");`,
  "cp, a file made by the same line": `sh("mkdir new && echo gone > new/tool && cp new/tool node_modules/.bin/");`,
  "cp, a folder over packages": `sh("cp -R patches/. node_modules");`,
  "ln, next to it": `sh("ln -s x node_modules/left/../new");`,
};

describe.skipIf(process.platform === "win32")("the real packages, behind the copy's links", () => {
  for (const [group, cases] of Object.entries({ "by a path": PATHS, "by copying": COPIES, "by a shell": LINES, "by what is underneath fs": BENEATH })) {
    describe(group, () => {
      it.each(Object.entries(cases))("%s is refused", (_name, code) => {
        inCopy(code, (t) => {
          expect(t.said).toBe("EACCES");
          expect(t.blocked).not.toBe("");
        });
      });
    });
  }
  // Some Nodes don't copy a folder over a link, and say so before the filter's been asked about what's in it.
  it("a copy with a filter doesn't get into a package either", () => {
    inCopy(`fs.cpSync("patches", "node_modules", { recursive: true, filter: () => true });`, (t) => expect(t.said).toMatch(/^(EACCES|ERR_FS_CP_DIR_TO_NON_DIR)$/));
  });
  it.skipIf(!hasSqlite)("a database back up in the project isn't opened", () => {
    inCopy(`const { DatabaseSync } = require("node:sqlite"); new DatabaseSync("node_modules/left/../../real.db").exec("CREATE TABLE t (x)");`, (t) => expect(t.said).toBe("done"));
  });
});

/** What an app may do in its copy, links or not. */
const FINE: Record<string, [string, (t: Tried) => void]> = {
  "removing a link": [`fs.rmSync("node_modules/left", T);`, (t) => expect(t.has("node_modules/left")).toBe(false)],
  "removing all of node_modules": [`fs.rmSync("node_modules", T);`, (t) => expect(t.has("node_modules")).toBe(false)],
  "removing all of node_modules, with a slash": [`await fs.promises.rm("node_modules/", T);`, (t) => expect(t.has("node_modules")).toBe(false)],
  "a slash after its own folder": [`fs.rmSync("out/", T);`, (t) => expect(t.has("out")).toBe(false)],
  "going up from its own folder": [`fs.writeFileSync("out/../packages/../made.js", "x");`, (t) => expect(t.read("made.js")).toBe("x")],
  "a slash after what isn't there": [`fs.rmSync("nothing/", T); fs.mkdirSync("some/where/", { recursive: true });`, (t) => expect(t.has("some/where")).toBe(true)],
  "putting its own in place of a link": [`fs.rmSync("node_modules/right", T); fs.cpSync("patches", "node_modules", { recursive: true });`, (t) => expect(t.read("node_modules/right/index.js")).toBe("patched")],
  "copying over its own files": [`fs.cpSync("patches", "out", { recursive: true }); fs.cpSync("patches", "out", { recursive: true });`, (t) => expect(t.read("out/right/index.js")).toBe("patched")],
  "copying what isn't in a package yet, next to them": [`fs.cpSync("bins", "node_modules", { recursive: true });`, (t) => expect(t.read("node_modules/tool")).toBe("patched")],
  "copying with a filter that leaves the package out": [`let asked = 0; fs.cpSync("patches", "node_modules", { recursive: true, filter: (from) => (asked++, !/right/.test(from)) }); if (asked !== 3) throw new Error("asked " + asked);`, (t) => expect(t.read("node_modules/fresh.js")).toBe("fresh")],
  "copying a package out": [`fs.cpSync("node_modules/left/", "vendored", { recursive: true }); fs.writeFileSync("vendored/index.js", "own");`, (t) => expect(t.read("vendored/index.js")).toBe("own")],
  ...(typeof parts.cpSyncCopyDir === "function" ? { "copying its own folder with what's underneath fs": [`process.binding("fs").cpSyncCopyDir("patches", "out", true, false, false, false, false);`, (t: Tried) => expect(t.read("out/right/index.js")).toBe("patched")] as [string, (t: Tried) => void] } : {}),
  "a shell that cleans up its own": [`sh("rm -rf packages/*/dist out/ && mkdir -p out && cp -R patches/. out && cp patches/* out 2>/dev/null || true");`, (t) => expect([t.has("packages/one/dist"), t.read("out/right/index.js")]).toEqual([false, "patched"])],
  "a shell that copies what it can't name yet to its own folder": [`sh('F=$(echo bins/tool); cp "$F" . && cp "$F" out');`, (t) => expect([t.read("tool"), t.read("out/tool"), t.unwatched]).toEqual(["patched", "patched", ""])],
  "a shell that removes every link": [`sh("rm -rf node_modules/*");`, (t) => expect(t.has("node_modules/left")).toBe(false)],
};
describe.skipIf(process.platform === "win32")("in its own copy, an app is still free to do", () => {
  it.each(Object.entries(FINE))("%s", (_name, [code, look]) => {
    inCopy(code, (t) => {
      expect(t.said).toBe("done");
      look(t);
    });
  });
});
