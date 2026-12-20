// `sentinly map`: run every account against every action and save what happened.
// The lock file and the report page build on these raw results in later sections.
import type { ConfirmOptions } from "../config/confirm.js";
import { loadConfig } from "../config/load.js";
import { HttpClient, type FetchLike } from "../http.js";
import { runMainPass, type RunResult } from "../run/engine.js";
import { saveRun } from "../run/store.js";

export interface MapOptions {
  configPath?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  confirm?: ConfirmOptions;
  log?: (line: string) => void;
}

export interface MapOutcome {
  result: RunResult;
  /** Where the raw results were saved, relative to the project. */
  saved: string;
}

export async function runMap(options: MapOptions = {}): Promise<MapOutcome> {
  const loaded = loadConfig(options.configPath, options.cwd, options.env);
  const http = new HttpClient(options.fetchImpl);
  const result = await runMainPass(loaded, http, { confirm: options.confirm ?? {}, log: options.log });
  return { result, saved: saveRun(loaded.dir, result) };
}

export function formatMap({ result, saved }: MapOutcome): string {
  const tried = result.tries.filter((t) => t.result !== "skipped");
  const crossAllowed = tried.filter((t) => t.result === "allowed" && t.target !== "own" && t.target !== "none").length;
  const leaking = tried.filter((t) => t.leaks.length > 0).length;
  const lines = [
    `${result.roles.length} roles (signed out included), ${result.actions.length} actions, ${tried.length} tries.`,
    `${crossAllowed} tries got through on someone else's record, ${leaking} answers held another account's data.`,
    `Raw results: ${saved}`,
  ];
  const notTried = result.tries.filter((t) => t.result === "skipped").length + result.skipped.length;
  if (notTried) lines.push(`${notTried} not tried. The reasons are in the raw results.`);
  if (result.leftovers.length) lines.push(`Couldn't clean up: ${result.leftovers.join("; ")}`);
  return lines.join("\n");
}
