// One finding per action and cause, however many tries showed it.
import { NO_EFFECT, showedNothing, type LockEntry } from "../lock/entries.js";
import { TOO_DEEP } from "../run/answers.js";
import { oneFix } from "../firebase/instead.js";
import { hint } from "./hints.js";

/** What's wrong, without which spelling, record or field showed it. */
function causeOf(e: LockEntry): string {
  // A security rule is one thing to fix, whatever it lets through, and two may be on one line. Raising oneself with it is another.
  if (e.rule) return `rule|${e.verdict === "wrong" ? "wrong" : e.colour}|${e.rule.file}|${e.rule.line}|${e.rule.match}|${e.rule.allow}|${e.pass === "main" ? "" : e.pass}`;
  // A broken token or open CORS touches every action: one finding for the whole app.
  if (e.colour === "red" || e.verdict === "wrong") {
    if (e.pass.startsWith("broken_token")) return `app|${e.pass}`;
    if (e.why.startsWith("any website")) return "app|cors";
  }
  const about = `${e.verdict === "wrong" ? "wrong" : e.colour}|${e.action}`;
  // Different spellings that need the same fix are the same hole.
  if (e.pass.startsWith("variant:")) return `${about}|variant|${hint(e)}`;
  if (e.pass.startsWith("broken_token")) return `${about}|token`;
  return `${about}|${e.why.split("; ")[0]!.replace(/:.*$/, "")}`;
}

/** Entries that show the same thing, in the order they came. */
export function groupFindings(entries: LockEntry[]): LockEntry[][] {
  const groups = new Map<string, LockEntry[]>();
  for (const e of entries) groups.set(causeOf(e), [...(groups.get(causeOf(e)) ?? []), e]);
  return [...groups.values()];
}

/** The first entry of a finding, with the fields of all of them: what its sentence and its fix are about. */
export function together(list: LockEntry[]): LockEntry {
  const all = (key: "stuck" | "exposed") => [...new Set(list.flatMap((e) => e[key] ?? []))].sort();
  const [stuck, exposed] = [all("stuck"), all("exposed")];
  const rule = list[0]!.rule && { ...list[0]!.rule, fix: oneFix(list[0]!.rule.allow, list.flatMap((e) => e.rule?.fix ?? [])) };
  return { ...list[0]!, ...(rule ? { rule } : {}), ...(stuck.length ? { stuck } : {}), ...(exposed.length ? { exposed } : {}) };
}

/** Writes nobody could judge, since a fresh record had nothing for them to change: one entry per action. */
export function withoutEffect(entries: LockEntry[]): LockEntry[] {
  return [...new Map(entries.filter((e) => e.why === NO_EFFECT).map((e) => [e.action, e])).values()];
}

/** Reads that were empty for the record's owner too, so nobody can say who's kept out of them: one entry per action. */
export function withNothingShown(entries: LockEntry[]): LockEntry[] {
  return [...new Map(entries.filter(showedNothing).map((e) => [e.action, e])).values()];
}

/** Actions that answered with JSON too deep to read: one entry per action. A write that was seen to work when the record was read back isn't one. */
export function withTooDeep(entries: LockEntry[]): LockEntry[] {
  return [...new Map(entries.filter((e) => e.pass === "main" && e.result === "unclear" && e.notes?.includes(TOO_DEEP)).map((e) => [e.action, e])).values()];
}

/** Said about both after a run. Without the deep ones where those are named already. */
export function sayNothingShown(entries: LockEntry[], withDeep = true): string[] {
  const deep = withDeep ? withTooDeep(entries).map((e) => e.action) : [];
  const unread = deep.length ? [`Sentinly is unsure about ${deep.slice(0, 5).join(", ")}${deep.length > 5 ? ` and ${deep.length - 5} more` : ""}: the JSON in ${deep.length === 1 ? "its answer" : "their answers"} is nested too deep to read. Everything else was tried.`] : [];
  const list = withNothingShown(entries).map((e) => e.action);
  if (!list.length) return unread;
  return [...unread, `${list.slice(0, 5).join(", ")}${list.length > 5 ? ` and ${list.length - 5} more` : ""} had nothing in ${list.length === 1 ? "it" : "them"} on a new record, not even for its owner, so who else can read ${list.length === 1 ? "it" : "them"} wasn't checked.`];
}
