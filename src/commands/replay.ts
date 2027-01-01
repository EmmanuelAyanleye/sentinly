// `sentinly replay <id>`: send the request behind one entry again and show the
// answer. The test accounts and records from the run that found it are gone
// (reset or clean-up), so replay makes them again and runs just that action as
// just that role, then reports whether the result is the same.
import { loadConfig } from "../config/load.js";
import { entryId, type LockEntry } from "../lock/entries.js";
import { lockPath, readLock } from "../lock/file.js";
import { sentence } from "../report/hints.js";
import type { Try } from "../run/results.js";
import { redact } from "../secrets.js";
import { runAndBuild, type RunOptionsBase } from "./check.js";
import { ME } from "../version.js";

export class ReplayError extends Error {}

export interface ReplayOutcome {
  entry: LockEntry;
  /** The same entry from this replay, if the run made it. */
  now?: LockEntry;
  request?: Try["request"];
  status?: number;
  answer?: string;
  reproduced: boolean;
  curl?: string;
  /** For a write behind a CSRF guard: how to get the token the curl line needs. */
  csrf?: string;
  /** Why there's no curl line, when there isn't one. */
  noCurl?: string;
  url: string;
}

function passOf(t: Try): string {
  if (t.pass !== "broken_token") return t.pass;
  const m = /\(([^)]+)\)/.exec(t.caller);
  return m ? `broken_token:${m[1]}` : t.pass;
}

const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

export async function runReplay(id: string, options: RunOptionsBase = {}): Promise<ReplayOutcome> {
  const loaded = loadConfig(options.configPath, options.cwd, options.env);
  const lock = readLock(lockPath(loaded.dir));
  const entry = lock?.entries.find((e) => e.id === id);
  if (!entry) throw new ReplayError(`No entry with id ${id} in sentinly/sentinly.lock.`);
  // A file link only exists once another action's answer has carried it, so its replay runs
  // everything. Every other entry runs just its own action, as just its own role.
  const scope = entry.pass === "file_link" ? {} : { roles: [entry.role], actions: [entry.action] };
  const { result, entries } = await runAndBuild(loaded, { ...options, scope, keepAnswers: true, save: false, ...(lock ? { old: lock } : {}) });
  const now = entries.find((e) => e.id === entry.id);
  const t = result.tries.find((x) => entryId(x.action, x.role, x.target, passOf(x)) === entry.id && x.result === now?.result) ??
    result.tries.find((x) => entryId(x.action, x.role, x.target, passOf(x)) === entry.id);
  const rules = loaded.config.framework === "firebase";
  const url = rules ? "" : loaded.config.app.url.replace(/\/+$/, "");
  let curl: string | undefined;
  let noCurl: string | undefined;
  let csrf: string | undefined;
  if (t && rules) {
    noCurl = "It ran in Firebase's local emulator, which is stopped now, so there's no curl line to run.";
  } else if (t && loaded.config.start) {
    noCurl = "It ran on Sentinly's own copy of the app, which is gone now, so there's no curl line to run against yours.";
  } else if (t && entry.role === "broken_token") {
    // The tampered sign-in is the whole finding, and printing it would print a token made from a real one.
    noCurl = `Only ${ME} replay can send a tampered sign-in, so there's no curl line for this one.`;
  } else if (t) {
    // HEAD has no body to wait for: -I, not -X HEAD.
    const parts = [t.request.method === "HEAD" ? `curl -I ${quote(url + t.request.path)}` : `curl -i -X ${t.request.method} ${quote(url + t.request.path)}`];
    if (entry.role !== "anonymous") parts.push(`-H "$SENTINLY_AUTH"`);
    // What made it get through, like X-HTTP-Method-Override: DELETE.
    for (const [k, v] of Object.entries(t.request.headers ?? {})) parts.push(`-H ${quote(`${k}: ${v}`)}`);
    if (t.request.body !== undefined) parts.push(`-H 'Content-Type: application/json' --data ${quote(JSON.stringify(t.request.body))}`);
    const guard = loaded.config.auth.csrf;
    if (guard && !["GET", "HEAD", "OPTIONS"].includes(t.request.method)) {
      parts.push(`-H "$SENTINLY_CSRF"`);
      csrf = !guard.from ? `This write needs the same made-up value in two places: put "${guard.header}: <anything>" in SENTINLY_CSRF, and "${guard.cookie}=<the same>" with the cookies you send.` : `This write needs a CSRF token: get one from ${guard.from} (${guard.field !== undefined ? `its "${guard.field}" field` : `its "${guard.cookie}" cookie`}), send that call's cookies too, and put "${guard.header}: <token>" in SENTINLY_CSRF.`;
    }
    curl = parts.join(" ");
  }
  return {
    entry,
    ...(now ? { now } : {}),
    ...(t ? { request: t.request } : {}),
    ...(t?.status !== undefined ? { status: t.status } : {}),
    ...(t?.answer !== undefined ? { answer: redact(t.answer) } : {}),
    reproduced: Boolean(now && now.result === entry.result && now.colour === entry.colour),
    ...(curl ? { curl } : {}),
    ...(csrf ? { csrf } : {}),
    ...(noCurl ? { noCurl } : {}),
    url,
  };
}

export function formatReplay(o: ReplayOutcome): string {
  const lines = [`${o.entry.id}: ${sentence(o.entry)}`, `In the lock: ${o.entry.result}${o.entry.status !== undefined ? ` (${o.entry.status})` : ""}, ${o.entry.colour}: ${o.entry.why}`];
  if (!o.request) {
    lines.push("", `This replay didn't make that request. The record or account it needs may be missing; run ${ME} doctor.`);
    return lines.join("\n");
  }
  lines.push("", "Request:", `  ${o.request.method} ${o.url}${o.request.path}`);
  for (const [k, v] of Object.entries(o.request.headers ?? {})) lines.push(`  ${k}: ${v}`);
  if (o.request.body !== undefined) lines.push(`  ${JSON.stringify(o.request.body)}`);
  lines.push("", `Answer: ${o.status ?? "none"}${o.now ? ` (${o.now.result})` : ""}`);
  if (o.answer) lines.push(...o.answer.slice(0, 1500).split("\n").map((l) => `  ${l}`));
  lines.push(
    "",
    o.reproduced ? `Reproduced: ${o.now!.result}, ${o.now!.colour}, as in the lock.` : `Not reproduced: now ${o.now ? `${o.now.result}, ${o.now.colour}` : "not made"}.`,
  );
  if (o.curl) {
    lines.push("", "As curl (sign in as the role yourself and put its header in SENTINLY_AUTH; Sentinly never prints one):", `  ${o.curl}`);
    if (o.csrf) lines.push(o.csrf);
  }
  if (o.noCurl) lines.push("", o.noCurl);
  return lines.join("\n");
}
