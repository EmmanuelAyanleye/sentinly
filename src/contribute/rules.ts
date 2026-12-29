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
  /** The line that says AI help isn't wanted. AI stays off for this repo. */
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
      out.push({ text: heading[2]!, line: i + 1, under: headings.slice(0, -1).filter(Boolean).join(" / ") });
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

const AI = /\b(AI|A\.I\.|LLMs?|GPT(-?\d\S*)?|ChatGPT|Copilot|Claude|Gemini|Cursor|generative|machine[- ]generated|artificial intelligence|(large )?language models?|coding (agents?|assistants?)|vibe[- ]cod\w+|AI[- ]\w+)\b/;
/** Not wanted, whatever words it's in. */
const NOT = /\b(no|not|never|don'?t|do not|cannot|can'?t|won'?t|ban(s|ned)?|prohibit(s|ed)?|forbid(s|den)?|reject(s|ed)?|refuse[sd]?|declined?|disallow(s|ed)?|unwelcome|closed (without|immediately|on sight)|against|zero[- ]tolerance|refrain|avoid)\b/i;
const HELP = /\b(contribut\w+|pull requests?|PRs?|issues?|reports?|patch(es)?|submi\w+|code|commits?|content|text|comments?|accept\w*|allow\w*|use|using|used|welcome|generated|written|assisted)\b/i;
/** Wanted on terms, or a ban on something narrower than AI itself. */
const TERMS = /\b(unless|without (disclos|review|understand|read|test|check|a human|human|say|tell|mention|attribut)\w*|undisclosed|unreviewed|untested|low[- ]?(effort|quality)|slop|solely|only|entirely|fully|blindly|must (disclose|say|mention|review|understand)|please (disclose|say|mention)|disclose|as long as|if you|is fine|are fine|is ok(ay)?|are ok(ay)?|is allowed|are allowed|are welcome|is welcome|not (banned|prohibited|forbidden|against)|don'?t (mind|ban|prohibit|forbid)|no (problem|issue|objection|restriction)s?)\b/i;
/** About a feature of the app, or about training on its code. */
const ELSE = /\b(train(ing|ed)?|feature|our (AI|LLM)|the (AI|LLM|model) (will|can|may|is|does)|model weights|API keys?|provider)\b/i;

/** "no", "terms" or undefined when it isn't a rule on AI help. */
export function onAi(s: Sentence): "no" | "terms" | undefined {
  const about = AI.test(s.text) || (AI.test(s.under) && /\b(it|them|these|this|such)\b/i.test(s.text));
  if (!about || !HELP.test(s.text) || ELSE.test(s.text)) return undefined;
  if (TERMS.test(s.text)) return "terms";
  return NOT.test(s.text) ? "no" : undefined;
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
  const found: Record<"no" | "terms" | "security" | "first", RuleLine[]> = { no: [], terms: [], security: [], first: [] };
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
        // A file for coding agents is about working in the project, so its "don'ts" are about how. Only a plain no to AI counts there.
        if (ai && !(ai === "terms" && /^(agents|claude)$/.test(kind))) found[ai].push(line("ai"));
        else if (/^(agents|claude|readme)$/.test(kind)) continue;
        else if (SECURITY.test(s.text) && TELLS.test(s.text)) found.security.push(line("security"));
        else if (FIRST.test(s.text) && !/^before\b.*:$|\||^no\b.*\b(required|needed)\b/i.test(s.text)) found.first.push(line("first"));
      }
      if (kind === "security" && !rules.contact) {
        const contact = contactIn(text);
        if (contact) rules.contact = { ...contact, file };
      }
    }
  }
  if (found.no[0]) rules.noAi = found.no[0];
  // The same rule is often in more than one file.
  const seen = new Set<string>();
  const some = (list: RuleLine[], most: number) => list.filter((l) => !seen.has(l.text.toLowerCase()) && seen.add(l.text.toLowerCase())).slice(0, most);
  rules.lines = [...some(found.no, 1), ...some(found.terms, 2), ...some(found.security, 2), ...some(found.first, 2)];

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
  if (!rules.files.length) return ["The project has no contributing or security file."];
  if (!rules.lines.length) return [`Read ${rules.files.join(", ")}: nothing in there about AI, security reports or what to do first.`];
  return ["What the project asks of contributors:", ...rules.lines.map((l) => `  ${SAYS[l.about]}: "${l.text}" (${l.file} line ${l.line})`), ...(rules.noAi ? ["  So AI stays off for this repo."] : [])];
}
