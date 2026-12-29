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
  // A fix was for a finding by its number, and those start over.
  for (const inner of ["runs", "drafts", "fixes"]) {
    rmSync(join(folder, inner), { recursive: true, force: true });
    mkdirSync(join(folder, inner), { mode: 0o700 });
  }
  for (const [name, text] of Object.entries(files)) write(join(folder, name), redact(text));
}

/** Beside the last run's files. */
export const saveBeside = (folder: string, name: string, text: string): void => write(join(folder, name), redact(text));

/** One file of the last run. Undefined when it isn't there, or can't be read. */
export function readSaved<T>(folder: string, name: string): T | undefined {
  try {
    return JSON.parse(readFileSync(join(folder, name), "utf8")) as T;
  } catch {
    return undefined;
  }
}

/** What the last run found. Undefined when there's none, or it's from a Sentinly that kept it another way. */
export function readResults<T>(folder: string): T | undefined {
  const all = readSaved<{ version?: number }>(folder, "results.json");
  return all?.version === RESULTS ? (all as T) : undefined;
}
export const RESULTS = 3;
