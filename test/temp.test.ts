// The tests clean up after themselves, and only after themselves.
import { chmodSync, existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "./helpers.js";
import { OURS, removeFolders } from "./temp.js";

describe("the folders tests make", () => {
  it("are named after the run they're from", () => {
    expect(basename(tempDir())).toMatch(/^sentinly-test-\d+-\w{6}$/);
    expect(basename(tempDir()).startsWith(process.env[OURS]!)).toBe(true);
  });

  it("are removed for that run alone, with nothing else that's there", () => {
    const base = tempDir({ "sentinly-test-11-aaaaaa/deep/file.txt": "x", "sentinly-test-22-bbbbbb/file.txt": "x", "sentinly-test-cccccc/file.txt": "x", "sentinly-other-11-dddddd/file.txt": "x", "sentinly-test-11-eeeeee": "a file" });
    mkdirSync(join(base, "keep"));
    writeFileSync(join(base, "keep", "mine.txt"), "x");
    if (process.platform !== "win32") {
      symlinkSync(join(base, "keep"), join(base, "sentinly-test-11-aaaaaa", "link"));
      symlinkSync(join(base, "keep"), join(base, "sentinly-test-11-ffffff"));
      chmodSync(join(base, "sentinly-test-11-aaaaaa", "deep"), 0);
    }
    expect(removeFolders(base, (pid) => pid === 11)).toEqual([]);
    expect(readdirSync(base).filter((n) => n !== "sentinly-test-11-ffffff").sort()).toEqual(["keep", "sentinly-other-11-dddddd", "sentinly-test-11-eeeeee", "sentinly-test-22-bbbbbb", "sentinly-test-cccccc"]);
    expect(existsSync(join(base, "keep", "mine.txt"))).toBe(true);
  });
});
