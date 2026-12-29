// ~/.sentinly/contribute/<repo>/: what was found in each repo, and whether running it was agreed to.
// Outside the clone, so none of it can end up in a commit by accident.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { redact } from "../secrets.js";
import type { Repo } from "./source.js";

export const folderFor = (repo: Repo, home = homedir()): string => join(home, ".sentinly", "contribute", repo.key);

const AGREED = "agreed.json";
export const hasAgreed = (folder: string): boolean => existsSync(join(folder, AGREED));

/** Only for this account: a hole nobody has fixed yet isn't for others to read. */
function open(folder: string): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
}

export function rememberAgreed(folder: string, repo: Repo): void {
  open(folder);
  write(join(folder, AGREED), JSON.stringify({ repo: repo.name, agreed: new Date().toISOString() }, null, 2) + "\n");
}

const write = (path: string, text: string): void => writeFileSync(path, text, { mode: 0o600 });

export interface SavedFiles {
  /** File name → what goes in it. */
  [name: string]: string;
}

/** Save a run's files in place of the last one's. */
export function saveResults(folder: string, files: SavedFiles): void {
  open(folder);
  for (const inner of ["runs", "drafts"]) {
    rmSync(join(folder, inner), { recursive: true, force: true });
    mkdirSync(join(folder, inner), { mode: 0o700 });
  }
  for (const [name, text] of Object.entries(files)) write(join(folder, name), redact(text));
}

/** What the last run found. Undefined when there's none, or it's from a Sentinly that kept it another way. */
export function readResults<T>(folder: string): T | undefined {
  try {
    const all = JSON.parse(readFileSync(join(folder, "results.json"), "utf8")) as { version?: number };
    return all.version === RESULTS ? (all as T) : undefined;
  } catch {
    return undefined;
  }
}
export const RESULTS = 2;
