// A run without `reset` notes every record it makes, the moment it makes it,
// so an interrupted run (Ctrl+C, a crash, kill -9) can still be cleaned up:
// by the run itself when it's stopped, or by the next run when it starts.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STATE_DIR } from "../config/confirm.js";
import { ensureGitignore } from "./store.js";

export interface JournalRecord {
  resource: string;
  id: string | number;
  /** The filled-in delete request, or undefined when the app has no delete action for it. */
  deletePath?: string;
  /**
   * Who can delete it: the account's label, and its email for signup accounts.
   * Never a password, token or cookie: a later clean-up works the login out again
   * (from the config, or from the project key for signup accounts).
   */
  owner?: { label: string; email?: string };
}

/**
 * Things a helper makes outside the app's own actions: a file in a storage bucket, or rows
 * found by the marker in one column. Noted before they're made.
 */
export type HelperItem = { kind: "file"; bucket: string; path: string } | { kind: "rows"; table: string; column: string; values: string[] };

export interface JournalData {
  runId: string;
  startedAt: string;
  app: string;
  /** Test accounts made by signup, once known. */
  accounts?: number;
  /** Test organisations made. */
  orgs: number;
  records: JournalRecord[];
  /** What a helper made, for the next run to remove when this one couldn't. */
  helper?: HelperItem[];
}

export function journalPath(projectDir: string): string {
  return join(projectDir, STATE_DIR, "runs", "journal.json");
}

export class Journal {
  private readonly path: string;

  constructor(
    projectDir: string,
    private readonly data: JournalData,
  ) {
    ensureGitignore(projectDir);
    mkdirSync(join(projectDir, STATE_DIR, "runs"), { recursive: true });
    this.path = journalPath(projectDir);
    this.write();
  }

  /**
   * Written whole to a new file, then renamed over the old one: a run killed mid-write
   * (kill -9) leaves the last full journal, never a cut-off one the next run can't read.
   */
  private write(): void {
    const next = `${this.path}.next`;
    writeFileSync(next, JSON.stringify(this.data, null, 2) + "\n", { mode: 0o600 });
    chmodSync(next, 0o600);
    renameSync(next, this.path);
  }

  setMade(accounts: number, orgs: number): void {
    this.data.accounts = accounts;
    this.data.orgs = orgs;
    this.write();
  }

  add(record: JournalRecord): void {
    this.data.records.push(record);
    this.write();
  }

  remove(resource: string, id: string | number): void {
    this.data.records = this.data.records.filter((r) => !(r.resource === resource && r.id === id));
    this.write();
  }

  addHelper(item: HelperItem): void {
    this.data.helper = [...(this.data.helper ?? []), item];
    this.write();
  }

  removeHelper(item: HelperItem): void {
    const key = JSON.stringify(item);
    this.data.helper = (this.data.helper ?? []).filter((i) => JSON.stringify(i) !== key);
    this.write();
  }

  /** The run finished its own clean-up: nothing for the next run to do. */
  close(): void {
    rmSync(this.path, { force: true });
  }
}

/** The journal an interrupted earlier run left behind, if any. */
export function readLeftJournal(projectDir: string): JournalData | { unreadable: string } | undefined {
  const path = journalPath(projectDir);
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as JournalData;
  } catch {
    // Never overwrite it: keep it aside for a person to look at.
    const name = `journal-unreadable-${Date.now()}.json`;
    renameSync(path, join(projectDir, STATE_DIR, "runs", name));
    return { unreadable: `sentinly/runs/${name}` };
  }
}

export function dropLeftJournal(projectDir: string): void {
  rmSync(journalPath(projectDir), { force: true });
}

/** Move a journal that belongs to another app out of the way, untouched. Returns its new name. */
export function setLeftJournalAside(projectDir: string, runId: string): string {
  const name = `journal-${runId}-other-app.json`;
  renameSync(journalPath(projectDir), join(projectDir, STATE_DIR, "runs", name));
  return `sentinly/runs/${name}`;
}
