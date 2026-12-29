// What the project asks of people who contribute: its own files, read as text. A line in them is shown
// to the developer, and can turn AI off. Nothing in them can turn anything on or tell Sentinly what to do.
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { plain } from "../said.js";

export interface RuleLine {
  file: string;
  line: number;
  text: string;
  about: "ai" | "security" | "first";
}

export interface ProjectRules {
  /** The files that were read. */
  files: string[];
  /** What to know before sending anything, most important first. */
  lines: RuleLine[];
  /** The line that says AI help isn't wanted, or doesn't clearly allow it. AI stays off for this repo. */
  noAi?: RuleLine;
  /** Where its security file says to write to: an address or a page. */
  contact?: { to: string; file: string; line: number };
  /** How its issues are opened. */
  issues: { blank: boolean; template?: { name: string; form: boolean } };
}

const PLACES = ["", ".github", "docs"];
const ABOUT = /^(contributing|security|agents|claude|readme|(?:\w+[-_ ])?ai(?:[-_ ]?(?:policy|usage|use|guidelines?|contributions?|assistance))?|pull_request_template)(\.(md|markdown|rst|txt|adoc))?$/i;
const MOST = 300_000;
/** Longer lines and sentences are read in pieces: some patterns take the square of a text's length. */
const LONG = 2000;
const ENDS = /[.!?][)"'*_]*$/;
const ended = (text: string): boolean => ENDS.test(text.slice(-LONG));

/** A line in pieces that aren't long, cut between words where there are any. */
function pieces(line: string): string[] {
  const out: string[] = [];
  let rest = line;
  while (rest.length > LONG) {
    const space = rest.lastIndexOf(" ", LONG);
    const at = space > 0 ? space : LONG;
    out.push(rest.slice(0, at));
    rest = rest.slice(at);
  }
  return [...out, rest];
}

/** What's in a comment counts, without its marks. A template often says something there. */
function withoutMarks(text: string): string {
  const parts: string[] = [];
  let at = 0;
  for (let open = text.indexOf("<!--"); open !== -1; open = text.indexOf("<!--", at)) {
    const close = text.indexOf("-->", open + 4);
    if (close === -1) break;
    parts.push(text.slice(at, open), text.slice(open + 4, close));
    at = close + 3;
  }
  return parts.join("") + text.slice(at);
}

interface Sentence {
  text: string;
  line: number;
  /** The headings it's under. */
  under: string;
  heading?: true;
}

/** Sentences with the line they start on. Lines that belong together are read together. */
export function sentencesOf(text: string): Sentence[] {
  const out: Sentence[] = [];
  let headings: string[] = [];
  let block: Array<{ text: string; line: number }> = [];
  const flush = () => {
    let sentence: Sentence | undefined;
    for (const { text: t, line } of block) {
      for (const part of t.split(/(?<=[.!?][)"'*_]*)\s+(?=[A-Z*_"'([`])/)) {
        if (!part.trim()) continue;
        if (sentence && sentence.text.length < LONG && !ended(sentence.text)) sentence.text += ` ${part.trim()}`;
        else out.push((sentence = { text: part.trim(), line, under: headings.filter(Boolean).join(" / ") }));
      }
    }
    block = [];
  };
  let code = false;
  withoutMarks(text).split(/\r?\n/).forEach((raw, i) => {
    if (/^\s*(```|~~~)/.test(raw)) {
      flush();
      code = !code;
      return;
    }
    if (code) return;
    const heading = raw.length <= LONG && /^\s{0,3}(#{1,6})\s+(.*?)\s*#*$/.exec(raw);
    if (heading) {
      flush();
      headings = headings.slice(0, heading[1]!.length - 1);
      headings[heading[1]!.length - 1] = heading[2]!;
      out.push({ text: heading[2]!, line: i + 1, under: headings.slice(0, -1).filter(Boolean).join(" / "), heading: true });
      return;
    }
    if (!raw.trim()) return flush();
    const item = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/.exec(raw);
    if (item) flush();
    for (const text of pieces(raw.slice(item?.[0].length ?? 0).replace(/^\s*>\s?/, "").trim())) block.push({ text, line: i + 1 });
  });
  flush();
  return out;
}

/** AI, in the ways people write it. "ai" in small letters is also a word in other languages, and the end of an address. */
const AI = /(?<![\w.@/'-])ai(?=[- ](\w+[- ])?(generated|written|authored|assisted|created|made|based|help|assistance|tools?|slop|content|code|text|models?|agents?|bots?|assistants?|contributions?|submissions?|prs?|pull|issues?|reports?|patch(es)?|use|usage|policy|is|are|was|isn't|aren't|may|must|can|cannot|should|will)\b)|\b(use|uses|used|using|with|by|via|from|no|of|any|an|the|through) ai\b|\b(artificial intelligence|LLMs?|GPT(-?\d\S*)?|ChatGPT|Copilot|generative|(machine|bot|robot|computer)[- ](generated|written|authored)|(large )?language models?|coding (agents?|assistants?)|agentic|vibe[- ]?cod\w+|human[- ](only|written|authored|made)|(written|made|authored) by (a )?(humans?|person|people))\b/i;
/** What only means AI in capitals: names that are also people, or a thing on a screen. */
const NAMED_AI = /(?<![\w.@/'-])(AI|A\.I\.)(?![\w/])|\b(Claude|Gemini|Cursor|Codex|Devin)\b/;
const speaksOfAi = (text: string): boolean => AI.test(text) || NAMED_AI.test(text);

/** Not wanted, whatever words it's in. */
const NOT = /\b(no|not|never|cannot|\w+n't|ban(s|ned)?|prohibit(s|ed)?|forbid(s|den)?|reject(s|ed)?|refuse[sd]?|declined?|disallow(s|ed)?|unwelcome|against|zero[- ]tolerance|refrain|avoid)\b/i;
/** The same, in words that a file on how to work in the code uses for other things. */
const NOT_EITHER = /\b(clos(e|es|ed|ing)|block(s|ed|ing)?|delet(e|es|ed|ing)|remov(e|es|ed|ing)|ignor(e|es|ed|ing)|lock(s|ed)?|unacceptable|discourag\w+|spam|slop|junk|hardly|rarely|barely|seldom|human[- ](only|written|authored|made)|only (for|by|to) \w+|free (of|from)|AI[- ]free)\b/i;
/** Giving something to the project, and not only working on it. */
const GIVEN = /\b(contribut\w+|pull requests?|PRs?|issues?|reports?|patch(es)?|submi\w+)\b/i;
/** A command's name says nothing about what people may send: `app contribute` isn't a contribution. */
const withoutCode = (text: string): string => text.replace(/`[^`]*`/g, " ");
const HELP = /\b(contribut\w+|pull requests?|PRs?|issues?|reports?|patch(es)?|submi\w+|code|commits?|content|text|comments?|accept\w*|allow\w*|use|using|used|welcome|generated|authored|created|written|assist\w*|policy|bugs?|vulnerabilit\w+)\b/i;

/** The ways to say it's fine. */
const FINE = [
  /\b(is|are) (?!hardly|rarely|barely)(\w+ly |also |always |very |more than )?(fine|ok|okay|allowed|welcomed?|permitted|accepted|acceptable|encouraged)\b(?! (only )?(for|by|to) )/gi,
  /\b(feel free|(fine|ok|okay|free|welcome|allowed|happy for you) to use|you (may|can) use|we (do )?(welcome|accept|allow|encourage|support)|(we're|we are) (happy|glad) to (accept|take|receive|get|review|merge))\b/gi,
  /\b(do not|don't|doesn't|does not) (mind|ban|prohibit|forbid|object)\b|\bnot (banned|prohibited|forbidden|against)\b|\bno (problem|issue|objection|restriction)s?\b/gi,
];
/** It's the missing check or word about it that isn't wanted. */
const UNLESS_CHECKED = /\b(do not|don't|never|no|cannot|can't|not)\b[^.;]*?\bwithout (first |also |fully )?(\w+ing )?(disclos|review|understand|read|test|check|a human|human|say|tell|mention|attribut)\w*/gi;
/** Asked to say so, or to know what's in it. That's how it's allowed, unless it's a policy that's to be read. */
const ON_TERMS = /\b(must|should|please|need to|needs to|have to|has to|required to|asked to|make sure (you |to )?|be sure to)\b[^.;,]{0,40}?\b(disclos\w+|say so|sa(y|id)|mention\w*|tell|declar\w+|label\w*|mark(ed)?|stat(e|ed)|credit\w*|attribut\w+|understand|review\w*|test(ed)?|check(ed)?|verif(y|ied))\b|\bdisclose\b/gi;
const POLICY = /\b(polic(y|ies)|guidelines?|rules?)\b/i;
/** About a feature of the app, or about training on its code. */
const SET_UP = /\b(AI|LLM)[- ]feature|\b((API|AI|LLM) keys?|provider|model weights)\b|_KEY\b/i;
const ELSE = /\b(train(ing|ed)?|feature|our (AI|LLM)|the (AI|LLM|model) (will|can|may|is|does)|model weights|(API|AI|LLM) keys?|provider)\b/i;

/**
 * What a sentence says about help from AI. Undefined when it isn't about AI.
 *   no       it isn't wanted
 *   unclear  it doesn't clearly allow it, whatever else it's about
 *   terms    allowed, or allowed on terms
 *   else     about a feature of the app, or how to set it up
 */
export type OnAi = "no" | "unclear" | "terms" | "else";
export function onAi(s: Sentence): OnAi | undefined {
  const text = s.text.replace(/[\u2018\u2019\u02bc]/g, "'").replace(/[*_`]/g, "");
  if (!speaksOfAi(text) && !(speaksOfAi(s.under) && /\b(it|them|these|this|such|they)\b/i.test(text))) return undefined;
  // With the ways to allow it taken out, is there still a no?
  let rest = text.replace(UNLESS_CHECKED, " ");
  let fine = rest !== text;
  for (const way of [...FINE, ...(POLICY.test(text) ? [] : [ON_TERMS])]) {
    const without = rest.replace(way, " ");
    fine ||= without !== rest;
    rest = without;
  }
  if (NOT.test(rest) || NOT_EITHER.test(rest)) return "no";
  if (fine) return "terms";
  // A heading only names what comes under it.
  if (s.heading) return undefined;
  return SET_UP.test(text) ? "else" : "unclear";
}

const SECURITY = /\b(vulnerabilit(y|ies)|security (issue|bug|problem|report|hole|flaw|concern)s?|responsible disclosure|disclos(e|ure))\b/i;
const TELLS = /\b(do not|don'?t|never|please|must|should|report|e-?mail|contact|private(ly)?|instead|send)\b/i;
const FIRST = /\b((open|create|file|start|raise) (an? )?(new )?(issue|discussion)s? (first|before)|(before|prior to) (you )?(open|submit|creat|mak|send|work|start|writ)\w* (an? |any |your |on )?(new )?(pull|PR|issue|code|patch|work)\w*|(sign|agree to) (the|our|a) (CLA|contributor)|sign(ed)?-?off|DCO|(assigned|approved) (to you|before|by a maintainer)|search (the )?(existing|open|for)|duplicate (issue|report)s?|not accepting|no longer (accept|maintain)\w*)\b/i;
const EMAIL = /(?<![\w.+-])[\w.+-]{1,64}(?:@|\s?(?:\[at\]|\(at\))\s?)[\w-]+(?:(?:\.|\s?(?:\[dot\]|\(dot\))\s?)[\w-]+)+/i;
const PAGE = /https:\/\/[^\s)>\]"'`]+/g;
const NOBODY = /@(example|test|localhost)\b|^(no-?reply|you|name|user)@|users\.noreply/i;

function listing(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

function read(dir: string, file: string): string | undefined {
  const path = join(dir, file);
  const st = lstatSync(path, { throwIfNoEntry: false });
  return st?.isFile() && st.size <= MOST ? readFileSync(path, "utf8") : undefined;
}

const short = (text: string): string => {
  // As it reads on a page: no links' addresses, no stars.
  const t = plain(text).replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`]{1,3}(?=\S)|(?<=\S)[*_`]{1,3}/g, "").replace(/\s+/g, " ").trim();
  return t.length > 220 ? `${t.slice(0, 217).trimEnd()}...` : t;
};

/** Where a security file says to send a report. */
export function contactIn(text: string): { to: string; line: number } | undefined {
  const all = sentencesOf(text).map((s) => ({ ...s, told: /\b(report\w*|e-?mail|contact|send|disclos\w+|reach|form)\b/i.test(`${s.text} ${s.under}`) }));
  for (const s of all.filter((x) => x.told)) {
    const mail = EMAIL.exec(s.text)?.[0];
    if (mail && !NOBODY.test(mail)) return { to: plain(mail).replace(/\s?(\[at\]|\(at\))\s?/i, "@").replace(/\s?(\[dot\]|\(dot\))\s?/gi, "."), line: s.line };
    for (const page of s.text.match(PAGE) ?? []) {
      if (/\/security\/advisories|hackerone\.com|bugcrowd\.com|huntr\.(dev|com)|intigriti\.com|\/(security|vulnerab|responsible|disclosure|bug-?bounty|report)[\w/-]*/i.test(page)) return { to: plain(page).replace(/[.,;]+$/, ""), line: s.line };
    }
  }
  return undefined;
}

/** Read the rules of the repo in `dir`: a copy of what Git tracks. */
export function readRules(dir: string): ProjectRules {
  const rules: ProjectRules = { files: [], lines: [], issues: { blank: true } };
  const found: Record<OnAi | "security" | "first", RuleLine[]> = { no: [], unclear: [], terms: [], else: [], security: [], first: [] };
  for (const place of PLACES) {
    for (const name of listing(join(dir, place))) {
      if (!ABOUT.test(name)) continue;
      const file = place ? `${place}/${name}` : name;
      const text = read(dir, file);
      if (text === undefined) continue;
      const kind = name.replace(/\..*$/, "").toLowerCase();
      if (kind !== "readme") rules.files.push(file);
      for (const s of sentencesOf(text)) {
        const line = (about: RuleLine["about"]): RuleLine => ({ file, line: s.line, text: short(s.text), about });
        const ai = onAi(s);
        // A readme is mostly about the app, and a file for coding agents about working in the project. Outside
        // of a readme's part on contributing, only a plain no to AI counts there.
        const asks = kind === "readme" ? /contribut|pull request|\bAI[- ](polic|contribut|assist|disclos)/i.test(`${s.under} ${s.heading ? s.text : ""}`) : !/^(agents|claude)$/.test(kind);
        if (ai && ai !== "else" && (asks || (ai === "no" && !ELSE.test(s.text) && (kind === "readme" ? GIVEN : HELP).test(withoutCode(s.text)) && (kind === "readme" || NOT.test(s.text))))) found[ai].push(line("ai"));
        else if (/^(agents|claude|readme)$/.test(kind)) continue;
        else if (SECURITY.test(s.text) && TELLS.test(s.text)) found.security.push(line("security"));
        else if (FIRST.test(s.text) && !/^before\b.*:$|\||^no\b.*\b(required|needed)\b/i.test(s.text)) found.first.push(line("first"));
        else if (ai) found.else.push(line("ai"));
      }
      if (kind === "security" && !rules.contact) {
        const contact = contactIn(text);
        if (contact) rules.contact = { ...contact, file };
      }
    }
  }
  // One line that allows it answers for the ones that don't say. A no is a no.
  const off = found.no[0] ?? (found.terms.length ? undefined : found.unclear[0]);
  if (off) rules.noAi = off;
  // The same rule is often in more than one file.
  const seen = new Set<string>();
  const some = (list: RuleLine[], most: number) => list.filter((l) => !seen.has(l.text.toLowerCase()) && seen.add(l.text.toLowerCase())).slice(0, most);
  rules.lines = [...some([...found.no, ...found.unclear, ...found.terms, ...found.else], Infinity), ...some(found.security, 2), ...some(found.first, 2)];

  const templates = ".github/ISSUE_TEMPLATE";
  const names = listing(join(dir, templates));
  const settings = names.find((n) => /^config\.ya?ml$/i.test(n));
  if (settings && /^\s*blank_issues_enabled\s*:\s*false\b/m.test(read(dir, `${templates}/${settings}`) ?? "")) rules.issues.blank = false;
  const forms = names.filter((n) => n !== settings && /\.(md|ya?ml)$/i.test(n));
  const bug = forms.find((n) => /bug|defect|problem/i.test(n)) ?? forms.find((n) => /issue|report/i.test(n));
  if (bug) rules.issues.template = { name: bug, form: !/\.md$/i.test(bug) };
  if (existsSync(join(dir, templates))) rules.files.push(templates);
  return rules;
}

const SAYS: Record<RuleLine["about"], string> = { ai: "On AI", security: "On security reports", first: "Before you send something" };

/** For the terminal. */
export function sayRules(rules: ProjectRules): string[] {
  // A line of the readme counts too, also when it's the only file there is.
  if (!rules.lines.length) return !rules.files.length ? ["The project has no contributing or security file."] : [`Read ${rules.files.join(", ")}: nothing in there about AI, security reports or what to do first.`];
  return ["What the project asks of contributors:", ...rules.lines.map((l) => `  ${SAYS[l.about]}: "${l.text}" (${l.file} line ${l.line})`), ...(rules.noAi ? ["  So AI stays off for this repo."] : [])];
}
