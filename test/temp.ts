// The temporary folders of a test run, removed when it's over, whatever became of the tests. They have the
// run's process id in their name, so another run at the same time keeps its own.
import { chmodSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Where the start of this run's folder names is, for test/helpers.ts. */
export const OURS = "SENTINLY_TEST_FOLDERS";
const NAME = /^sentinly-test-(\d+)-\w{6}$/;

/** A folder a test closed off can't be emptied until it's open again. Links are left as they are. */
function open(dir: string): void {
  chmodSync(dir, 0o700);
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) open(join(dir, e.name));
}

function remove(dir: string): void {
  const options = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const;
  try {
    rmSync(dir, options);
  } catch {
    open(dir);
    rmSync(dir, options);
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // It's there, and somebody else's.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Remove the folders of the runs this says yes to. What can't be removed is named, not hidden. */
export function removeFolders(base: string, of: (pid: number) => boolean): string[] {
  const left: string[] = [];
  for (const name of readdirSync(base)) {
    const pid = Number(NAME.exec(name)?.[1]);
    const dir = join(base, name);
    try {
      if (!pid || !of(pid) || !lstatSync(dir).isDirectory()) continue;
      remove(dir);
    } catch {
      left.push(dir);
    }
  }
  return left;
}

export default function setup(): () => void {
  process.env[OURS] = `sentinly-test-${process.pid}-`;
  // A run that was killed couldn't do this itself.
  removeFolders(tmpdir(), (pid) => pid !== process.pid && !isRunning(pid));
  return () => {
    const left = removeFolders(tmpdir(), (pid) => pid === process.pid);
    if (left.length) throw new Error(`These test folders couldn't be removed:\n${left.join("\n")}`);
  };
}
