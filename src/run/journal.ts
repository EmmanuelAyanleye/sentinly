// A run without `reset` notes every record it makes, the moment it makes it,
// so an interrupted run (Ctrl+C, a crash, kill -9) can still be cleaned up:
// by the run itself when it's stopped, or by the next run when it starts.
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STATE_DIR } from "../config/confirm.js";
import { ensureGitignore } from "./store.js";

export interface JournalRecord {
  resource: string;
  id: string | number;
  /** The filled-in delete request, or undefined when the app has no delete action for it. */
  deletePath?: string;
  /** Who can delete it. Test account details only, kept in the git-ignored runs folder. */
  owner?: { label: string; email?: string; password?: string; token?: string };
}

export interface JournalData {
  runId: string;
  startedAt: string;
  app: string;
  /** Test accounts made by signup, once known. */
  accounts?: number;
  /** Test organisations made. */
  orgs: number;
  records: JournalRecord[];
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

  private write(): void {
    writeFileSync(this.path, JSON.stringify(this.data, null, 2) + "\n", { mode: 0o600 });
    chmodSync(this.path, 0o600);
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

  /** The run finished its own clean-up: nothing for the next run to do. */
  close(): void {
    rmSync(this.path, { force: true });
  }
}

/** The journal an interrupted earlier run left behind, if any. */
export function readLeftJournal(projectDir: string): JournalData | undefined {
  const path = journalPath(projectDir);
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as JournalData;
  } catch {
    return undefined;
  }
}

export function dropLeftJournal(projectDir: string): void {
  rmSync(journalPath(projectDir), { force: true });
}
