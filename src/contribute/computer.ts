// Without Docker: the same test on the developer's own computer, for somebody who said yes to that.
// Nothing is installed here. Packages that are already there are used.
import { existsSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { stopWithUs } from "../copy/copy.js";
import { realpath } from "../copy/folder.js";
import { testHere, type Hooks, type Tested, type TestInput } from "./test.js";
import { copyTracked } from "./source.js";

/** Every node_modules of the repo's own folders, from its root. */
export function installedIn(root: string, dir = root, depth = 0, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name === ".git") continue;
    if (e.name === "node_modules") out.push(relative(root, join(dir, e.name)));
    else if (depth < 4) installedIn(root, join(dir, e.name), depth + 1, out);
  }
  return out;
}

/** Test a fresh folder with the repo's tracked files. The repo's own folder isn't written to. */
export async function testOnComputer(root: string, input: TestInput, hooks: Hooks): Promise<Tested> {
  const temp = realpath(mkdtempSync(join(tmpdir(), "sentinly-contribute-")));
  const remove = () => rmSync(temp, { recursive: true, force: true });
  const forget = stopWithUs(remove);
  try {
    const dir = join(temp, "repo");
    copyTracked(root, dir);
    for (const at of installedIn(root)) if (existsSync(join(dir, at, "..")) && !existsSync(join(dir, at))) symlinkSync(join(root, at), join(dir, at), "junction");
    return await testHere(dir, input, hooks);
  } finally {
    forget();
    remove();
  }
}
