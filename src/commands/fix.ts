// `sentinly --fix <id>` and `--right <id>`: what a person says about Sentinly's guesses, saved in
// sentinly.yml so every later run uses it and nobody is asked again.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { assumptionId, assumptionsOf, openActions, openToUsers, saveDecisions, YOU_SAID, type Decision } from "../config/assumptions.js";
import { STATE_DIR } from "../config/confirm.js";
import type { LoadedConfig } from "../config/load.js";
import { recolour } from "../lock/entries.js";
import { lockPath, makeLock, readLock, writeLock } from "../lock/file.js";
import { PROPOSED_FILE } from "./check.js";
import { ME } from "../version.js";

export class FixError extends Error {}

/** What a decision comes to, in words. */
export const sayDecision = (about: string, decided: boolean, shared = false): string =>
  shared ? `${about} is ${decided ? "" : "not "}for everyone signed in` :
  about.includes(" ") ? `${about} is ${decided ? "" : "not "}public on purpose` : `${about} may ${decided ? "" : "not "}see and change other people's things`;

/** Save the corrections. Says each one in a sentence. Throws before changing anything when an id isn't known. */
export function applyFixes(loaded: LoadedConfig, ids: { wrong?: string[]; right?: string[] }): string[] {
  const { config, dir, path } = loaded;
  const lock = readLock(lockPath(dir));
  // The last run may have found something the lock doesn't have yet.
  const last = join(dir, STATE_DIR, PROPOSED_FILE);
  const entries = [...(lock?.entries ?? []), ...(existsSync(last) ? (readLock(last)?.entries ?? []) : [])];
  const listed = assumptionsOf(config, entries);
  // Anything that works signed out can be corrected, whether or not a guess about it was saved.
  const of = (shared: boolean) => listed.filter((a) => (a.kind === "shared") === shared).map((a) => a.about);
  const about = [
    ...[...new Set([...of(false), ...config.public, ...openActions(entries)])].map((name) => ({ name, shared: false })),
    ...[...new Set([...of(true), ...config.shared, ...openToUsers(entries, config)])].map((name) => ({ name, shared: true })),
  ];
  const listedAs = (name: string, shared: boolean) => listed.find((a) => a.about === name && (a.kind === "shared") === shared);
  const isDecided = (name: string, shared: boolean) =>
    listedAs(name, shared)?.decided ?? (name.includes(" ") ? config[shared ? "shared" : "public"].some((p) => assumptionId(p, true) === assumptionId(name, true)) : (config.can_access_others ?? []).includes(name));
  const known = new Map(about.flatMap(({ name, shared }) => [true, false].map((decided) => [assumptionId(name, decided, shared), { name, shared, decided }] as const)));

  const said: string[] = [];
  const decisions = new Map<string, Decision>();
  const wrong = [...new Set(ids.wrong ?? [])];
  const right = [...new Set(ids.right ?? [])];
  const both = wrong.find((id) => right.includes(id));
  if (both) throw new FixError(`${both} can't be both right and wrong. Nothing was changed.`);
  for (const [id, isWrong] of [...wrong.map((i) => [i, true] as const), ...right.map((i) => [i, false] as const)]) {
    const found = known.get(id);
    if (!found) {
      const list = listed.map((a) => `  ${a.id}  ${sayDecision(a.about, a.decided, a.kind === "shared")}`);
      const hint = /^e[0-9a-f]{8,}$/.test(id) ? `${id} is a result, not one of Sentinly's guesses. ` : `There's no guess with the id ${id}. `;
      throw new FixError(`${hint}Nothing was changed. ${list.length ? `The guesses are:\n${list.join("\n")}` : `Sentinly has made no guesses here yet: run ${ME} first.`}`);
    }
    const { name, shared } = found;
    const key = `${shared ? "shared " : ""}${name}`;
    // The id says which decision it's about, so the same correction twice is the same as once.
    const decided = isWrong ? !found.decided : found.decided;
    if (decisions.has(key) && decisions.get(key)!.decided !== decided) throw new FixError(`Those ids say two different things about ${name}. Nothing was changed.`);
    const already = isDecided(name, shared) === decided && listedAs(name, shared)?.by === "you";
    decisions.set(key, { about: name, ...(shared ? { shared: true as const } : {}), decided, confidence: "high", reason: YOU_SAID, by: "you" });
    said.push(`${already ? "Already saved" : "Saved"}: ${sayDecision(name, decided, shared)}`);
  }
  saveDecisions(path, config, [...decisions.values()]);
  // The approved map is judged by the new rules too. What's left to report is what the app itself changed.
  if (lock) writeLock(dir, makeLock(config, recolour(lock.entries, config)));
  return said;
}
