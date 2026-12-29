// The containers and temporary folders of a run, and those of one that was killed. Each carries the process
// id of its run, so a next one can tell what nobody uses any more from what another run is working with.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { stopWithUs } from "../copy/copy.js";

/** Every container of ours has this label, with whose it is as its value. */
export const LABEL = "dev.sentinly.contribute";
/** Two computers can use one Docker, and a process id means nothing on the other. This tells them apart without a name in it. */
const HERE = createHash("sha256").update(`${process.platform} ${hostname()}`).digest("hex").slice(0, 8);
const FOLDER = /^sentinly-(?:repo|docker|contribute)-(\d+)-\w{6}$/;

/** The label's value for the containers of one run. */
export const markOf = (id: string, pid = process.pid): string => `${HERE}-${pid}-${id}`;

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // Not allowed to signal it: it's there, and somebody else's.
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Whether a container with this mark is from a run on this computer that's gone. */
export function isLeft(mark: string, running = isRunning): boolean {
  const [, here, pid] = /^([0-9a-f]{8})-(\d+)-[0-9a-f]+$/.exec(mark) ?? [];
  return here === HERE && Number(pid) > 0 && !running(Number(pid));
}

/** A temporary folder that goes when Sentinly does. */
export function tempFolder(kind: "repo" | "docker" | "contribute"): { dir: string; remove: () => void } {
  let dir = "";
  const gone = () => dir && rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  // Listening comes first: a signal before that ends Sentinly at once, with the folder left.
  const forget = stopWithUs(gone);
  dir = mkdtempSync(join(tmpdir(), `sentinly-${kind}-${process.pid}-`));
  return {
    dir,
    remove: () => {
      gone();
      forget();
    },
  };
}

/** Remove the folders of runs that are gone. One that can't be removed is tried again by the next run. */
export function removeOldFolders(base = tmpdir(), running = isRunning): void {
  for (const name of readdirSync(base)) {
    const pid = Number(FOLDER.exec(name)?.[1]);
    if (!pid || running(pid)) continue;
    const dir = join(base, name);
    try {
      const st = lstatSync(dir);
      // On a computer with several accounts, /tmp can be everybody's.
      if (st.isDirectory() && (process.getuid === undefined || st.uid === process.getuid())) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Being removed by another run, or not ours to remove.
    }
  }
}

/** Remove a run's containers with nothing to wait for: the last thing before the process ends. */
export function removeNow(mark: string): void {
  const docker = (...args: string[]) => spawnSync("docker", args, { encoding: "utf8", timeout: 20_000 });
  const ids = (docker("ps", "-aq", "--filter", `label=${LABEL}=${mark}`).stdout ?? "").split("\n").filter(Boolean);
  if (ids.length) docker("rm", "-f", "-v", ...ids);
}
