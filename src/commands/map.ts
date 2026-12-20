// `sentinly map`: run every account against every action, save what happened,
// and write the lock file (or sentinly.lock.new when one already exists).
import type { ConfirmOptions } from "../config/confirm.js";
import { loadConfig } from "../config/load.js";
import { HttpClient, type FetchLike } from "../http.js";
import { runMainPass, type RunResult } from "../run/engine.js";
import { saveRun } from "../run/store.js";
import { buildEntries } from "../lock/entries.js";
import { readLockForMap, writeMapLock, type WrittenLock } from "../lock/file.js";
import { writeReport } from "../report/write.js";

export interface MapOptions {
  configPath?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  confirm?: ConfirmOptions;
  log?: (line: string) => void;
  /** Overwrite sentinly.lock even when it exists. */
  force?: boolean;
}

export interface MapOutcome {
  result: RunResult;
  /** Where the raw results were saved, relative to the project. */
  saved: string;
  written: WrittenLock;
  /** The report page, relative to the project. */
  report: string;
}

export async function runMap(options: MapOptions = {}): Promise<MapOutcome> {
  const loaded = loadConfig(options.configPath, options.cwd, options.env);
  // Read the old lock first: one that can't be read stops here, before any request.
  const old = readLockForMap(loaded.dir, options.force);
  const http = new HttpClient(options.fetchImpl);
  const result = await runMainPass(loaded, http, { confirm: options.confirm ?? {}, log: options.log });
  const saved = saveRun(loaded.dir, result);
  const written = writeMapLock(loaded.dir, loaded.config, buildEntries(result.tries, loaded.config), options.force, old);
  const report = writeReport(loaded.dir, { run: result, lock: written.lock });
  return { result, saved, written, report };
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
  if (result.leftovers.length) lines.push(`Couldn't clean up: ${result.leftovers.join("; ")}`);
  return lines.join("\n");
}
