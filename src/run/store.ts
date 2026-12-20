// Raw results of each run go in sentinly/runs/, which is never committed.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { STATE_DIR } from "../config/confirm.js";
import type { RunResult } from "./engine.js";

const GITIGNORE = "# Made by Sentinly. The lock file is committed; these are not.\nreport.html\nruns/\nstate.json\nsentinly.lock.new\n";

/** Make sure sentinly/.gitignore exists, so raw results never get committed. */
export function ensureGitignore(projectDir: string): void {
  const dir = join(projectDir, STATE_DIR);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, ".gitignore");
  if (!existsSync(path)) writeFileSync(path, GITIGNORE);
}

/** Write one run's raw results. Returns the path, relative to the project. */
export function saveRun(projectDir: string, result: RunResult): string {
  ensureGitignore(projectDir);
  const dir = join(projectDir, STATE_DIR, "runs");
  mkdirSync(dir, { recursive: true });
  const stamp = result.startedAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace("T", "-");
  const path = join(dir, `${stamp}-${result.runId}.json`);
  writeFileSync(path, JSON.stringify(result, null, 2) + "\n");
  return relative(projectDir, path);
}
