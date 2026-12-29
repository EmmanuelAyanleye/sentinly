// One run of Sentinly's own test on a folder that's only for this: the same one command as npx sentinly.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runAuto } from "../commands/auto.js";
import { entryKey, tryKey, type LockEntry } from "../lock/entries.js";
import type { Assumption } from "../config/assumptions.js";
import { DEFAULT_CONFIG } from "../config/load.js";
import type { Lock } from "../lock/file.js";
import type { RunResult } from "../run/engine.js";
import type { Sent } from "../run/results.js";

export interface TestInput {
  /** The sentinly.yml an earlier run wrote. Without it, everything is worked out first. */
  config?: string;
  start?: string;
  folder?: string;
  /** For Firestore rules: requests to send once more at the end. */
  again?: Sent[];
  /** Nobody is there to answer a question. */
  yes?: boolean;
}

export interface Tested {
  config: string;
  lock: Lock;
  result: RunResult;
  assumptions: Assumption[];
  firebase: boolean;
}

export interface Hooks {
  log: (line: string) => void;
  detail: (line: string) => void;
  ask?: (question: string) => Promise<string>;
}

export async function testHere(dir: string, input: TestInput, hooks: Hooks): Promise<Tested> {
  const path = join(dir, DEFAULT_CONFIG);
  if (input.config !== undefined) writeFileSync(path, input.config);
  const o = await runAuto({
    cwd: dir,
    ...(input.yes ? { yes: true } : hooks.ask ? { ask: hooks.ask } : {}),
    // They're in sentinly.yml by the second time.
    ...(input.config === undefined && input.start ? { start: input.start } : {}),
    ...(input.config === undefined && input.folder ? { folder: input.folder } : {}),
    log: hooks.log,
    detail: hooks.detail,
    keepAnswers: true,
    ...(input.again ? { again: input.again } : {}),
  });
  if (!o.map) throw new Error("There was already a lock file here");
  return { config: existsSync(path) ? readFileSync(path, "utf8") : "", lock: o.map.written.lock, result: onlyTelling(o.map.result, o.map.written.lock.entries), assumptions: o.assumptions, firebase: Boolean(o.firebase) };
}

/** The answers of what a report could be about, and of what made each record: the rest is thousands of lines nobody reads. */
function onlyTelling(result: RunResult, entries: LockEntry[]): RunResult {
  const telling = new Set(entries.filter((e) => e.colour === "red" || e.colour === "yellow").map(entryKey));
  const made = new Set<string>();
  return {
    ...result,
    tries: result.tries.map((t) => {
      const first = t.action.startsWith("POST ") && t.pass === "main" && t.result === "allowed" && t.role !== "anonymous" && !made.has(t.action);
      if (first) made.add(t.action);
      if (first || telling.has(tryKey(t))) return t;
      const { answer: _answer, sent: _sent, ...rest } = t;
      return rest;
    }),
  };
}
