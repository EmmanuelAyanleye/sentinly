// Raw results of each run go in sentinly/runs/, which is never committed.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { ensureGitignore, STATE_DIR } from "../config/confirm.js";
import type { RunResult } from "./engine.js";

export { ensureGitignore };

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
