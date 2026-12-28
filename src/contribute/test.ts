// One run of Sentinly's own test on a folder that's only for this: the same one command as npx sentinly.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runAuto } from "../commands/auto.js";
import type { Assumption } from "../config/assumptions.js";
import { DEFAULT_CONFIG } from "../config/load.js";
import type { Lock } from "../lock/file.js";
import type { RunResult } from "../run/engine.js";

export interface TestInput {
  /** The sentinly.yml an earlier run wrote. Without it, everything is worked out first. */
  config?: string;
  start?: string;
  folder?: string;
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
  });
  if (!o.map) throw new Error("There was already a lock file here");
  return { config: existsSync(path) ? readFileSync(path, "utf8") : "", lock: o.map.written.lock, result: o.map.result, assumptions: o.assumptions, firebase: Boolean(o.firebase) };
}
