// Write sentinly/report.html (never committed) and open it in the browser.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureGitignore, STATE_DIR } from "../config/confirm.js";
import { renderReport, type ReportInput } from "./page.js";

export const REPORT_FILE = "report.html";

/** Write the report page. Returns its path, relative to the project. */
export function writeReport(projectDir: string, input: ReportInput): string {
  ensureGitignore(projectDir);
  writeFileSync(join(projectDir, STATE_DIR, REPORT_FILE), renderReport(input));
  return `${STATE_DIR}/${REPORT_FILE}`;
}

/** Open a file in the default browser, without waiting. Quietly does nothing if it can't. */
export function openInBrowser(path: string): void {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [path]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", path]] : ["xdg-open", [path]];
  try {
    const child = spawn(cmd, args as string[], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {
    // no browser here, like in CI
  }
}

/** Open the report only for a person at a terminal: not with --json, not in CI, not when asked not to. */
export function shouldOpen(options: { json?: boolean; open?: boolean }): boolean {
  return options.open !== false && !options.json && Boolean(process.stdout.isTTY) && !process.env.CI;
}
