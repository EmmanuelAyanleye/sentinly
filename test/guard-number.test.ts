// The number by which the guard knows its own writes. The app never sees it, so here a wrapper that's
// there before the guard looks at each one, and tries what the app would if it had it.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { guardSource } from "../src/copy/guard.js";

interface Seen {
  numbers: number[];
  /** What happened to each try: ok, or the error's code. */
  otherFile: string[];
  otherFolder: string[];
  guards: string[];
  again: string[];
}
let base: string;
let root: string;
let outside: string;
const run = (options: string[], times: number): Seen => {
  const script = join(base, "look.cjs");
  writeFileSync(script, `
const fs = require("fs"), path = require("path");
const [, , guard, outside, times] = process.argv;
const seen = { numbers: [], otherFile: [], otherFolder: [], guards: [], again: [] };
const { openSync, mkdirSync, closeSync } = fs;
const how = (f) => { try { const r = f(); if (typeof r === "number") closeSync(r); return "ok"; } catch (e) { return e.code || String(e); } };
let inside = false;
const looks = (real, file, other, call) => {
  // Before the guard's file layer is there, it's an everyday permission.
  const mode = call.mode;
  if (inside || typeof mode !== "number" || mode < 0x10000000) return real(...call.args);
  inside = true;
  try {
    seen.numbers.push(mode);
    // Somewhere else first: that's refused, and doesn't use it up.
    other(mode);
    let out;
    seen.guards.push(how(() => { out = real(...call.args); }));
    // The same once more, as long as the guard is still at it. A folder that's there already is let be.
    if (real === openSync) seen.again.push(how(() => real(...call.args)));
    return out;
  } finally { inside = false; }
};
fs.openSync = (file, flag, mode) => looks(openSync, file, (m) => { seen.otherFile.push(how(() => openSync(path.join(outside, "file"), "w", m))); seen.otherFile.push(how(() => openSync(file + "x", "a", m))); }, { mode, args: [file, flag, mode] });
fs.mkdirSync = (file, o) => looks(mkdirSync, file, (m) => seen.otherFolder.push(how(() => mkdirSync(path.join(outside, "folder"), { recursive: true, mode: m }))), { mode: o && o.mode, args: [file, o] });
require(guard);
for (let i = 0; i < Number(times); i++) try { fs.writeFileSync(path.join(outside, "no"), "x"); } catch {}
process.stdout.write(JSON.stringify(seen));
`);
  const r = spawnSync(process.execPath, [...options, script, join(base, "guard.cjs"), outside, String(times)], { cwd: root, encoding: "utf8", timeout: 30_000 });
  expect(r.stderr).toBe("");
  return JSON.parse(r.stdout) as Seen;
};

let seen: Seen;
beforeAll(() => {
  const home = join(process.cwd(), "node_modules", ".cache");
  mkdirSync(home, { recursive: true });
  base = mkdtempSync(join(home, "number-"));
  root = join(base, "root");
  outside = join(base, "outside");
  for (const d of [root, outside, join(root, "control"), join(root, "control/ports"), join(root, "control/guarded")]) mkdirSync(d);
  writeFileSync(join(base, "guard.cjs"), guardSource({ control: join(root, "control"), root, port: 1, owner: process.pid, temps: [tmpdir()], keep: [] }));
  seen = run([], 40);
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("the number the guard knows its own writes by", () => {
  it("lets the guard write what it has to", () => {
    expect(seen.numbers.length).toBeGreaterThan(20);
    expect(new Set(seen.guards)).toEqual(new Set(["ok"]));
    expect(readFileSync(join(root, "control/blocked"), "utf8")).toContain(join(outside, "no"));
  });
  it("is another one each time, in another run too, and whatever chance is set to", () => {
    const seeded = [run(["--random-seed=7"], 5), run(["--random-seed=7"], 5)];
    const all = [seen, ...seeded].flatMap((s) => s.numbers);
    expect(new Set(all).size).toBe(all.length);
    expect(seeded[0]!.numbers.length).toBeGreaterThan(2);
  });
  it("is good for that file or folder alone", () => {
    expect(seen.otherFile.length).toBeGreaterThan(20);
    expect(new Set(seen.otherFile)).toEqual(new Set(["EACCES"]));
    expect(new Set(seen.otherFolder)).toEqual(new Set(["EACCES"]));
    expect(existsSync(join(outside, "file")) || existsSync(join(outside, "folder"))).toBe(false);
  });
  it("is good for one time", () => {
    expect(seen.again.length).toBeGreaterThan(20);
    expect(new Set(seen.again)).toEqual(new Set(["EACCES"]));
  });
});
