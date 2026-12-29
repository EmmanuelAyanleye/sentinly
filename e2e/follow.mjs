// Follow a draft's steps the way a maintainer would: its commands, as they're written, in a terminal
// beside the running app. Gives back what the terminal showed.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The commands of a report, without the ones that start the app. */
export const commandsOf = (report) => report.draft.steps.lines.filter((l) => l.code && !l.start).map((l) => l.code);

/** @param cwd Where the clone is, for steps that run something of it. */
export function follow(report, { app, cwd } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "follow-"));
  try {
    const all = commandsOf(report).map((c) => (app ? c.replace(/^APP=.*$/m, `APP=${app}`) : c));
    const r = spawnSync("bash", ["-eu", "-o", "pipefail", "-c", all.join("\n")], { cwd: cwd ?? dir, encoding: "utf8", timeout: 60_000 });
    return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
