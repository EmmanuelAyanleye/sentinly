// Running anything that needs the app on its own throwaway copy, when the config has `start`.
import { WHOSE_NOT_SAID } from "../auth/whose.js";
import type { LoadedConfig } from "../config/load.js";
import { checkStart, makeCopy, startCopy, UnguardedError, type Copy } from "./copy.js";
import { firstAdminSettings } from "../auth/accounts.js";
import { RequestError } from "../http.js";
import { whatFailed } from "../said.js";
import { redact } from "../secrets.js";
import type { Unanswered } from "../run/results.js";
import { settingsFor, writeSettings } from "./settings.js";

/** Finding nothing after the app stopped means nothing. */
export const sayGone = (gone: string): string => `The app stopped answering before Sentinly was done, so what came after that wasn't tested: ${gone}. Look at that first, then run this again.`;

/** What the lock file had about those. */
export const sayKept = (n: number): string => (n === 1 ? "Because of that, 1 entry in sentinly.lock wasn't tried again. It stays as it was, and isn't in the changes." : `Because of that, ${n} entries in sentinly.lock weren't tried again. They stay as they were, and aren't in the changes.`);

/** One request without an answer, and what's known of what it did. */
export const sayUnanswered = (u: Unanswered): string =>
  `${u.action} as ${u.who === "signed out" ? "someone signed out" : u.who}${u.whose ? `, on a record of ${u.whose}` : ""}: ${u.why}${u.readBack ? `. Reading that record again as its owner, it was ${u.readBack}${u.whose ? ", so there may be a hole in it" : ""}` : ""}`;

/** What a run on the copy left untested, and what Sentinly couldn't watch, in sentences. */
export function copyLimits(run: { refused?: string[]; blocked?: string[]; unwatched?: string[]; rolesNotTried?: string[]; notTested?: string[]; whoseUnknown?: true; warnings?: string[]; gone?: string; kept?: number; unanswered?: Unanswered[]; partly?: Array<{ action: string }>; tries?: Array<{ op?: string; result?: string; status?: number }> }): string[] {
  const lines: string[] = (run.notTested ?? []).map((s) => `Not tested: ${s}${/[.]$/.test(s) ? "" : "."}`);
  if (run.unanswered?.length) lines.unshift(`${run.unanswered.length === 1 ? "One request" : `${run.unanswered.length} requests`} got no answer, so Sentinly can't tell what ${run.unanswered.length === 1 ? "it" : "they"} did:`, ...run.unanswered.slice(0, 5).map((u) => `  - ${sayUnanswered(u)}`), ...(run.unanswered.length > 5 ? [`  - and ${run.unanswered.length - 5} more, in the report`] : []));
  if (run.whoseUnknown) lines.unshift(WHOSE_NOT_SAID);
  if (run.kept) lines.unshift(sayKept(run.kept));
  if (run.gone) lines.unshift(sayGone(run.gone));
  if (run.warnings?.length) lines.unshift(`Firebase warns about your rules: ${run.warnings.slice(0, 5).join("; ")}.`);
  // For an API this is a detail. In rules it can mean the rule never works, or that Sentinly missed what it asks for.
  if (run.partly?.length && run.tries?.some((t) => t.op)) lines.push(`Nobody got through on ${run.partly.length} ${run.partly.length === 1 ? "action" : "actions"} your rules allow somebody. The report says which, so look at ${run.partly.length === 1 ? "it" : "those"} yourself.`);
  const limited = run.tries?.filter((t) => t.result === "skipped" && t.status === 429).length ?? 0;
  if (limited) lines.push(`Your app limits how often it can be asked. It answered ${limited} of ${run.tries!.length} tries with "too many requests", so those weren't tested.`);
  const roles = run.rolesNotTried ?? [];
  if (roles.length) lines.push(`Nothing was tried as ${roles.join(" or ")}. Your code names ${roles.length === 1 ? "that kind" : "those kinds"} of user, but Sentinly couldn't make one to test with, so what only ${roles.length === 1 ? "it" : "they"} can reach wasn't tested.`);
  const them = (list: string[]) => (list.length === 1 ? "it" : "them");
  const some = (list: string[]) => `${list.slice(0, 5).join(", ")}${list.length > 5 ? ` and ${list.length - 5} more` : ""}`;
  if (run.refused?.length) lines.push(`Your app tried to reach ${some(run.refused)}. The copy isn't allowed to, so whatever needs ${them(run.refused)} wasn't really tested.`);
  if (run.blocked?.length) lines.push(`Your app tried to use ${some(run.blocked)}, outside the copy. It was stopped, so whatever needs ${them(run.blocked)} wasn't really tested.`);
  if (run.unwatched?.length) lines.push(`Your app also ran ${some(run.unwatched)}. Sentinly only watches Node.js code, so it can't say what ${them(run.unwatched)} did.`);
  return lines;
}

/** Nobody sees what the copy prints, so an error about a request it didn't answer brings the end of that. */
export function withWhatItPrinted(err: unknown, copy: Pick<Copy, "output">): void {
  if (err instanceof RequestError) err.printed ??= redact(whatFailed(copy.output()));
}

export async function withCopy<T>(loaded: LoadedConfig, log: (line: string) => void, run: (copy?: Copy) => Promise<T>): Promise<T> {
  const start = loaded.config.start;
  if (!start || loaded.copy) return run();
  checkStart(loaded.dir, start);
  const files = makeCopy(loaded.dir);
  const url = loaded.config.app.url;
  let copy: Copy | undefined;
  try {
    log("Starting a throwaway copy of your app, on an empty database");
    const settings = start.settings === "stand-in" ? settingsFor(writeSettings(loaded.dir, files.dir, [start.folder])) : {};
    copy = await startCopy(files, { ...start, env: { ...settings, ...start.env, ...firstAdminSettings(loaded) } });
    const at = new URL(url);
    loaded.config.app.url = `${copy.origin}${at.pathname.replace(/\/+$/, "")}`;
    loaded.urlInFile = url;
    loaded.copy = { dir: copy.dir, databases: copy.databases, printed: copy.printed };
    const result = await run(copy);
    if (copy.problem()) throw new UnguardedError(copy.problem());
    return result;
  } catch (err) {
    // The run's own error would only be that the app stopped answering.
    if (copy?.problem() && !(err instanceof UnguardedError)) throw new UnguardedError(copy.problem());
    if (copy) withWhatItPrinted(err, copy);
    throw err;
  } finally {
    // The lock and the report name the address in the file, never the copy's passing one.
    loaded.config.app.url = url;
    delete loaded.copy;
    const refused = copy?.refused() ?? [];
    loaded.blocked = copy?.blocked() ?? [];
    loaded.unwatched = copy?.unwatched() ?? [];
    await copy?.stop();
    files.remove();
    loaded.refused = refused;
    if (refused.length) log(`The copy tried to reach ${refused.length === 1 ? "another service" : `${refused.length} other services`}, and was stopped: ${refused.join(", ")}`);
  }
}
