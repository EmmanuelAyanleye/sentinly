// Is a rule that lets everybody in meant to? The same signs and the same way of weighing them as for
// an API's routes (copy/public.ts), read from the rules: their comments, whose the records are, who
// may change them, and what's in them. A rule can also be for everyone who's signed in, and that's
// asked the same way.
import { readFileSync } from "node:fs";
import { relative, sep } from "node:path";
import { ABOUT_WRONGS, CLOSED_WORD, commentSign, decide, filesIn, OWN_WORD, SENT_WORD, wordsAbout, type PublicGuess, type Sign } from "../copy/public.js";
import { describesSecret } from "./hidden.js";
import type { RuleRef } from "../run/results.js";
import { ruleKey, type Tries } from "./run.js";
import type { Decision } from "../config/assumptions.js";
import type { Model } from "./model.js";

/** Fields that hold something about a person, or a secret. */
const PRIVATE_FIELD = /(e-?mail|phone|mobile|address|street|post_?code|zip_?code|birth|dob|age$|gender|ssn|passport|national_?id|salary|income|iban|bank|card|cvv|account_?number|passw|secret|token|api_?key|private|diagnos|medical|health|^ip$|ip_?address|latitude|longitude|geo_?point|location|fcm|stripe)/i;
/** adminPass, access_code. */
const PRIVATE_CODE = /(^|_)pass$|[a-z]Pass$|([aA]ccess|[iI]nvite)_?[cC]ode/;
/** What people put up for others to see. */
const SEEN_WORD = /^(posts?|articles?|blogs?|blog_?posts?|stories|comments?|replies|reviews?|ratings?|likes|reactions?|products?|items|listings?|categories|tags|topics|threads|questions|answers|recipes|events|announcements?|news|faqs?|pages|projects|portfolio|testimonials|services|menus?|jobs|courses|lessons|leaderboards?|scores)$/i;
/** Belonging to nobody, these are what visitors leave. */
const SENDS = /^(messages?|contacts?|contact_?(form|messages|requests)|feedback|inquiries|enquiries|newsletter|subscri(bers|ptions)|leads|wait_?list)$/i;
const READ = /\b(read|see|view|look|browse|list|visible|shown?)\b/i;
const WRITE = /\b(write|send|add|create|post|submit|leave|place|contact|sign ?up|register|join|change|edit|update|delete|remove|publish|upload|vote|reply|comment on|can (?:only |also )?(?:comment|like))\b/i;
/** Changing it, where another part of the comment is about reading. */
const MANAGE = /\bmanage\b/i;
const SIGNED_IN = /\b(any|every)(one|body)?( who['’]?s| who is| that['’]?s)? (signed|logged)[- ]?in\b|\b(all|any|every) (signed[- ]in |logged[- ]in |authenticated |registered )(users?|members?|people|accounts?)\b|\b(shared|visible|open) (with|to|for|between) (all |every )?(users|members|everyone|everybody)\b/i;

/** Only what's theirs: "their own notes", "the notes they wrote", "notes that belong to them", "shared with them". */
const THEIRS = /\b(their|his|her|its|your|my|one['’]s) own\b|\bown (ones?|records?|data|documents?|docs?)\b|\b(they|he|she|you|who|that user)(['’]ve| have| has)? (\w+ly )?(wrote|written|made|created|added|owns?|owned|posted|sent|saved|uploaded|submitted|placed|started|received)\b|\bbelong(s|ing)? to (them|him|her|you|the (user|caller|owner|author))\b|\b(to|by|for|with|about) (them|him|her|you)(sel(f|ves))?\b|\b(theirs|hers|yours|mine)\b/i;

const SUBJECT = String.raw`(?:(?:only|the|an?|each|every|any|all|just|other|most) )*(?:(?:signed|logged)[- ]in |authenticated |registered )?(?:users?|members?|people|customers?|visitors?|owners?|authors?|writers?|editors?|creators?|sellers?|admins?|staff|moderators?|everyone|everybody|anyone|anybody|nobody|no one|they|you)`;
const DOES = String.raw`(?:can(?:not|['’]t)?|may|might|must|should|could|will|are|is|have|has|need|needs)`;
const CHANGES = String.raw`(?:write|send|add|create|submit|leave|change|edit|update|delete|remove|manage|publish|upload|comment|like|vote|reply)s?`;
/** Where a comment goes on about somebody else, or something else: "…, users can edit their own". */
const NEXT = new RegExp(String.raw`(?:\s*,\s*(?:(?:and|but|while|though|whereas|then) )?|\s+[-–—]+\s+|\s+(?:and|but|while|though|whereas) )(?=${SUBJECT} (?:only |also |then )?(?:${DOES}|${CHANGES})\b|[\w-]+ (?:can|may|must|should) \b|(?:only )?${CHANGES} (?:only )?(?:their|your|his|her|its|my|the)\b)|,\s*(?:and|but)\s+`, "i");
/** Something to do before the rest goes: "users must register first". That's about reading and writing. */
const FIRST = /\b(must|needs?|have to|has to|requires?|required|should|only (after|once|when|if)|unless|before|first)\b/i;

/** A "not", or something else that takes back what stands beside it. */
const NOT = /\b(not|never|cannot|no|none|nobody|nothing|neither|nor|without|except|unless|instead of|rather than|hidden|forbid\w*|den(y|ies|ied)|disallow\w*|avoid\w*|refus\w*|stopped|blocked|prevent(s|ed|ing)?|wrong(ly)?|mistakes?)\b|n['’]t\b|\b(ca|do|does|is|are|wo|should|must|could)nt\b|\b(stop|block|keep)s? (any|every|all|other|people|users|members|signed)|\b(read|see|view|browse|list) only (the|what|those|some|ones|a few)\b|\bprivate\b|\?/i;
/** One that's about nothing being needed, or says it's meant. */
const FINE = /\bnot an? (hole|bug|mistake|oversight|accident|secret)\b|\b(no|without( an?| any)?) ([\w-]+ ){0,2}(sign(ing)?[- ]?(in|up)|log(ging)?[- ]?in|accounts?|roles?|permissions?|registration)( (is |are )?(needed|required|necessary))?\b/gi;
const CAN_NOT = String.raw`(?:\b(?:but|and|or)\s+)?\b(?:(?:can|do(?:es)?|may|must|should|will)(?:\s+(?:not|never)|n?['’]t|not)|not|never|nobody can|no one can)\s+(?:(?:be|to|ever|allowed|able)\s+)*`;
/** "but not change them", in a comment that's read for who may see it, and the other way round. */
const CANT_CHANGE = new RegExp(String.raw`,?\s*${CAN_NOT}(?:${CHANGES}|changed|edited|updated|deleted|removed|written)\b.*$`, "i");
const CANT_READ = new RegExp(String.raw`,?\s*${CAN_NOT}(?:read|see|view|browse|list)\b.*$`, "i");
/** Words about who something is for. */
const FOR_WHOM = /\b(every\w*|any(one|body)?|all|users?|members?|people|public|shar(e|es|ed|ing)|open|access\w*|others?|else|visible|staff|admins?)\b/i;
const READS = /\b(read(s|ing|able)?|see(s|n|ing)?|view(s|ed|ing|able)?|look(s|ing)?|brows(e|es|ing)|visible)\b/i;

export interface FirestoreGuesser {
  (action: string, rule: RuleRef | undefined, signedIn: boolean): PublicGuess;
}

/** The parts of a comment about reading, or about sending. One that says neither is about both. */
export const partsAbout = (comment: string, reading: boolean): string => partList(comment, reading).join(" ").trim();

function partList(comment: string, reading: boolean): string[] {
  const [mine, others] = reading ? [READ, WRITE] : [WRITE, READ];
  const parts = comment.split(/(?<=[.;!])\s+/).flatMap((part) => part.split(NEXT));
  return parts
    .filter((part) => !(reading && MANAGE.test(part) && !READ.test(part) && parts.some((x) => READ.test(x))))
    .filter((part) => mine.test(part) || !others.test(part) || (FIRST.test(part) && /\b(sign|log|register|join|account|member)/i.test(part)))
    .map((part) => {
      // What they can't do to it besides says nothing about this, as long as nothing after it does.
      const tail = (reading ? CANT_CHANGE : CANT_READ).exec(part);
      return tail && tail.index > 0 && !mine.test(tail[0]) && !(reading && READS.test(tail[0])) ? part.slice(0, tail.index) : part;
    });
}

/** Does it say, about reading or about sending, that something isn't so? Then it's no yes, whatever words are beside it. */
export const saysNot = (comment: string, reading: boolean): boolean =>
  partList(comment, reading).some((part) => NOT.test(part.replace(FINE, " ")) && ((reading ? READS : WRITE).test(part) || FOR_WHOM.test(part)));

export function firestoreGuesser(dir: string, { about, wild, locked }: Pick<Tries, "about" | "wild" | "locked">): FirestoreGuesser {
  const docs = filesIn(dir, /\.(md|mdx|markdown)$/i, 80)
    .map((p) => ({ name: relative(dir, p).split(sep).join("/"), text: readFileSync(p, "utf8") }))
    .filter((f) => !ABOUT_WRONGS.test(f.name) && !/change-?log|history/i.test(f.name));
  const inDocs = wordsAbout(docs);

  return (action, rule, signedIn) => {
    const [method, path] = [action.slice(0, action.indexOf(" ")), action.slice(action.indexOf(" ") + 1)];
    const reading = method === "GET";
    const collection = [...about].find(([shown]) => shown === path || shown.slice(0, shown.lastIndexOf("/")) === path)?.[1];
    const names = path.split("/").filter((p) => p && !p.startsWith("{"));
    const name = names.at(-1) ?? "";
    const signs: Sign[] = [];
    const sign = (side: Sign["side"], weight: Sign["weight"], reason: string) => signs.push({ side, weight, reason });

    if (["PUT", "PATCH", "DELETE"].includes(method)) sign("private", "says", `it ${method === "DELETE" ? "deletes" : "changes"} a record that's already there`);
    const condition = rule?.allow.replace(/^allow[^:;]*:?\s*(if\s+)?/, "").replace(/;$/, "").trim() ?? "";
    if (/request\.time\s*</.test(condition)) sign("private", "says", "the rule is open until a date, which is how Firebase's test mode starts");
    if (!names.length || path.startsWith("/{collection}") || (rule && wild.includes(ruleKey(rule)))) sign("private", "says", "the rule is for every collection at once, not about this one");

    const comments = collection?.comments.get(reading ? "get" : "create") ?? [];
    const parts = comments.map((c) => partsAbout(c, reading)).filter(Boolean);
    if (parts.some((c) => THEIRS.test(c))) sign("private", "doubts", "a comment in your rules is about what's their own, and this lets them reach other people's too");
    else if (comments.some((c) => saysNot(c, reading))) sign("private", "doubts", `a comment in your rules has a "not" or the like in it, so it may not be meant for ${signedIn ? "everyone signed in" : "everyone"}`);
    else if (signedIn && parts.some((c) => SIGNED_IN.test(c) && !/\bonly\b.{0,20}\b(admins?|staff|owners?)\b|\bTODO\b|\bFIXME\b/i.test(c))) sign("public", "says", "a comment in your rules says it's for everyone signed in");
    else if (parts.length) {
      const said = commentSign({ file: rule?.file ?? "your rules", handler: "", comments: parts.map((text) => ({ file: rule?.file ?? "your rules", text })), inside: [] }, { method, path });
      // "Only members can read" limits it to who's signed in, and that's all that's asked here.
      if (said && !(signedIn && said.weight === "doubts" && parts.every((c) => !/\b(TODO|FIXME|admins?|staff|owners?|own)\b/i.test(c)))) signs.push(said);
    }

    const saidOpen = signs.some((x) => x.side === "public");
    const privates = (collection?.fields ?? []).filter((f) => (PRIVATE_FIELD.test(f) || PRIVATE_CODE.test(f)) && !describesSecret(f));
    if (reading && privates.length) sign("private", "says", `its records have ${privates.slice(0, 2).join(" and ")} in them`);
    const closed = names.find((n) => CLOSED_WORD.test(n));
    if (closed) sign("private", "says", `it's about "${closed}"`);
    const own = names.find((n) => OWN_WORD.test(n));
    // A message is private to read, and there to be sent.
    if (own && (reading || collection?.owned || !SENDS.test(name))) sign("private", reading && collection?.owned ? "says" : "suggests", `${reading && collection?.owned ? "each record belongs to somebody, and " : ""}it's about ${own.toLowerCase()}`);

    if (collection && reading && !collection.owned) {
      if (collection.staffWrites) sign("public", "says", "only staff can write these, they belong to nobody, and nothing in them looks private");
      else sign("public", "suggests", "they belong to nobody, and nothing in them looks private");
    }
    // Written out: true is a decision, where a route without a check may be a slip. What belongs to
    // somebody may still be theirs alone, whatever it's called: without a comment to go with it, that has to be asked.
    if (reading && SEEN_WORD.test(name)) sign("public", (condition === "true" || signedIn) && collection && (!collection.owned || saidOpen) ? "named" : "suggests", `${name} are usually there to be seen`);
    if (reading && condition === "true") sign("public", "suggests", "the rule says true");
    if (collection && !reading) {
      if (collection.owned) sign("private", "says", "it can be made in somebody's name");
      else if (collection.staffReads && collection.checksWhatsSent) sign("public", "says", "it works like a form: the rule checks what's sent, and only staff can read it");
      // By the name alone it's a hint. With a comment that says it's for anyone, it's settled.
      else if (SENDS.test(name)) sign("public", SENT_WORD.test(name) || signs.some((x) => x.side === "public") ? "named" : "suggests", `"${name}" is something visitors send`);
    }
    const said = inDocs(method, name);
    if (said) signs.push(said);
    const guess = decide(signs);
    // Somebody wrote a stricter rule for this too. Whatever else says it's meant to be open, only a person can tell.
    const lock = locked.get(action);
    return lock ? { public: false, confidence: guess.public ? "low" : guess.confidence, reason: `${lock}, though ${rule ? `line ${rule.line}` : "another rule"} is open to ${signedIn ? "everyone signed in" : "anyone"}` } : guess;
  };
}

/** Accounts the rules name one by one are staff, whatever they're called. */
export function namedAccounts(model: Model, decisions: Decision[]): Decision[] {
  return decisions.map((d) => {
    const kind = model.kinds.find((k) => k.name === d.about);
    return kind && !kind.open ? { ...d, decided: true, confidence: "high", reason: "your rules name this account by its id or email" } : d;
  });
}
