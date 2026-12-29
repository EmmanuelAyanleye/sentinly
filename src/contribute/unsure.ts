// What a run can't vouch for. Finding nothing in what couldn't be tried isn't the same as finding it clean.
import type { RunResult } from "../run/engine.js";
import type { Finding } from "./prove.js";

export interface Untried {
  action: string;
  why: string;
}

/** Left out on purpose, in every app: there's nothing in these to be unsure about. */
const ROUTINE = /^(Sentinly's own |would sign the test account out)/;
/** What to write in a sentinly.yml, which is no use for somebody else's project. */
const withoutAdvice = (reason: string): string => reason.split(/(?<=\.)\s+/).filter((s) => !/actions\.|sentinly\.yml|\bdoctor\b|\bresources\b|\breset\b/.test(s)).join(" ").replace(/\.$/, "") || "it couldn't be tried";

/** Actions nobody got to use: not tried at all, or the app turned down every request, the owner's own too. */
export function untriedIn(result: Pick<RunResult, "skipped" | "tries">): Untried[] {
  const out = new Map(result.skipped.filter((s) => !ROUTINE.test(s.reason)).map((s) => [s.action, withoutAdvice(s.reason)]));
  const own = new Map<string, Array<RunResult["tries"][number]>>();
  for (const t of result.tries) {
    // Rules have no wrong bodies: whatever they refuse, they refuse.
    if (t.op || t.pass !== "main" || !["own", "none"].includes(t.target) || ["anonymous", "broken_token"].includes(t.role)) continue;
    own.set(t.action, [...(own.get(t.action) ?? []), t]);
  }
  for (const [action, tries] of own) {
    if (!tries.every((t) => t.result === "rejected" || t.result === "error") || result.tries.some((t) => t.action === action && t.result === "allowed")) continue;
    out.set(action, `the app answered ${[...new Set(tries.map((t) => t.status))].join(" and ")} to everyone, also for their own, so Sentinly may not know what it expects`);
  }
  return [...out].map(([action, why]) => ({ action, why })).sort((a, b) => (a.action < b.action ? -1 : 1));
}

/** Things the rules let through where only the code that reads the record can say if that's a hole. */
export const isUnsure = (f: Pick<Finding, "entries">): boolean => f.entries.some((e) => /(^|; )unsure: /.test(e.why));
