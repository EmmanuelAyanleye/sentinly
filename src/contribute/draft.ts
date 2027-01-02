// The report itself, from templates: what's wrong, how to see it, the proof, why it matters and what to
// change. Only says what a test showed. The developer reads it, changes it and sends it: never Sentinly.
import { splitAction } from "../auth/template.js";
import type { LockEntry } from "../lock/entries.js";
import { article, listed, partsOf, ruleSentence, sentence, thingOf } from "../report/hints.js";
import type { Shown } from "../firebase/backend.js";
import type { Try } from "../run/results.js";
import type { Finding } from "./prove.js";
import { block, closed, inline } from "./markdown.js";
import { readable, shownAnswer, stepsToText, type Steps } from "./steps.js";

export interface Draft {
  title: string;
  /** In one sentence. */
  wrong: string;
  steps: Steps;
  proof: string;
  matters: string;
  fix: string;
  credit: string;
  /** Which AI helped word it. */
  ai?: string;
  /** Which AI had the idea to try this. */
  idea?: string;
}

export interface Place {
  file: string;
  line: number;
}

export interface DraftInput {
  finding: Finding;
  found: Try | undefined;
  steps: Steps;
  /** Where the route is written. */
  place?: Place;
  commit: string;
  changed: boolean;
  version: string;
  /** Kinds of user there are, without signed out. */
  roles: string[];
  /** What Sentinly thinks of it: a hole, one that could be on purpose, or a smaller thing. */
  sure: "hole" | "judge" | "small";
  /** The AI that had the idea to try this. */
  idea?: string;
}

const DO: Record<string, string> = { GET: "read", HEAD: "read", POST: "use", PUT: "replace", PATCH: "edit", DELETE: "delete" };
const role = (r: string) => r.replace(/_/g, " ");
const capital = (s: string) => s[0]!.toUpperCase() + s.slice(1);

/** "Any signed-in user", "Any customer", "Anyone, even signed out,". */
const whoCan = (e: LockEntry, roles: string[]): string => (e.role === "anonymous" ? "Anyone, without signing in," : roles.length < 2 ? "Any signed-in user" : `Any ${role(e.role)}`);

function theirs(e: LockEntry, roles: string[]): string {
  if (e.target === "own") return "their own";
  const m = /^other(_tenant)?(?::(.+))?$/.exec(e.target);
  if (m?.[1]) return "another organisation's";
  const owner = m?.[2];
  if (owner && owner !== e.role) return `${article(role(owner))} ${role(owner)}'s`;
  return `another ${roles.length < 2 || e.role === "anonymous" ? "user" : role(e.role)}'s`;
}

/** Which fields of somebody else's came back, by name. */
const fieldsOf = (e: LockEntry): string[] => {
  const names = (e.theirs ?? []).filter((f) => !f.public).map((f) => f.field.split(".").filter((p) => !/^\{\w+\}$/.test(p)).at(-1) ?? "");
  return names.includes("") ? [] : [...new Set(names)];
};

/** What the smaller things are, said once each. */
const SMALL: Array<[RegExp, (e: LockEntry) => string]> = [
  [/cacheable/, (e) => `${e.action} answers with somebody's own data and doesn't say that caches mustn't keep it.`],
  [/exists differs/, (e) => `${e.action} answers differently for a record that exists and one that doesn't, so anybody can find out which ids are taken.`],
  [/guessable ids/, (e) => `Ids in ${e.action} count up, so whoever has one can guess the rest.`],
  [/chatty error/, (e) => `When ${e.action} fails, its answer says how the app works inside.`],
  [/counts others/, (e) => `${e.action} counts records the caller isn't allowed to see.`],
  [/nothing changed/, (e) => `${e.action} answers that it worked, and changes nothing.`],
  [/any website may read/, (e) => `Any website may call ${e.action} for a user whose token it has.`],
  [/server error/, (e) => `${e.action} fails with a server error on an ordinary request.`],
];

/** The smaller things that are fine to talk about in the open. Whatever isn't listed goes in private. */
export const isHarmless = (entries: LockEntry[]): boolean => entries.every((e) => e.why.split("; ").every((w) => SMALL.some(([re]) => re.test(w))));

export function whatsWrong(f: Finding, roles: string[]): string {
  const e = f.entries[0]!;
  if (e.op) return ruleSentence(f.entries).replace(/\byour (rules|app)\b/g, "the $1");
  if (e.colour === "yellow") {
    const small = SMALL.find(([re]) => re.test(e.why));
    return small ? small[1](e) : `${sentence(e)} ${capital(e.why)}.`;
  }
  const who = whoCan(e, roles);
  const { method, path } = splitAction(e.action);
  const { noun, tail } = partsOf(e.action);
  if (e.role === "broken_token") return `${e.action} accepts a sign-in token that was changed (${role(e.pass.split(":")[1] ?? "tampered")}).`;
  const stuck = [...new Set(f.entries.flatMap((x) => x.stuck ?? []))].sort();
  if (stuck.length) return `${who} can set ${listed(stuck.map(inline))} by adding ${stuck.length > 1 ? "them" : "it"} to ${e.action}.`;
  if (!/\{/.test(path) || e.target === "none") {
    if (!e.leaks.length) return /any website/.test(e.why) ? `Any website can call ${e.action} as the user who's visiting it.` : `${who} can use ${e.action}.`;
    const fields = fieldsOf(e);
    return `${who} gets other users' ${fields.length && fields.length < 5 ? listed(fields) : "data"} from ${e.action}.`;
  }
  const whose = theirs(e, roles);
  const how = e.pass.startsWith("variant:") && f.entries.every((x) => x.pass.startsWith("variant:")) ? ` by writing the request differently (${e.pass.slice(8).replace(/_/g, " ")})` : e.pass === "param_swap" ? " by swapping an id in the request" : e.pass === "file_link" ? " by opening its link" : "";
  if (tail && method !== "GET" && method !== "HEAD") return `${who} can use "${tail}" on ${whose} ${noun}${how}, with ${e.action}.`;
  return `${who} can ${DO[method] ?? "use"} ${whose} ${thingOf(e.action)}${how}, with ${e.action}.`;
}

function whyItMatters(f: Finding, input: DraftInput): string {
  const e = f.entries[0]!;
  if (/did nothing Sentinly could see/.test(e.why)) return "Nothing that can be read changed after it. Whether it does anything else wasn't tested.";
  if (e.colour === "yellow" && !isHarmless([e])) return "Whether this can be used against anybody depends on the code that reads it. That wasn't tested.";
  if (e.colour === "yellow") return "By itself this doesn't let anybody in. It makes other mistakes easier to use.";
  const { method } = splitAction(e.action);
  const { noun } = partsOf(e.action);
  const out: string[] = [];
  const stuck = [...new Set(f.entries.flatMap((x) => x.stuck ?? []))];
  const writes = e.op ? !["get", "list"].includes(e.op) : !["GET", "HEAD"].includes(method);
  const [kind, fn] = [e.pass.split(":")[0]!, e.pass.slice(e.pass.indexOf(":") + 1)];
  if (kind === "fakes") return `Whoever reads it sees it as from somebody who never wrote it, and the rules don't let anybody write that there themselves.${input.found?.shown?.open ? " It can be read without an account." : ""} Anyone who can sign up can do this.`;
  if (kind === "stops" || kind === "breaks") return `One such ${noun} is enough. It stays where it is, so ${fn} fails on it again the next time it runs, and does nothing for anybody until somebody finds it and takes it out. Anyone who can sign up can do this.`;
  if (stuck.length && !e.op) out.push(`The app is meant to decide ${stuck.length > 1 ? "those fields" : inline(stuck[0]!)}, and here whoever sends the request does. Whatever it goes by ${stuck.length > 1 ? "them" : "it"} for is open to anyone who can send this.`);
  else if (e.pass.startsWith("new_role:")) out.push(`Whatever the app lets ${article(role(e.pass.slice(9)))} ${role(e.pass.slice(9))} do, anybody with an account can do too.`);
  else if (e.pass === "removes") out.push(`The rules are there to keep ${stuck.length > 1 ? "those fields" : inline(stuck[0]!)} as ${stuck.length > 1 ? "they are" : "it is"}. Without ${stuck.length > 1 ? "them" : "it"}, whatever the app goes by ${stuck.length > 1 ? "them" : "it"} for no longer happens for that record.`);
  else if (e.target === "own" && writes) out.push("The person sending it decides something that the rules mean to decide.");
  else if (writes) out.push(`Somebody else can change or remove what isn't theirs, and nothing tells the owner.`);
  else {
    const fields = fieldsOf(e);
    out.push(`${fields.length && fields.length < 6 ? `What comes back includes ${listed(fields.map(inline))}, which` : "What comes back"} belongs to somebody else.`);
  }
  // How hard it is to get to: only from the ids this run saw.
  const id = !e.op && /\{/.test(e.action) && e.target.startsWith("other") ? input.found?.request.path.split("?")[0]!.split("/").at(splitAction(e.action).path.split("/").map((s) => s.startsWith("{")).lastIndexOf(true)) : undefined;
  if (id) out.push(/^\d{1,9}$/.test(id) ? `The ids are numbers that count up, so anyone can go through every ${noun}.` : `They need the ${noun}'s id first, and those are long and random here, so they'd have to see one somewhere.`);
  if (e.role === "anonymous") out.push("It needs no account.");
  else if (input.sure === "hole" && !e.op) out.push("Anyone who can sign up can do this.");
  if (input.sure === "judge") out.push("This may be on purpose. If it is, it would help to say so in the docs.");
  return out.join(" ");
}

function theFix(input: DraftInput): string {
  const { finding: f, place } = input;
  const rule = f.rule;
  const [kind, fn] = [f.entries[0]!.pass.split(":")[0]!, f.entries[0]!.pass.slice(f.entries[0]!.pass.indexOf(":") + 1)];
  const at = input.found?.shown?.at;
  const inFile = at ? ` (${inline(at.file)} line ${at.line})` : "";
  const inCode = kind === "fakes" ? `\n\nAnd in ${inline(fn)}${inFile}, write the fields it needs one by one, and not all that's in the record.` : kind === "stops" || kind === "breaks" ? `\n\nAnd have ${inline(fn)}${inFile} go on with the next one when it can't use a record, so one of them can't hold up the rest.` : "";
  if (rule) return `In ${inline(rule.file)} line ${rule.line}, which now says ${inline(rule.allow)}:${rule.fix.includes("\n") || /^allow\b/.test(rule.fix) ? `\n\n${block(rule.fix)}` : ` ${rule.fix}`}${inCode}`;
  // What's for somebody's own sentinly.yml is no use to a maintainer.
  const hint = f.hint.split(/(?<=\.)\s+/).filter((s) => !/sentinly/i.test(s)).join(" ") || "Check who's asking before answering.";
  return `${hint}${place ? ` The route is in ${inline(place.file)} line ${place.line}.` : ""}`;
}

export function makeDraft(input: DraftInput): Draft {
  const { finding, found, steps } = input;
  const e = finding.entries[0]!;
  const wrong = whatsWrong(finding, input.roles);
  const answer = shownAnswer(found?.answer);
  const request = found ? `${found.request.method} ${readable(found.request.path)}${Object.entries(found.request.headers ?? {}).map(([k, v]) => `\n${k}: ${v}`).join("")}${found.request.body === undefined ? "" : `\n\n${readable(JSON.stringify(found.request.body, null, 2))}`}` : e.action;
  const caller = !found || found.role === "anonymous" ? "someone signed out" : found.caller;
  const after = found?.readBack === "gone" ? " Reading it again as its owner, it's gone." : found?.readBack === "changed" ? " Reading it again as its owner, it's changed." : "";
  const status = found?.status ?? e.status;
  const proof = found?.shown ? shownBy(found.shown) : [`The request, as ${caller}${found?.targetOwner && found.targetOwner !== found.caller ? `, for a record of ${found.targetOwner}` : ""}:`, "", block(request), "", found && status === undefined && after ? `There was no answer.${after}` : `The answer was ${status ?? "a yes"}${answer ? ":" : ", with nothing in it."}${answer ? "" : after}`, ...(answer ? ["", block(answer), ...(after ? ["", after.trim()] : [])] : []), "", `It went the same way twice, each time ${e.op ? "in a fresh copy of Firebase's local emulator" : "on a fresh copy of the app"} with test accounts.`].join("\n");
  return {
    title: (wrong.length > 110 ? `${wrong.slice(0, 107).trimEnd()}...` : wrong).replace(/(?<!\.)\.$/, ""),
    wrong,
    steps,
    proof,
    matters: whyItMatters(finding, input),
    fix: theFix(input),
    credit: `Found with Sentinly ${input.version}, on commit ${input.commit.slice(0, 12)}${input.changed ? " with local changes" : ""}.${input.idea ? ` An AI (${input.idea}) suggested trying this, and the test showed what happens.` : ""}`,
    ...(input.idea ? { idea: input.idea } : {}),
  };
}

const code = (o: unknown): string => block(readable(JSON.stringify(o, null, 2)));

/** What a function did with a record, from beginning to end. */
function shownBy(s: Shown): string {
  const place = (path: string) => path.split("/").slice(0, -1).join("/");
  return [
    `Somebody signed in as ${inline(s.bad.path.split("/").at(-1)!)} added this to ${inline(place(s.bad.path))}, and the rules took it:`,
    code(s.bad.fields),
    ...(s.wrote
      ? [`Then ${inline(s.run)} ran, and wrote ${inline(s.wrote.path)}${s.open ? ", which anybody can read" : ", which other people can read"}:`, code(s.wrote.fields), `${listed((s.names ?? []).map(inline))} ${(s.names ?? []).length > 1 ? "have" : "has"} the ID of somebody who had nothing to do with it. Writing the same there directly, the rules refused.`]
      : [`Somebody else added an ordinary one, ${inline(s.good!.path)}:`, code(s.good!.fields), `Then ${inline(s.run)} ran, and failed: ${inline(s.error ?? "")}`, "It did nothing with the ordinary one, and nothing the next time it ran either. Without the first record, it handles it."]),
    "It went the same way twice, each time with the project's own functions and rules in a fresh copy of Firebase's local emulator, and test accounts.",
  ].join("\n\n");
}

/** The same draft in an AI's words, which it says. The title, the steps and the proof aren't theirs to change. */
export const inWords = (d: Draft, words: Pick<Draft, "wrong" | "matters" | "fix">, ai: string): Draft => ({ ...d, wrong: words.wrong, matters: words.matters, fix: words.fix, credit: `${d.credit} An AI (${ai}) helped with the wording and the suggested fix.`, ai });

/** The draft in one piece, for an issue or an email. */
export const draftText = (d: Draft): string => [d.wrong, "## Steps to see it", stepsToText(d.steps).trimEnd(), "## The request and the answer", d.proof, "## Why it matters", closed(d.matters), "## Suggested fix", closed(d.fix), d.credit].join("\n\n");

/** For the four boxes of GitHub's private form. */
export const draftBoxes = (d: Draft): Array<{ box: string; text: string }> => [
  { box: "Summary", text: d.wrong },
  { box: "Details", text: `${closed(d.fix)}\n\n${d.credit}` },
  { box: "Proof of concept", text: `${stepsToText(d.steps).trimEnd()}\n\n${d.proof}` },
  { box: "Impact", text: d.matters },
];
