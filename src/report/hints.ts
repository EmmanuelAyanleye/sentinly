// Plain sentences and suggested fixes for findings, from templates. No AI.
import { splitAction } from "../auth/template.js";
import { frameworkHint } from "../helpers/hints.js";
import type { LockEntry } from "../lock/entries.js";

function single(w: string): string {
  const word = w.replace(/[-_]/g, " ");
  if (/sses$/.test(word)) return word.slice(0, -2);
  if (/ies$/.test(word)) return `${word.slice(0, -3)}y`;
  return /[^s]s$/.test(word) ? word.slice(0, -1) : word;
}

/** What an action is about: the record ("booking", "comment") and any word after it ("invoice", "cancel"). */
export function partsOf(action: string): { noun: string; tail: string } {
  const { path } = splitAction(action);
  const segs = path.split("?")[0]!.split("/").filter(Boolean);
  const lastParam = segs.map((s) => s.startsWith("{")).lastIndexOf(true);
  let at = lastParam - 1;
  while (at > 0 && /^by[-_]/.test(segs[at]!)) at--;
  const noun = at >= 0 && lastParam > 0 ? segs[at]! : (segs.filter((s) => s !== "api" && !/^v\d+$/.test(s)).at(-1) ?? "record");
  const tail = lastParam > 0 ? segs.slice(lastParam + 1).filter((s) => !s.startsWith("{")).map((w) => w.replace(/[-_]/g, " ")).join(" ") : "";
  return { noun: single(noun), tail };
}

/** "booking", "comment", "booking invoice". */
export function thingOf(action: string): string {
  const { noun, tail } = partsOf(action);
  return tail ? `${noun} ${tail}` : noun;
}

const VERB: Record<string, string> = { GET: "read", HEAD: "read", POST: "used", PUT: "replaced", PATCH: "edited", DELETE: "deleted" };

/** a or an, by sound: an admin, but a user. */
export const article = (word: string) => (/^[aeiou]/i.test(word) && !/^(us|uni|eu|one)/i.test(word) ? "an" : "a");
const role = (r: string) => r.replace(/_/g, " ");

/** Whose record, around the thing: ["a customer's", " in another organisation"]. */
function whose(e: LockEntry): [string, string] {
  if (e.target === "own") return ["their own", ""];
  if (e.target === "mixed") return ["another account's", " (through their own parent record)"];
  if (e.target === "seen") return ["an account's", " (its id was seen in an answer)"];
  const m = /^other(_tenant)?(?::(.+))?$/.exec(e.target);
  if (!m) return ["a", ""];
  const r = role(m[2] ?? e.role);
  return [`${article(r)} ${r}'s`, m[1] ? " in another organisation" : ""];
}

/** "customer 2", or "8 other accounts" when there are many. */
function dataOf(leaks: string[]): string {
  return leaks.length > 3 ? `${leaks.length} other accounts` : leaks.join(", ");
}

/** One plain sentence about what an entry shows. */
export function sentence(e: LockEntry): string {
  const who = e.role === "anonymous" ? "Someone signed out" : e.role === "broken_token" ? "A request with a tampered sign-in" : `${article(role(e.role))[0]!.toUpperCase()}${article(role(e.role)).slice(1)} ${role(e.role)}`;
  const { method } = splitAction(e.action);
  const how =
    e.pass === "main"
      ? ""
      : e.pass.startsWith("variant:")
        ? ` by spelling the request differently (${e.pass.slice(8).replace(/_/g, " ")})`
        : e.pass === "extra_fields"
          ? ` and made extra fields stick (${(e.stuck ?? []).join(", ")})`
          : e.pass === "param_swap"
            ? " by swapping in another account's values"
            : e.pass === "file_link"
              ? " by opening a file link"
              : "";
  // An action with no record in it: name the request itself.
  if (e.target === "none" || !/\{[^}]+\}/.test(e.action)) {
    const data = e.leaks.length ? ` and got back data of ${dataOf(e.leaks)}` : "";
    return `${who} sent ${e.action}${how}${data}.`;
  }
  const leak = e.leaks.length ? `, and got back data of ${dataOf(e.leaks)}` : "";
  const { noun, tail } = partsOf(e.action);
  const [owner, where] = whose(e);
  // A read names what it read ("booking invoice"); a write after the record says what it did ("cancel").
  if (tail && method !== "GET" && method !== "HEAD") return `${who} used "${tail}" on ${owner} ${noun}${where}${how}${leak}.`;
  return `${who} ${VERB[method] ?? "used"} ${owner} ${thingOf(e.action)}${where}${how}${leak}.`;
}

/** A suggested fix for the first reason the entry is red or yellow. */
export function hint(e: LockEntry, framework?: string): string {
  for (const reason of e.why.split("; ")) {
    const found = frameworkHint(framework, e, reason) ?? hintFor(e, reason);
    if (found) return found;
  }
  return "";
}

/** The fix for one reason. A variant, broken token or stuck field decides it whatever the reason. */
function hintFor(e: LockEntry, why: string): string {
  if (e.pass.startsWith("variant:")) {
    const v = e.pass.slice(8);
    if (/override|x_http_method/.test(v)) return "Switch the method from X-HTTP-Method-Override before any permission check runs, or check again inside the route itself.";
    if (/letter_case|double_slash|trailing_slash|encoded/.test(v)) return "Check permissions on the route itself, or normalise the path (letter case, slashes, encoding) before any path-based check.";
    if (/leading_zero|id_list/.test(v)) return "Parse the id into a number first, then look the record up and check its owner. Never compare ids as typed.";
    if (v === "head") return "Give HEAD the same permission check as GET.";
  }
  if (e.pass.startsWith("broken_token")) return "Accept only tokens signed with your own algorithm and key; check the signature and expiry on every request, and read the role from the database, not the token.";
  if ((e.stuck ?? []).length) return "List the fields each create and edit may set, and ignore the rest. Never take role, owner, organisation or plan from the request body.";
  if (/changed the record/.test(why)) return "Check who may change the record before you write it, not after.";
  if (/credentials/.test(why)) return "List your own origins in the CORS settings. Never echo back any Origin with credentials allowed.";
  if (/only .* may use it/.test(why)) return "Check the caller's role or plan inside this action before doing anything.";
  if (/another organisation/.test(why)) return "Scope every lookup to the signed-in user's organisation (for example WHERE org_id = ?), for staff and admins too.";
  if (/signed out can write/.test(why)) return "Require sign-in on this action.";
  if (/another account's record/.test(why)) return "Load the record, then compare its owner with the signed-in user, and answer 404 when they differ, unless the role may act on others' records.";
  if (/data back/.test(why)) return "Return only the caller's own records here, and never put another account's data in headers, errors or totals.";
  if (/flaky/.test(why)) return "This happened once and not again: look for checks that depend on timing or on earlier requests.";
  if (/private field/.test(why)) return "Leave fields like password hashes, tokens and secrets out of every answer, even the owner's own.";
  if (/chatty error/.test(why)) return "Log the details and answer with a short, generic error.";
  if (/exists differs/.test(why)) return "Answer the same way (usually 404) for someone else's record and for one that doesn't exist.";
  if (/cacheable/.test(why)) return "Send Cache-Control: no-store (or private) on answers with private data.";
  if (/counts others/.test(why)) return "Count only the records the caller may see.";
  if (/guessable ids/.test(why)) return "Use random ids (like UUIDs) so one hole doesn't expose every record.";
  if (/unclear/.test(why)) return "Look at this by hand: the answer and what actually happened don't agree.";
  if (/needs review/.test(why)) return "Set can_access_others in sentinly.yml so Sentinly knows which roles may act on others' records.";
  if (/server error/.test(why)) return "Find out what fails here; a crash can hide or cause a permission problem.";
  return "";
}
