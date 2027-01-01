// A random key kept per project in sentinly/state.json (git-ignored, outside
// runs/). Signup test passwords are worked out from it, so a later run can
// sign in as an earlier run's accounts to clean up without any password ever
// being written down.
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureGitignore, STATE_DIR } from "../config/confirm.js";
import { rememberSecret } from "../secrets.js";

function statePath(projectDir: string): string {
  return join(projectDir, STATE_DIR, "state.json");
}

/** This project's key, made the first time it's needed. */
export function projectKey(projectDir: string): string {
  const path = statePath(projectDir);
  let state: Record<string, unknown> = {};
  if (existsSync(path)) {
    try {
      state = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    } catch {
      state = {};
    }
  }
  if (typeof state.key === "string" && state.key.length >= 32) return state.key;
  state.key = randomBytes(32).toString("hex");
  ensureGitignore(projectDir);
  writeFileSync(path, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  chmodSync(path, 0o600);
  return state.key as string;
}

/** The password of a signup test account, the same every time for the same run and email. */
export function signupPassword(projectDir: string, runId: string, email: string): string {
  const random = "Sn-" + createHmac("sha256", projectKey(projectDir)).update(`${runId}\n${email}`).digest("base64url").slice(0, 18);
  // One in twenty has no digit, and some apps want one.
  const password = /\d/.test(random) ? random : `${random}1`;
  rememberSecret(password);
  return password;
}
