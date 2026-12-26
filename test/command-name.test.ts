// From npm, plain "sentinly" isn't a command anybody has: only npx finds it. So every command
// Sentinly or its docs tell somebody to type starts with npx.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ME } from "../src/version.js";

const root = join(import.meta.dirname, "..");
const BARE = /(?<!npx )(?<![\w./-])sentinly (?:init|doctor|map|check|approve|review|replay|again|--\w)/;
/** Said about a command, not something to type. */
const ABOUT = /Written by sentinly init|by: "sentinly |sentinly review (?:printed|still)/;
const bareIn = (text: string) => text.split("\n").filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line) && !ABOUT.test(line) && BARE.test(line));

describe("the commands people are told to type", () => {
  it("start with npx in everything Sentinly says", () => {
    expect(ME).toBe("npx sentinly");
    const files = readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(40);
    expect(files.flatMap((f) => bareIn(readFileSync(join(root, "src", f), "utf8")).map((line) => `${f}: ${line.trim()}`))).toEqual([]);
  });

  it("start with npx in the docs, but for the download, which is a program of its own", () => {
    for (const f of ["README.md", "docs/config.md", "docs/example-workflow.yml", "action/README.md", "action/action.yml"]) {
      const text = readFileSync(join(root, f), "utf8").replace(/curl -fsSLo sentinly[\s\S]*?Installed this way[^\n]*/, "");
      expect(bareIn(text), f).toEqual([]);
    }
  });
});
