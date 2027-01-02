// Plain sentences and suggested fixes for findings, from templates. No AI.
import { splitAction } from "../auth/template.js";
import { frameworkHint } from "../helpers/hints.js";
import { sayWhen, type LockEntry } from "../lock/entries.js";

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

/** "a", "a and b", "a, b and c". */
export const listed = (all: string[]): string => (all.length < 2 ? (all[0] ?? "") : `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`);

/** The fields of other accounts' data that not everyone may see, by their own names. */
function closedFields(e: LockEntry, of?: string): string[] {
  const fields = (e.theirs ?? []).filter((f) => !f.public && (of === undefined || f.of === of)).map((f) => f.field);
  // Somewhere in a page or a text: there's no field to name.
  const names = fields.map((f) => f.split(".").filter((p) => !/^\{\w+\}$/.test(p)).at(-1) ?? "");
  return names.includes("") ? [] : [...new Set(names)];
}

/** "customer 2's email and phone", "data of customer 2", or "data of 8 other accounts" when there are many. */
function dataOf(e: LockEntry): string {
  if (e.leaks.length > 3) return `data of ${e.leaks.length} other accounts`;
  const fields = e.leaks.map((of) => closedFields(e, of));
  if (!fields.length || fields.some((f) => !f.length || f.length > 4)) return `data of ${e.leaks.join(", ")}`;
  // Some of what came back is public, so say why the rest matters.
  const mixed = e.theirs!.some((f) => f.public) ? `, which ${fields.flat().length > 1 ? "aren't" : "isn't"} public` : "";
  return `${listed(e.leaks.map((of, i) => `${of}'s ${listed(fields[i]!)}`))}${mixed}`;
}

const DOES = { get: "read", list: "read", create: "add", update: "change", delete: "delete" } as const;
const plural = (word: string) => (/[^aeiou]y$/.test(word) ? `${word.slice(0, -1)}ies` : /(s|x|ch|sh)$/.test(word) ? `${word}es` : `${word}s`);

/** What a rule's records are called: the last collection in the path. People have records, they aren't ones. */
const ruleNoun = (action: string): string => {
  const parts = splitAction(action).path.split("/").filter(Boolean);
  // One document by its own id: settings/global.
  if (parts.length % 2 === 0 && !parts.at(-1)!.startsWith("{")) return `${parts.slice(-2).join("/")} document`;
  const names = parts.filter((s) => !s.startsWith("{"));
  return single(names.at(-1) ?? "record").replace(/^people$/, "person").replace(/^(user|person|member|account)$/, "$1 record");
};

/** "any setting and the settings/stripe document" */
const unownedThings = (nouns: string[]): string => {
  const one = nouns.filter((n) => n.endsWith(" document"));
  const kinds = nouns.filter((n) => !one.includes(n));
  return [...(kinds.length ? [`any ${kinds.join(" or ")}`] : []), ...(one.length ? [`the ${one.join(" or ")}`] : [])].join(" and ");
};

/**
 * What one security rule lets people do, from every entry that shows it. A single entry names whose
 * record it was; several say it once for all of them.
 */
export function ruleSentence(list: LockEntry[]): string {
  const e = list[0]!;
  const signedOut = list.some((x) => x.role === "anonymous");
  const through = e.result === "allowed";
  const many = new Set(list.map((x) => `${x.role} ${x.op} ${x.target} ${ruleNoun(x.action)}`)).size > 1;
  const names = [...new Set(list.map((x) => x.role).filter((r) => r !== "anonymous"))].map(role);
  const who = signedOut ? (names.length || many ? "Anyone, even signed out," : "Someone signed out") : `${article(names[0]!).replace(/^a/, "A")} ${names.length < 3 ? names.join(" or ") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`}`;
  const can = through ? "can" : "can't";
  const wild = /\/\{collection\}/.test(e.action);
  const nouns = [...new Set(list.map((x) => (/\/\{collection\}/.test(x.action) ? "" : ruleNoun(x.action))))].filter(Boolean);
  // Some of them somebody's, and some nobody's.
  const mixed = list.some((x) => x.unowned) && list.some((x) => !x.unowned);
  const one = wild ? "record" : nouns[0]!;
  const when = e.pass.startsWith("when:") ? ` when ${sayWhen(e.pass.slice(5))}` : "";

  if (e.pass.startsWith("new_role:")) {
    const kind = role(e.pass.slice(9));
    return `${who} ${can} make themselves ${article(kind)} ${kind}${e.stuck?.length && through && !e.stuck.includes(e.pass.slice(9)) ? `: they may write ${listed(e.stuck)} in ${e.unowned ? `the ${one.replace(/ (record|document)$/, "")} document that says who ${article(kind)} ${kind} is` : `their own ${one.replace(/ (record|document)$/, "")} record`}` : `, by adding ${article(one)} ${one} record for themselves`}.`;
  }
  if (e.pass.startsWith("moves:")) return `${who} ${can} move themselves into somebody else's group: they may write ${listed(e.stuck?.length ? e.stuck : [e.pass.slice(6)])} in their own ${one.replace(/ record$/, "")} record.`;
  if (e.pass === "joins") return `${who} ${can} let themselves into somebody else's ${e.stuck?.[0] ?? "record"}, by adding ${article(one)} ${one.replace(/ record$/, "")} record for themselves.`;
  if (e.pass.startsWith("takes")) return `${who} ${can} make somebody else's ${one} their own${e.stuck?.length ? `, by putting themselves in ${listed(e.stuck)}` : ""}.`;
  if (e.pass === "removes") return `${who} ${can} delete ${listed(e.stuck!)} from their own ${one}, though your rules won't let them change ${e.stuck!.length > 1 ? "any of those" : "it"}.`;
  if (e.pass === "sets") return `${who} ${can} choose ${listed(e.stuck!)} when they add their own ${one}, though your rules won't let them change ${e.stuck!.length > 1 ? "those" : "it"} later, and your app never sends ${e.stuck!.length > 1 ? "them" : "it"}.`;
  if (e.pass === "extras") return `${who} ${can} put fields your rules don't name in ${e.unowned ? `${article(one)} ${one} they add` : `their own ${one}`}, even a list with somebody else's ID in it.`;
  if (e.pass === "half") return `${who} ${can} add ${article(one)} ${one} without ${listed(e.stuck!)}. Backend code that reads it may fail.`;
  // With a function of the project's own, which read what they added.
  const fn = e.pass.slice(e.pass.indexOf(":") + 1);
  if (e.pass.startsWith("fakes:")) return `${who} ${can} make ${fn} write in somebody else's name, by putting ${listed(e.stuck!)} in ${article(one)} ${one} they add.`;
  if (e.pass.startsWith("stops:")) return `${who} ${can} stop ${fn} for everyone, by adding ${article(one)} ${one} without ${listed(e.stuck!)}.`;
  if (e.pass.startsWith("breaks:")) return `${who} ${can} stop ${fn} for everyone, by adding ${article(one)} ${one} with nothing it can use in ${listed(e.stuck!)}.`;
  if (e.pass === "new_owner") return `${who} ${can} give their own ${one} to somebody else${e.stuck?.length ? `, by changing ${listed(e.stuck)}` : ""}.`;

  const verbs = [...new Set(list.map((x) => DOES[x.op!]))];
  const owned = !e.unowned;
  if (many || wild) {
    const [adds, rest] = [verbs.includes("add"), verbs.filter((v) => v !== "add")];
    const things = wild ? "anything, in any collection" : nouns.length > 3 ? `anything in ${nouns.slice(0, 3).map(plural).join(", ")} and ${nouns.length - 3} more collections` : mixed ? `anything in ${listed(nouns.map(plural))}` : owned ? `other people's ${listed(nouns.map(plural))}` : unownedThings(nouns);
    if (!adds || wild || !owned || mixed || nouns.length > 3) return `${who} ${can} ${listed(verbs)} ${things}${when}.`;
    const own = `add ${listed(nouns.map(plural))} in other people's names`;
    return `${who} ${can} ${rest.length ? `${listed(rest)} ${things}, and ${own}` : own}${when}.`;
  }
  const [owner] = whose(e);
  if (e.op === "create") return `${who} ${can} add ${e.target === "own" && owned ? "their own" : article(one)} ${one}${owned && e.target.startsWith("other") ? ` in ${owner.replace(/^a /, e.target === "other" ? "another " : "a ")} name` : ""}${when}.`;
  const what = !owned ? `${one.endsWith(" document") ? "the" : "any"} ${one}` : e.op === "list" ? `${owner.replace(/^a /, e.target === "other" ? "another " : "a ")} ${plural(one)}` : `${owner.replace(/^a /, e.target === "other" ? "another " : "a ")} ${one}`;
  return `${who} ${can} ${DOES[e.op!]} ${what}${when}.`;
}

/** "firestore.rules line 24". */
export const ruleAt = (e: LockEntry): string => (e.rule ? `${e.rule.file} line ${e.rule.line}` : "");

/** One plain sentence about what an entry shows. */
export function sentence(e: LockEntry): string {
  if (e.op) return ruleSentence([e]);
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
    const data = e.leaks.length ? ` and got back ${dataOf(e)}` : "";
    return `${who} sent ${e.action}${how}${data}.`;
  }
  const leak = e.leaks.length ? `, and got back ${dataOf(e)}` : "";
  const { noun, tail } = partsOf(e.action);
  const [owner, where] = whose(e);
  // A read names what it read ("booking invoice"); a write after the record says what it did ("cancel").
  if (tail && method !== "GET" && method !== "HEAD") return `${who} used "${tail}" on ${owner} ${noun}${where}${how}${leak}.`;
  return `${who} ${VERB[method] ?? "used"} ${owner} ${thingOf(e.action)}${where}${how}${leak}.`;
}

/** A suggested fix for the first reason the entry is red or yellow. */
export function hint(e: LockEntry, framework?: string): string {
  if (e.op) return e.rule?.fix ?? "";
  for (const reason of e.why.split("; ")) {
    const found = frameworkHint(framework, e, reason) ?? hintFor(e, reason);
    if (found) return found;
  }
  return "";
}

/** Names each private field that came back, and why this caller shouldn't have it. */
function privateHint(e: LockEntry): string {
  const passwords = (e.exposed ?? []).filter(isPassword);
  const keys = (e.exposed ?? []).filter((f) => !isPassword(f));
  const out: string[] = [];
  if (passwords.length) out.push(`Leave ${listed(passwords)} out of what ${e.action} answers. Nobody needs it, not even the account's owner, and whoever gets hold of it can try to work out the password.`);
  if (keys.length) out.push(`Leave ${listed(keys)} out of what ${e.action} answers here. ${keys.length > 1 ? "They aren't" : "It isn't"} for a record this caller made, and whoever has ${keys.length > 1 ? "them" : "it"} may be able to act as the one ${keys.length > 1 ? "they were" : "it was"} made for.`);
  return out.join(" ") || `Open what ${e.action} answers, find the private field, and leave it out.`;
}
/** hash alone is what apps call a stored password's. */
const isPassword = (field: string) => /passw(or)?d|passphrase|pwd|^hash$/i.test(field);

/** What was read around a write that changed nothing, in a sentence. */
export function checkedText(e: LockEntry): string {
  if (!e.checked) return "";
  const { read, fields } = e.checked;
  const shown = fields.length > 8 ? `${fields.slice(0, 8).join(", ")} and ${fields.length - 8} more` : listed(fields);
  return `Sentinly read ${read} as the record's owner before and after, and compared ${shown || "the whole answer"}. Nothing was different${e.noEffect ? ", for the owner's own request either" : ""}.`;
}

/** What it takes to see a write do something. */
function setupFor(e: LockEntry): string {
  const { noun } = partsOf(e.action);
  const { read = "the read", unseen = [], children = [] } = e.checked ?? {};
  if (unseen.length) return `To check it, ${read} has to show ${listed(unseen)}, which this action sets. Then Sentinly can see whether it changed.`;
  const start = `a ${noun} this would change: ${children.length ? `one with ${listed(children.map((c) => `${article(single(c))} ${single(c)}`))} under it, or ` : "one "}in another state than a new one`;
  return `To check it, it needs ${start}. Set the body for new ones under resources in sentinly.yml so they start that way, or try this one by hand.`;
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
  if ((e.stuck ?? []).length) return `Never take ${listed(e.stuck!)} from the request body in ${e.action}: whoever sends it decides its value. List the fields this action may set, and ignore the rest.`;
  if (/changed the record/.test(why)) return "Check who may change the record before you write it, not after.";
  if (/credentials/.test(why)) return "List your own origins in the CORS settings. Never echo back any Origin with credentials allowed.";
  if (/only .* may use it/.test(why)) return "Check the caller's role or plan inside this action before doing anything.";
  if (/another organisation/.test(why)) return "Scope every lookup to the signed-in user's organisation (for example WHERE org_id = ?), for staff and admins too.";
  if (/signed out can write/.test(why)) return "Require sign-in on this action.";
  if (/did nothing Sentinly could see/.test(why)) return "If it only says that the app is up, leave it. If it does anything else, require sign-in.";
  if (/another account's record/.test(why)) return "Load the record, then compare its owner with the signed-in user, and answer 404 when they differ, unless the role may act on others' records.";
  if (/data back/.test(why)) {
    const fields = closedFields(e);
    if (!fields.length) return "Return only the caller's own records here.";
    return `Leave ${listed(fields)} out of what ${e.action} answers, unless it's the caller's own: here ${fields.length > 1 ? "they were" : "it was"} ${e.leaks.length > 3 ? "other accounts'" : `${listed(e.leaks)}'s`}.`;
  }
  if (/flaky/.test(why)) return "This happened once and not again: look for checks that depend on timing or on earlier requests.";
  if (/private field/.test(why)) return privateHint(e);
  if (/chatty error/.test(why)) return "Log the details and answer with a short, generic error.";
  if (/exists differs/.test(why)) return "Answer the same way (usually 404) for someone else's record and for one that doesn't exist.";
  if (/cacheable/.test(why)) return "Send Cache-Control: no-store (or private) on answers with private data.";
  if (/counts others/.test(why)) return "Count only the records the caller may see.";
  if (/guessable ids/.test(why)) return "Use random ids (like UUIDs) so one hole doesn't expose every record.";
  if (/nothing changed/.test(why)) return "Answer with a refusal (403 or 404) when the caller may not do this. If they may, check why it said yes and did nothing.";
  if (/unclear/.test(why)) return "Look at this by hand: the answer and what actually happened don't agree.";
  if (/no effect to check/.test(why)) return setupFor(e);
  if (/needs review/.test(why)) return "Set can_access_others in sentinly.yml so Sentinly knows which roles may act on others' records.";
  if (/no answer/.test(why)) return "Look at what the app does with this request, and why it never answers. Until it does, nobody can tell whether it would refuse the wrong user.";
  if (/server error/.test(why)) return "Find out what fails here; a crash can hide or cause a permission problem.";
  return "";
}
