// `sentinly map`: run every account against every action, save what happened,
// and write the lock file (or sentinly.lock.new when one already exists).
import { projectName } from "../report/project.js";
import type { ConfirmOptions } from "../config/confirm.js";
import { assumptionsOf, type Assumption } from "../config/assumptions.js";
import { loadConfig } from "../config/load.js";
import { copyLimits } from "../copy/run.js";
import type { FetchLike } from "../http.js";
import type { RunResult } from "../run/engine.js";
import { readLockForMap, writeMapLock, type WrittenLock } from "../lock/file.js";
import { keepUntried, mergeScoped, type Scope } from "../lock/scope.js";
import { runAndBuild, type RunOptionsBase } from "./check.js";
import { frameworkOf } from "./init.js";
import { writeReport } from "../report/write.js";
import type { Sent } from "../run/results.js";

export interface MapOptions {
  configPath?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  confirm?: ConfirmOptions;
  log?: (line: string) => void;
  /** Overwrite sentinly.lock even when it exists. */
  force?: boolean;
  /** --role and --action: map part of the app; the rest of the lock is kept. */
  scope?: Scope;
  /** Keep the start of each answer in the result. */
  keepAnswers?: boolean;
  /** For security rules: requests to send once more, each to a database like the one it met before. */
  again?: Sent[];
  /** See RunOptionsBase. */
  decide?: RunOptionsBase["decide"];
}

export interface MapOutcome {
  result: RunResult;
  /** Where the raw results were saved, relative to the project. */
  saved: string;
  written: WrittenLock;
  /** The report page, relative to the project. */
  report: string;
  assumptions: Assumption[];
}

export async function runMap(options: MapOptions = {}): Promise<MapOutcome> {
  const loaded = loadConfig(options.configPath, options.cwd, options.env);
  // Read the old lock first: one that can't be read stops here, before any request.
  const old = readLockForMap(loaded.dir, options.force);
  const { result, saved, entries } = await runAndBuild(loaded, { ...options, ...(old ? { old } : {}) });
  const merged = old && options.scope ? mergeScoped(old.entries, entries, options.scope, loaded.config) : entries;
  const { entries: all, kept } = keepUntried(old?.entries ?? [], merged, old ? result : { ...result, gone: "" }, loaded.config);
  if (kept) result.kept = kept;
  const written = writeMapLock(loaded.dir, loaded.config, all, options.force, old);
  const assumptions = assumptionsOf(loaded.config, written.lock.entries);
  const report = writeReport(loaded.dir, { run: result, project: projectName(loaded.dir), lock: written.lock, assumptions, framework: frameworkOf(loaded.dir, loaded.config.framework) });
  return { result, saved, written, report, assumptions };
}

export function formatMap({ result, saved, written, report }: MapOutcome): string {
  const { lock, diff, asNew, path } = written;
  const tried = result.tries.filter((t) => t.result !== "skipped").length;
  const red = lock.entries.filter((e) => e.colour === "red").length;
  const yellow = lock.entries.filter((e) => e.colour === "yellow").length;
  const lines = [
    `${result.roles.length} roles, ${result.actions.length} actions, ${tried} tries. ${red} look risky, ${yellow} need a look. Report: ${report}`,
    asNew
      ? `A lock file already exists, so the new map is in ${path}: ${diff.added.length} new, ${diff.changed.length} changed, ${diff.removed.length} gone. Use --force to overwrite sentinly.lock.`
      : `Lock file: ${path} (${lock.entries.length} entries)`,
    `Raw results: ${saved}`,
  ];
  const notTried = result.tries.filter((t) => t.result === "skipped").length + result.skipped.length;
  if (notTried) lines.push(`${notTried} not tried. The reasons are in the raw results.`);
  lines.push(...copyLimits(result));
  if (result.leftovers.length) lines.push(`Couldn't clean up: ${result.leftovers.join("; ")}`);
  return lines.join("\n");
}
