// The one-time question: "Is this app running against a test database?"
// The answer is remembered per app address in sentinly/state.json, which is not committed.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";

export const STATE_DIR = "sentinly";
const STATE_FILE = "state.json";

interface State {
  test_database_confirmed?: string[];
}

function statePath(projectDir: string): string {
  return join(projectDir, STATE_DIR, STATE_FILE);
}

function readState(projectDir: string): State {
  try {
    return JSON.parse(readFileSync(statePath(projectDir), "utf8")) as State;
  } catch {
    return {};
  }
}

export function isConfirmed(projectDir: string, appUrl: string): boolean {
  return (readState(projectDir).test_database_confirmed ?? []).includes(appUrl);
}

export function recordConfirmation(projectDir: string, appUrl: string): void {
  const state = readState(projectDir);
  const list = new Set(state.test_database_confirmed ?? []);
  list.add(appUrl);
  state.test_database_confirmed = [...list].sort();
  mkdirSync(join(projectDir, STATE_DIR), { recursive: true });
  writeFileSync(statePath(projectDir), JSON.stringify(state, null, 2) + "\n");
}

export class NotConfirmedError extends Error {}

export interface ConfirmOptions {
  /** --yes: confirm without asking. */
  yes?: boolean;
  /** Whether a person can answer a question right now. */
  interactive?: boolean;
  /** Ask the question. Injected in tests. */
  ask?: (question: string) => Promise<string>;
}

async function askOnTerminal(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

/**
 * Make sure the developer has said, once, that this app uses a test database.
 * Sentinly creates accounts and records, so it must never touch real data.
 */
export async function ensureTestDatabaseConfirmed(
  projectDir: string,
  appUrl: string,
  options: ConfirmOptions = {},
): Promise<void> {
  if (isConfirmed(projectDir, appUrl)) return;
  if (options.yes) {
    recordConfirmation(projectDir, appUrl);
    return;
  }
  const interactive = options.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!interactive) {
    throw new NotConfirmedError(
      `Sentinly creates test accounts and records in the app at ${appUrl}. ` +
        "Confirm it runs against a test database by running once with --yes.",
    );
  }
  const ask = options.ask ?? askOnTerminal;
  const answer = await ask(
    `Sentinly will create test accounts and records in the app at ${appUrl}.\n` +
      "Is it running against a test database, not real data? (yes/no) ",
  );
  if (!/^y(es)?$/i.test(answer.trim())) {
    throw new NotConfirmedError("Stopped. Point the app at a test database, then run again.");
  }
  recordConfirmation(projectDir, appUrl);
}
