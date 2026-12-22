// Is an action that works without signing in meant to? Worked out from what the project says about
// it: its docs and OpenAPI description, the route's own code, and the pages that call it.
//
// A missing sign-in check is never proof by itself, since that's also what a hole looks like. Only
// an outright statement about this very route makes a sure "public", and only when nothing in it
// limits who, or says it isn't meant to stay. Anything weaker, like a page that calls it, leaves the
// guess unsure, and so do signs that disagree. An unsure action counts as not public.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { parse } from "yaml";
import { shapeOf } from "../actions/types.js";
import { splitAction } from "../auth/template.js";

export interface PublicGuess {
  public: boolean;
  confidence: "high" | "low";
  reason: string;
}

/** What the run saw of an action when signed out. */
export interface SeenOpen {
  /** The answer had fields that look private, like an email or a phone number. */
  privateFields?: boolean;
}

/**
 * says: names this action, and says it outright. named: its own path has a plain word for it, like
 * /health, which is enough when nothing points the other way. suggests: points one way, but could be
 * read another. doubts: whatever it says is limited, or not meant to stay, so nothing makes it sure.
 * fits: agrees with a decision, and decides nothing.
 */
type Weight = "says" | "named" | "suggests" | "doubts" | "fits";
export interface Sign {
  side: "public" | "private";
  weight: Weight;
  reason: string;
}

const SKIP = new Set(["node_modules", "dist", "build", "out", "vendor", "sentinly", "coverage", "test", "tests", "__tests__", "__mocks__", "e2e", "venv", "__pycache__"]);
const TESTS = /\.(test|spec|e2e|stories)\.[a-z]+$/;

function filesIn(dir: string, wanted: RegExp, max: number, out: string[] = [], depth = 0): string[] {
  if (depth > 8 || out.length >= max || !existsSync(dir)) return out;
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith(".") || out.length >= max) continue;
    const path = join(dir, name);
    const st = statSync(path, { throwIfNoEntry: false });
    if (st?.isDirectory()) {
      if (!SKIP.has(name)) filesIn(path, wanted, max, out, depth + 1);
    } else if (st && wanted.test(name) && !TESTS.test(name) && st.size < 400_000) out.push(path);
  }
  return out;
}

/** "/jobs/:id" and "/jobs/{id}?page=1" as one spelling. */
const placeholders = (path: string) => path.replace(/[?#].*$/, "").replace(/:([A-Za-z_]\w*)/g, "{$1}");
const shape = (method: string, path: string) => shapeOf(method.toUpperCase(), placeholders(path));

// ---------- the route's own code ----------

interface RouteCode {
  file: string;
  /** The sign-in check in front of it, on the route or put on everything after it: requireAuth. */
  guard?: string;
  handler: string;
  /** Comments right above it, after it and inside it. */
  comments: string[];
}

/** Worked out the first time it's asked for. A big project has thousands of routes, and a run asks about a few. */
function once<T>(make: () => T): () => T {
  let made: { value: T } | undefined;
  return () => (made ??= { value: make() }).value;
}

/** The first of these sorted numbers that's over `x`, by its place. */
function firstOver(list: number[], x: number): number {
  let [low, high] = [0, list.length];
  while (low < high) {
    const mid = (low + high) >> 1;
    if (list[mid]! > x) high = mid;
    else low = mid + 1;
  }
  return low;
}

const ROUTE = /\b(?:app|router|api|server|fastify|\w*[rR]outer|\w+Routes)\s*\.\s*(get|post|put|patch|delete)\s*\(\s*(["'`])(\/[^"'`]*)\2/g;

/** Past a string or a comment that starts at `i`, or `i` itself. A quote in plain text ends with its line. */
function past(code: string, i: number): number {
  const ch = code[i]!;
  if (ch === "/" && (code[i + 1] === "/" || code[i + 1] === "*")) {
    const end = code.indexOf(code[i + 1] === "/" ? "\n" : "*/", i + 2);
    return end === -1 ? code.length : code[i + 1] === "/" ? end : end + 1;
  }
  if (ch !== '"' && ch !== "'" && ch !== "`") return i;
  for (i++; i < code.length && code[i] !== ch; i++) {
    if (code[i] === "\\") i++;
    else if (ch !== "`" && code[i] === "\n") break;
  }
  return i;
}

/** Where the bracket opened at `from` closes, minding strings and comments. One that never does stops at `max`. */
function closing(code: string, from: number, max = 50_000): number {
  let depth = 0;
  const end = Math.min(code.length, from + max);
  for (let i = from; i < end; i++) {
    const ch = code[i]!;
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) {
      if (--depth === 0) return i;
    } else i = past(code, i);
  }
  return end;
}

/** Where every "{" of a file closes, in one go. */
function braces(code: string): Map<number, number> {
  const out = new Map<number, number>();
  const open: number[] = [];
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "{") open.push(i);
    else if (code[i] === "}") {
      const at = open.pop();
      if (at !== undefined) out.set(at, i);
    } else i = past(code, i);
  }
  return out;
}

/** The pieces between commas that aren't inside brackets or strings. */
function args(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if ("([{".includes(ch)) i = closing(text, i);
    else if (ch === ",") {
      out.push(text.slice(start, i));
      start = i + 1;
    } else i = past(text, i);
  }
  out.push(text.slice(start));
  return out.map((a) => a.trim()).filter(Boolean);
}

/** The comments in a piece of code. Lines of // one after another are one comment. */
function commentsOf(code: string): string[] {
  const out: string[] = [];
  let last = -1;
  for (let i = 0; i < code.length; i++) {
    const end = past(code, i);
    if (code[i] === "/" && end > i) {
      const line = code[i + 1] === "/";
      const text = code.slice(i + 2, line ? end : end - 1).replace(/\n\s*\*?/g, " ").replace(/^[\s*]+/, "").trim();
      if (line && last >= 0 && !code.slice(last, i).trim()) out.push(`${out.pop()} ${text}`);
      else out.push(text);
      last = line ? end : -1;
    }
    i = end;
  }
  return out;
}

/** The comment lines that end right above a position. */
function commentAbove(code: string, at: number): string {
  const out: string[] = [];
  let end = at > 0 ? code.lastIndexOf("\n", at - 1) : -1;
  while (end > 0 && out.length < 100) {
    const start = code.lastIndexOf("\n", end - 1) + 1;
    const line = code.slice(start, end);
    if (!/^\s*(\/\/|\/?\*)/.test(line)) break;
    out.push(line.replace(/^\s*(\/\/|\/?\*+\/?)\s?/, "").replace(/\s*\*\/\s*$/, ""));
    end = start - 1;
  }
  return out.reverse().join(" ").trim();
}

function routesIn(sources: Map<string, string>): Map<string, () => RouteCode> {
  const all = [...sources.values()].join("\n");
  // Where each name is first given a function, for handlers written somewhere else.
  const made = once(() => {
    const out = new Map<string, number>();
    for (const m of all.matchAll(/\bfunction\s+([\w$]+)\s*\(|(?<![\w$])([\w$]+)\s*[=:]\s*(?:async\s*)?(?:function\s*)?\(/g)) {
      const name = m[1] ?? m[2]!;
      if (!out.has(name)) out.set(name, m.index + m[0].length);
    }
    return out;
  });
  const out = new Map<string, () => RouteCode>();
  for (const [file, code] of sources) {
    // A guard put on everything after it in this file: router.use(requireAuth).
    const forAll = once(() => {
      for (const u of code.matchAll(/\b\w+\s*\.\s*use\(\s*(?!["'`])([^\n]{0,2000})\)/g)) {
        const guard = args(u[1]!).map(guardName).find(Boolean);
        if (guard) return { at: u.index, guard };
      }
      return undefined;
    });
    for (const m of code.matchAll(ROUTE)) {
      const key = shape(m[1]!, m[3]!);
      if (out.has(key)) continue;
      out.set(key, once(() => {
        const open = code.indexOf("(", m.index);
        const end = closing(code, open);
        const parts = args(code.slice(open + 1, end)).slice(1);
        let handler = parts.at(-1) ?? "";
        const named = /^(?:[\w$]+\.)*([A-Za-z_$][\w$]*)$/.exec(handler)?.[1];
        const at = named === undefined ? undefined : made().get(named);
        // From its name, so the comments in it count too.
        if (at !== undefined) handler = all.slice(at, closing(all, all.indexOf("{", at)));
        const before = forAll();
        const guard = before && before.at < m.index ? before.guard : parts.slice(0, -1).map(guardName).find(Boolean);
        const after = /^\)[;\s]*?\/\/([^\n]*)/.exec(code.slice(end, end + 500).split("\n")[0]!)?.[1]?.trim();
        const comments = [commentAbove(code, m.index), after ?? "", ...(at === undefined ? [] : [commentAbove(all, at)]), ...commentsOf(handler)].filter(Boolean);
        return { file, ...(guard ? { guard } : {}), handler, comments };
      }));
    }
  }
  return out;
}

const GUARD = /((signed|logged|authed)_?-?in|require\w*(auth|user|login|session|sign|role|admin|account|employer|member|customer|staff|owner)|is_?auth|auth(enticate|enticated|orize|orized|guard|required|only|middleware)|^\W*auth\b|ensure\w*(auth|login|user)|protect|verify_?(token|jwt|session|user)|check_?(auth|token|session|user)|passport\.authenticate|admin_?only|only_?admin|jwt|with_?(auth|user))/i;
const NOT_GUARD = /optional|limit|throttle|maybe|try_?auth|attach|load_?user|csrf/i;
/** The name of a sign-in check, if that's what this is: requireAuth(db) is, rateLimit(5) isn't. */
const guardName = (code: string): string | undefined => {
  const name = code.slice(0, 200).split("(")[0]!;
  return GUARD.test(name) && !NOT_GUARD.test(name) ? /^[\w$.]+/.exec(name)?.[0] : undefined;
};
const CHECKS_USER = /!\s*(req|request|ctx|c|res\.locals)\s*\??\.\s*(user|session|auth|account|state\.user)\b|\b401\b|\bunauthori[sz]ed\b/i;

// ---------- what words say ----------

const SIGNING_IN = String.raw`(?:auth\w*|log-?in|sign-?in|account|signing in|logging in|registration)`;
const ANYONE = String.raw`(?:anyone|everyone|anybody|everybody|the public|(?:any )?visitors?|guests?)`;
const NEEDED = "(?:needed|required|necessary)";
/** Words that say outright that nobody has to sign in. Whether they mean it is up to the words around them. */
const OUTRIGHT = new RegExp(
  [
    String.raw`\b${ANYONE} (?:can|may)\b`,
    String.raw`\b(?:open|available|accessible|visible) to ${ANYONE}\b`,
    String.raw`\b(?:is|are) (?:public )?for ${ANYONE}\b`,
    String.raw`\b(?:needs?|requires?) no ${SIGNING_IN}\b`,
    String.raw`\bno ${SIGNING_IN} (?:is )?${NEEDED}\b`,
    String.raw`\b${SIGNING_IN} (?:is |are )?(?:not|isn['’]t|aren['’]t) ${NEEDED}\b`,
    String.raw`\b(?:does not|doesn['’]t|do not|don['’]t) (?:need|require) (?:an? )?${SIGNING_IN}\b`,
    String.raw`\bwithout (?:an? |any )?${SIGNING_IN}\b`,
    String.raw`\bpublic (?:on purpose|by design)\b`,
    String.raw`\bis public(?= *(?:[.,;:!)]|$))`,
  ].join("|"),
  "gi",
);
/** The same, said in fewer words that could be about something else. */
const LOOSELY = new RegExp(String.raw`\bpublic(?:ly)?\b|\b${ANYONE}\b|\b(?:signed|logged)[- ]out\b|\bunauthenticated\b|\bno ${SIGNING_IN}\b`, "i");
/** Public words that look like a limit. Whoever has the link still doesn't sign in. */
const TOGETHER = new RegExp(String.raw`\bno ${SIGNING_IN}\b|\b(?:signed|logged)[- ]in or (?:not|(?:signed |logged )?out)\b|\bread[- ]only\b|\bwith the (?:link|url)\b|\bnot an? (?:hole|bug|mistake|oversight|accident)\b`, "gi");

const PEOPLE = String.raw`(?:accounts?|members?|membership|teams?|staff|users?|customers?|clients?|partners?|employees?|colleagues?|admin\w*|owners?|subscribers?|moderators?|managers?|authenticated|authori[sz]ed|(?:signed|logged)[- ]in|registered|company|organi[sz]ations?|internal|private)`;
/** A limit on who, or a "no": any of these in the same sentence, and it isn't a plain yes for everyone. */
const LIMIT = new RegExp(
  String.raw`\b(?:not|never|cannot|neither|nor|no[- ]?one|nobody|none|nothing|dont|cant|wont|isnt|arent|unless|except|only|if|when|once|after|but|however|though|although|unlike|instead|who|whom|whose|with|their|theirs|they|own|your|yours|mine|${PEOPLE}|approved|verified|invited|roles?|permissions?|tokens?|sessions?|keys?|here|inside|office|vpn|intranet|localhost|locally|sign(?:ed|ing)?[- ]up|auth\w*|log-?ins?|sign-?ins?|network|fail\w*|reject\w*|refus\w*|den(?:y|ies|ied)|forbid\w*|errors?|block\w*|redirect\w*|40[13]|check\w*|protect\w*|guard\w*|secur\w*|requir\w*)\b|n['’]t\b`,
  "i",
);
/** It works that way now, and somebody means to change it, or thinks it's wrong. */
const REGRET = /\?|~~|\b(was|were|used to|old|legacy|deprecated|unused|remov\w*|v\d+|dev|development|staging|sandbox|preview|tests?|lock\w*|scary|todo|fixme|xxx|hack|tbd|bugs?|holes?|fix(es|ed|ing)?|before|until|yet|for now|right now|currently|at the moment|temporar\w*|later|soon|eventually|someday|still|wip|wrong|problems?|bad|mistakes?|accident\w*|oops|careful|warning|danger\w*|risk\w*|unsafe|insecure|leak\w*|expos\w*|vulnerab\w*|missing|forgot\w*|shouldn?|needs?|ought|supposed|debug\w*|demo|testing)\b/i;
/** Who it's for, when that isn't everyone. */
const RESTRICTS = new RegExp(
  String.raw`\b(?:not|never|isn['’]t|aren['’]t) (?:be |meant to be |meant for |for |open to |visible to )?(?:public|${ANYONE})\b|\b${PEOPLE}[- ]only\b|\bonly (?:for |to |by |visible to |available to |open to )?(?:the |an? |signed[- ]in )?${PEOPLE}\b|^\W*(?:admin\w*|staff|internal|private)\b|\b${ANYONE} \(?(?:else|with(?! the (?:link|url)\b)|who|whose|that|in|at|from|of|inside|within|you|we|having|using|signed|logged|on(?! purpose))\b`,
  "i",
);
/** What may stand in the same clause as a statement: it adds nothing to who it's for. */
const FILLER = /\b(it|this|that|these|they|the|a|an|is|are|be|routes?|endpoints?|actions?|calls?|works?|can|used?|called|read|opened|and|or|both|all|also|so|for|to|see|browse|get|post|put|patch|delete|intentional(ly)?|deliberate(ly)?|on purpose|by design)\b/gi;
const clauses = (text: string) => text.split(/[,;:()!.]+|\s[-–—]+\s/).map((c) => c.trim()).filter(Boolean);
/**
 * Does this clause say it, and nothing else? "Attackers can call it without an account" has the
 * words and means something else. What anyone can do may be anything: "anyone can browse jobs".
 */
function plain(clause: string): boolean {
  if (new RegExp(`^${ANYONE} (can|may)\\b`, "i").test(clause)) return true;
  return clause !== bare(clause) && !/\w/.test(bare(clause).replace(FILLER, " "));
}
const bare = (text: string) => text.replace(OUTRIGHT, " ").replace(TOGETHER, " ");
/** Does this limit who it's for, or say it isn't meant to stay? */
const doubtful = (text: string) => RESTRICTS.test(text) || REGRET.test(bare(text));
const limited = (text: string) => doubtful(text) || LIMIT.test(bare(text));

const ONE_STATEMENT = new RegExp(
  String.raw`(?:${OUTRIGHT.source}|\bsigned[- ]in or (?:not|(?:signed )?out)\b|\b(?:is |are )?(?:public(?:ly)?|open)(?: (?:access|accessible|available|routes|endpoints|actions|pages))?\b|\b(?:for )?${ANYONE}\b|\banonymous\b|\bunauthenticated\b|\b(?:signed|logged)[- ]out\b|\bno ${SIGNING_IN}\b|\bnot ${NEEDED}\b|\bon purpose\b|\bby design\b)`,
  "iy",
);
/** Is this "Public, no login" and nothing more? Any other word in it could change what it means. */
function states(text: string): boolean {
  let i = 0;
  let found = false;
  while (i < text.length) {
    const gap = /[\s,;.:/&()–—-]+|(?:and|or)\b/iy;
    gap.lastIndex = ONE_STATEMENT.lastIndex = i;
    if (gap.test(text)) i = gap.lastIndex;
    else if (ONE_STATEMENT.test(text) && ONE_STATEMENT.lastIndex > i) [i, found] = [ONE_STATEMENT.lastIndex, true];
    else return false;
  }
  return found;
}

/** A comment that owns up to a missing check, whatever else it says. */
const ADMITS = /\b(HOLE|insecure|vulnerab\w+|security (bug|issue|problem))\b|\b(TODO|FIXME|XXX|BUG|HACK)\b.{0,80}\b(auth\w*|sign|signed|log ?in|permission|guard|protect|check)\b|\b(missing|forgot|needs?|should (have|need|require)|must (have|need|require))\b.{0,30}\b(auth\w*|sign-?in|log-?in|guard|permission)\b/i;
const ON_PURPOSE = /\b(public|open|works signed out)\b[^.]{0,30}\b(on purpose|by design|intentional(ly)?|deliberate(ly)?)\b|\b(intentional|deliberate)ly (public|open)\b/i;
const sentences = (text: string) => text.split(/(?<=[.!?])\s+/);
/** "Public: the shop window", or "This is public on purpose". */
function saysPublic(comment: string): boolean {
  if (limited(comment)) return false;
  return clauses(comment).some((c, i) => (i === 0 && /^public( (route|endpoint))?$/i.test(c)) || (ON_PURPOSE.test(c) && !/^(is|are) /i.test(c) && !/\w/.test(bare(c).replace(FILLER, " ").replace(/\b(public|open|works|signed out|not|mistake)\b/gi, " "))));
}

/** What a route's own comments say about who it's for. */
function commentSign(route: RouteCode): Sign | undefined {
  const { file, comments } = route;
  if (comments.some((c) => ADMITS.test(bare(c)))) return { side: "private", weight: "says", reason: `a comment in ${file} says a check is missing` };
  if (comments.some((c) => RESTRICTS.test(c) || (LOOSELY.test(c) && REGRET.test(bare(c))))) return { side: "private", weight: "doubts", reason: `a comment in ${file} limits who it's for, or says it isn't meant to stay this way` };
  const said = comments.flatMap(sentences);
  if (said.some(saysPublic)) return { side: "public", weight: "says", reason: `a comment in ${file} says it's public on purpose` };
  return said.some((c) => LOOSELY.test(c) && !limited(c)) ? { side: "public", weight: "suggests", reason: `a comment in ${file} says it's for anyone` } : undefined;
}

// ---------- what the docs say ----------

/** Starts like a yes for everyone. */
const PUBLIC_CELL = new RegExp(String.raw`^(?:${ANYONE}|public|open|anonymous|(?:signed|logged)[- ]out|unauthenticated|no ${SIGNING_IN})\b`, "i");
const WHO = /^(who|auth\w*|access|caller|roles?|requires?|permissions?|log-?in|sign-?in|allowed)\b/i;
/** Under these, "None" and "No" mean no sign-in. Under "Who", they mean nobody. */
const ABOUT_AUTH = /^(auth\w*|requires?|log-?in|sign-?in)\b/i;
const TEXT_PRIVATE = /\b(requires?|needs?|must|only)\b[^.]{0,30}\b(auth\w*|sign\w*|log\w*|session|token|account|admins?|staff|owner)\b|\b(signed|logged)[- ]in\b|\b(holes?|bugs?|vulnerab\w+|insecure|should)\b|\b401\b/i;
/** A file about what's wrong, like HOLES.md. */
const ABOUT_WRONGS = /holes?|todo|issues|problems|vulnerab|findings|pentest/i;

const NAMED = /\b(GET|POST|PUT|PATCH|DELETE) (\/[^\s`"'|),]*)/g;
const named = (t: string) => [...t.matchAll(NAMED)].map((m) => [m[1]!, m[2]!] as [string, string]);
/** The words around the routes: a path with "users" or "login" in it says nothing about who. */
const wordsIn = (t: string) => t.replace(NAMED, " ").replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
const quote = (words: string) => (/^[\w ,'’-]{1,40}$/.test(words) ? ` "${words}"` : "");

interface DocPart {
  kind: "heading" | "row" | "text" | "code" | "gap";
  text: string;
}

/** A document in the parts that belong together: a paragraph or list item is one, however many lines it's on. */
function partsOf(text: string): DocPart[] {
  const out: Array<{ kind: DocPart["kind"]; lines: string[] }> = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      out.push({ kind: "gap", lines: [] });
    } else if (fenced) out.push({ kind: "code", lines: [line] });
    else if (!line.trim()) out.push({ kind: "gap", lines: [] });
    else if (/^\s*#+\s/.test(line)) out.push({ kind: "heading", lines: [line] });
    else if (/^\s*\|/.test(line)) out.push({ kind: "row", lines: [line] });
    // A new list item, or a line that starts with a route, is about something else than the one before.
    else if (out.at(-1)?.kind === "text" && !/^\s*([-*+]|\d+[.)])\s/.test(line) && !/^\W*(GET|POST|PUT|PATCH|DELETE) \//.test(line)) out.at(-1)!.lines.push(line.trim());
    else out.push({ kind: "text", lines: [line] });
  }
  return out.map(({ kind, lines }) => ({ kind, text: lines.join(" ") }));
}

function docSigns(docs: Array<{ name: string; text: string }>, prefix: string): Map<string, Sign[]> {
  const found = new Map<string, Map<string, Sign>>();
  const add = ([method, path]: [string, string], sign: Sign) => {
    for (const p of new Set([path, ...(prefix && path.startsWith(`${prefix}/`) ? [path.slice(prefix.length)] : [])])) {
      const key = shape(method, p);
      const signs = found.get(key) ?? new Map<string, Sign>();
      found.set(key, signs.set(`${sign.side}|${sign.weight}|${sign.reason}`, sign));
    }
  };
  for (const { name, text } of docs) {
    const doubt: Sign = { side: "private", weight: "doubts", reason: `${name} limits who it's for, or says it isn't meant to stay this way` };
    const wrongs = ABOUT_WRONGS.test(basename(name));
    let who = -1;
    let auth = false;
    let header = false;
    let heading = false;
    // "Public, no login." on a line of its own covers the list or the table right under it.
    let section = "";
    for (const part of partsOf(text)) {
      if (part.kind === "gap") continue;
      const row = part.kind === "row";
      const cells = row ? part.text.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()) : [];
      if (!row) [who, header] = [-1, false];
      const actions = named(part.text);
      if (!actions.length) {
        if (row) {
          if (cells.every((c) => /^:?-*:?$/.test(c))) continue;
          who = cells.findIndex((c) => WHO.test(wordsIn(c)));
          auth = who >= 0 && ABOUT_AUTH.test(wordsIn(cells[who]!));
          header = doubtful(wordsIn(cells.join(". ")));
          continue;
        }
        const words = wordsIn(part.text).replace(/^[#>\s+-]+/, "");
        if (part.kind === "heading") heading = doubtful(words);
        section = part.kind !== "code" && states(words) && !/^open\W*$/i.test(words) ? words.replace(/[\s.:]+$/, "") : "";
        continue;
      }
      const sayable = !wrongs && !heading && !header;
      const sure = (sign: Sign): Sign => (sign.side === "public" && sign.weight === "says" && !sayable ? doubt : sign);
      const under: Sign | undefined = section ? sure({ side: "public", weight: "says", reason: `${name} says${quote(section) || " it's public"}` }) : undefined;
      if (row) {
        // A table row is about the action it names first. Others may come up in its text.
        const at = cells.findIndex((c) => named(c).length);
        const cell = who >= 0 && who !== at ? wordsIn(cells[who] ?? "") : "";
        const rest = wordsIn(cells.filter((_, i) => i !== who || who === at).join(". "));
        let signs: Sign[];
        if (!cell || /^(-|—|–|n\/a)$/i.test(cell)) signs = under ? [limited(rest) ? doubt : under] : prose(name, cells.join(". "));
        else if (/~~|[^*]\*$|[†‡¹²³]$/.test(cells[who]!) && !/^\*/.test(cells[who]!)) signs = [doubt];
        else if (states(cell) || (auth && /^(no|none)$/i.test(cell))) signs = [doubtful(rest) || limited(wordsIn(cells[at]!)) ? doubt : { side: "public", weight: "says", reason: `${name} says${quote(cell) || " it's for anyone"}` }];
        else if (/^(no|none|not|\?+)(?!\w)/i.test(cell) || REGRET.test(cell)) signs = [doubt];
        else if (PUBLIC_CELL.test(cell) && (!limited(cell) || /^[\w -]+?\s*([,/&+]|and\b)/i.test(cell))) signs = [{ side: "public", weight: "suggests", reason: `${name} says${quote(cell) || " it's for anyone"}` }];
        else signs = [{ side: "private", weight: "says", reason: `${name} says who it's for:${quote(cell) || " not anyone"}` }];
        for (const action of named(cells[at]!)) for (const s of signs) add(action, sure(s));
        continue;
      }
      const whole = wordsIn(part.text);
      const [unsaid, unmeant] = [limited(whole) || TEXT_PRIVATE.test(bare(whole)), doubtful(whole)];
      for (const sentence of part.text.split(/(?<=[.;!?])\s+(?!`?(?:GET|POST|PUT|PATCH|DELETE) \/)/)) {
        const about = named(sentence);
        if (!about.length) continue;
        let signs = prose(name, sentence);
        // "GET /a needs no login, unlike GET /b": which of them it's about can't be told.
        const between = about.length > 1 ? sentence.slice(sentence.search(NAMED), sentence.lastIndexOf(about.at(-1)![1])).replace(NAMED, " ").replace(/\band\b|\bor\b|\b(GET|POST|PUT|PATCH|DELETE)\b/g, " ") : "";
        if (/\w/.test(between)) signs = signs.map((s) => (s.weight === "says" && s.side === "public" ? { ...s, weight: "suggests" } : s));
        if (!signs.length && under) signs = [unsaid ? doubt : under];
        else if (unmeant) signs = signs.map((s) => (s.side === "public" ? doubt : s));
        for (const action of about) for (const s of signs) add(action, sure(s));
      }
    }
  }
  return new Map([...found].map(([key, signs]) => [key, [...signs.values()]]));
}

/** A sentence about an action. Only an outright "no sign-in", with no limit in it, says it; the word public may be about anything. */
function prose(name: string, sentence: string): Sign[] {
  const text = wordsIn(sentence);
  const rest = bare(text);
  const open = text.match(OUTRIGHT)?.[0];
  if (TEXT_PRIVATE.test(rest)) return open ? [{ side: "private", weight: "doubts", reason: `${name} says two things about who it's for` }] : [{ side: "private", weight: "says", reason: `${name} says it needs signing in` }];
  const loose = open ?? LOOSELY.exec(text)?.[0];
  if (!loose) return [];
  if (limited(text) || /^\W*(is|are|does|do|did|should|can|why|how) /i.test(sentence)) return [{ side: "private", weight: "doubts", reason: `${name} limits who it's for, or says it isn't meant to stay this way` }];
  return [{ side: "public", weight: open && clauses(text).some((c) => c.match(OUTRIGHT) && plain(c)) ? "says" : "suggests", reason: `${name} says "${loose.toLowerCase()}"` }];
}

const DOES: Record<string, RegExp> = {
  GET: /\b(browse|see|view|read|search|list|look at|check|open)\b/i,
  POST: /\b(add|post|create|submit|send|book|make|leave|write|place)\b/i,
};

/** "Anyone can browse jobs without signing in": no route named, but the thing and what's done with it. */
function wordsAbout(docs: Array<{ name: string; text: string }>): (method: string, thing: string | undefined) => Sign | undefined {
  const said = once(() =>
    docs.flatMap(({ name, text }) =>
      partsOf(text)
        .filter((p) => p.kind !== "code" && p.kind !== "gap")
        .flatMap((p) => sentences(p.text))
        .filter((t) => t.length <= 300 && !named(t).length && LOOSELY.test(t))
        .map((t) => ({ text: t, sign: prose(name, t)[0] }))
        .filter((t) => t.sign?.side === "public"),
    ),
  );
  return (method, thing) => {
    if (!thing || !DOES[method]) return undefined;
    const one = thing.replace(/ies$/, "y").replace(/s$/, "").replace(/[-_]/g, " ");
    if (one.length < 3) return undefined;
    const about = new RegExp(String.raw`\b${escape(one).replace(/y$/, "(y|ie)")}s?\b`, "i");
    const found = said().find((t) => about.test(t.text) && DOES[method]!.test(t.text));
    return found && { ...found.sign!, weight: "suggests" };
  };
}

/** security: [] on an operation says anyone may use it; any other says who may. Left out, it says nothing. */
function openApiSigns(specs: Array<{ name: string; text: string }>, prefix: string): Map<string, Sign[]> {
  const out = new Map<string, Sign[]>();
  for (const { name, text } of specs) {
    let spec: Record<string, any>;
    try {
      spec = parse(text) as Record<string, any>;
    } catch {
      continue;
    }
    if (!spec || typeof spec.paths !== "object" || !spec.paths) continue;
    const bases = [spec.basePath, ...(Array.isArray(spec.servers) ? spec.servers.map((s: any) => String(s?.url ?? "").replace(/^\w+:\/\/[^/]+/, "")) : [])].map((b) => String(b ?? "").replace(/\/+$/, ""));
    for (const [path, item] of Object.entries(spec.paths as Record<string, any>)) {
      for (const [method, op] of Object.entries((item ?? {}) as Record<string, any>)) {
        if (!/^(get|post|put|patch|delete)$/.test(method) || !op) continue;
        const own = Array.isArray(op.security) ? op.security : undefined;
        const security = own ?? (Array.isArray(spec.security) ? spec.security : undefined);
        if (!security) continue;
        // [{}, {cookie: []}] means signing in is optional.
        const open = security.length === 0 || security.some((s: any) => s && Object.keys(s).length === 0);
        if (open && !own) continue;
        const words = [op.summary, op.description].filter((w) => typeof w === "string").join(". ");
        const sign: Sign = open && doubtful(words)
          ? { side: "private", weight: "doubts", reason: `${name} says it needs no sign-in, and then limits who it's for or says it isn't meant to stay this way` }
          : open
          ? { side: "public", weight: "says", reason: `${name} says it needs no sign-in (security: [])` }
          : { side: "private", weight: "says", reason: `${name} says it needs signing in` };
        for (const full of new Set(["", ...bases].map((b) => b + path))) {
          for (const p of new Set([full, ...(prefix && full.startsWith(`${prefix}/`) ? [full.slice(prefix.length)] : [])])) out.set(shape(method, p), [sign]);
        }
      }
    }
  }
  return out;
}

// ---------- the pages that call it ----------

const PAGE_GUARD = /\b(Require|Protect|Private|Guard|Authed|Authenticated|SignedIn|LoggedIn|WithAuth)\w*|\b\w*(AuthGuard|RouteGuard|ProtectedRoute|PrivateRoute)\b|\b(requiresAuth|requireAuth|authRequired)\s*:\s*true\b/;
const PAGE_CHECKS = /\b(useRequire\w+|withAuth\w*|requireUser|requireAuth|getServerSession)\b|\b(navigate|redirect|push|replace)\(\s*["'`]\/?(log-?in|sign-?in)\b|location(\.href)?\s*=\s*["'`]\/?(log-?in|sign-?in)\b/i;
const PRIVATE_PLACE = /(^|[/(])(admin|dashboard|account|settings|profile|portal|console|internal|protected|private|authenticated|manage\w*|billing|my-?\w+|me)([/).]|$)/i;
const PLAIN_PUBLIC = /^(index|home|landing|public|browse|explore|pricing|contact|about|welcome|blog|faq)$/i;
const ROUTER = /\b(createBrowserRouter|createHashRouter|createMemoryRouter|createRouter|useRoutes|RouteObject|VueRouter)\b|<Route\b/;
const VIEW = /\.(tsx|jsx|vue|svelte|html|astro)$/;
/** What's around every page says nothing about any of them. */
const AROUND = /layout|provider|context|shell|header|footer|nav(bar|igation)?$|menu|^(app|main|root|_app|_document|sidebar)$/i;
/** A call that sends a key along: whoever has it may, not anyone. */
const SENDS_KEY = /\b\w*token\w*\b|\bauthori[sz]ation\b|x-api-key|\bbearer\b/i;
const COMMON = new Set(["get", "post", "put", "patch", "delete", "del", "fetch", "request", "load", "list", "create", "update", "send", "call", "api", "run", "then", "async", "await", "return", "const", "function", "data", "save", "submit", "queryFn", "mutationFn", "handler", "onClick", "onSubmit", "useEffect"]);

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const pageName = (file: string) => basename(file).replace(/\.\w+$/, "");

/** Is this place in a router file behind a guard? Undefined when the file has none. Read in one go, since a big router has thousands of routes. */
function guardedParts(code: string): ((at: number) => boolean) | undefined {
  const starts = (re: RegExp) => [...code.matchAll(re)].map((m) => m.index);
  const tags = once(() => {
    // Where each <Route> ends: </Route>, or its own />.
    const ends = new Map<number, number>();
    const open: number[] = [];
    for (const t of code.matchAll(/<Route\b(?:[^<>]|<[^<>]*>)*?(\/)?>|<\/Route>/g)) {
      const end = t.index + t[0].length;
      if (t[0] !== "</Route>") {
        if (t[1]) ends.set(t.index, end);
        else open.push(t.index);
      } else if (open.length) ends.set(open.pop()!, end);
    }
    return { ends, opens: starts(/<Route\b/g), closes: starts(/<\/Route\b/g), nexts: starts(/\/>\s*</g) };
  });
  const objects = once(() => {
    const ends = braces(code);
    return starts(/\{\s*(?:\/\/[^\n]*\n\s*)*(?:path|element|component|children|name|index|lazy)\s*:/g).map((at) => [at, ends.get(at) ?? code.length] as [number, number]);
  });
  const lines = starts(/\n/g);
  const closers = new Map<string, number[]>();
  const around: Array<[number, number]> = [];
  let next = 0;
  const out: Array<[number, number]> = [];
  for (const m of code.matchAll(new RegExp(PAGE_GUARD.source, "g"))) {
    const at = m.index;
    const line = (lines[firstOver(lines, at) - 1] ?? -1) + 1;
    if (/^\s*import\b/.test(code.slice(line, Math.min(at, line + 100))) || /\b(function|const|class)\s+$/.test(code.slice(Math.max(line, at - 30), at))) continue;
    // <RequireAuth> … </RequireAuth>
    if (code[at - 1] === "<") {
      if (!closers.has(m[0])) closers.set(m[0], starts(new RegExp(`</${escape(m[0])}`, "g")));
      const ends = closers.get(m[0])!;
      const end = ends[firstOver(ends, at)];
      if (end !== undefined) out.push([at, end]);
    }
    // <Route element={<RequireAuth />}> … </Route>: from there to where that Route closes.
    const { ends, opens, closes, nexts } = tags();
    const route = opens[firstOver(opens, at) - 1];
    if (route !== undefined && ends.has(route) && !((closes[firstOver(closes, route)] ?? at) < at) && !((nexts[firstOver(nexts, route)] ?? at) < at - 1)) out.push([route, ends.get(route)!]);
    // { path: "dashboard", element: <RequireAuth>…, children: [ … ] }: the whole object, the nearest one around it.
    for (; next < objects().length && objects()[next]![0] <= at; next++) around.push(objects()[next]!);
    while (around.length && around.at(-1)![1] < at) around.pop();
    if (around.length) out.push(around.at(-1)!);
  }
  if (!out.length) return undefined;
  // Joined where they overlap, so one look tells.
  const [from, to]: [number[], number[]] = [[], []];
  for (const [a, b] of out.sort((x, y) => x[0] - y[0])) {
    if (to.length && a <= to.at(-1)!) to[to.length - 1] = Math.max(to.at(-1)!, b);
    else [from[from.length], to[to.length]] = [a, b];
  }
  return (at) => {
    const i = firstOver(from, at) - 1;
    return i >= 0 && at <= to[i]!;
  };
}

/** Remembers what it said about each one. */
function remembered<T>(work: (about: string) => T): (about: string) => T {
  const known = new Map<string, { value: T }>();
  return (about) => {
    if (!known.has(about)) known.set(about, { value: work(about) });
    return known.get(about)!.value;
  };
}

interface Pages {
  /** Pages (or files) that call an action, and whether anyone can open them. Undefined when that can't be told. */
  callers(action: string): Array<{ file: string; open?: boolean }>;
  /** Do the calls to it send a token along? */
  sendsKey(action: string): boolean;
}

function readPages(files: Map<string, string>, prefix: string): Pages {
  const routers = [...files].filter(([, code]) => ROUTER.test(code));
  const guards = new Map(routers.map(([name, code]) => [name, guardedParts(code)]));
  const anyGuard = [...guards.values()].some(Boolean) || [...files].some(([n, code]) => VIEW.test(n) && PAGE_CHECKS.test(code));
  const middleware = [...files].some(([n, code]) => /(^|\/)(middleware|proxy|hooks\.server)\.[cm]?[jt]s$/.test(n) && /auth|session|login|sign/i.test(code));

  /** Can anyone open this page? Undefined when nothing says, or it isn't a page. */
  const openPage = remembered((file): boolean | undefined => {
    const code = files.get(file)!;
    if (PAGE_CHECKS.test(code) || PRIVATE_PLACE.test(file) || (PAGE_GUARD.test(code) && !ROUTER.test(code))) return false;
    const name = pageName(file);
    let seen: boolean | undefined;
    for (const [at, router] of routers) {
      if (at === file) continue;
      for (const m of router.matchAll(new RegExp(String.raw`<${escape(name)}\b|import\(\s*["'\x60][^"'\x60]{0,300}/${escape(name)}(?:\.\w+)?["'\x60]|\b[cC]omponent\s*:\s*${escape(name)}\b|\{\s*${escape(name)}\s*\}(?!\s*from)`, "g"))) {
        seen = seen === true || !guards.get(at)?.(m.index);
      }
    }
    if (seen === false) return false;
    const plain = PLAIN_PUBLIC.test(name) || /(^|\/)public\/[^/]+\.html$/.test(file) && PLAIN_PUBLIC.test(name);
    if (seen) return anyGuard || plain ? true : undefined;
    // Pages by file name, as Next, Nuxt, SvelteKit and Astro have them, or plain HTML.
    if (middleware || routers.length) return undefined;
    if (!/(^|\/)(pages|app|routes)\//.test(file) && !/\.html$/.test(file)) return undefined;
    for (let d = dirname(file); d !== "." && d !== "/"; d = dirname(d)) {
      if ([...files].some(([n, c]) => dirname(n) === d && /(^|\/)(\+?layout|_layout)\.\w+/.test(n) && (PAGE_CHECKS.test(c) || PAGE_GUARD.test(c)))) return false;
    }
    return anyGuard || plain ? true : undefined;
  });
  const isPage = remembered((file) => /(^|\/)(pages|views|screens|app|routes)\//.test(file) || /\.html$/.test(file) || routers.some(([at, code]) => at !== file && new RegExp(String.raw`<${escape(pageName(file))}\b|/${escape(pageName(file))}["'\x60.]`).test(code)));
  const importers = remembered((file) => {
    const name = pageName(file) === "index" ? basename(dirname(file)) : pageName(file);
    const re = new RegExp(String.raw`(?:from|import|require)\s*\(?\s*["'\x60][^"'\x60]{0,300}(?:^|/)${escape(name)}(?:\.\w+)?["'\x60]`);
    return [...files].filter(([n, code]) => n !== file && re.test(code)).map(([n]) => n);
  });
  const usersOf = remembered((name) => {
    const uses = new RegExp(String.raw`(?:\.\s*${escape(name)}\b|\b${escape(name)}\s*\()`);
    return [...files].filter(([, text]) => uses.test(text)).map(([n]) => n);
  });

  /** Every call to an action: the file, and where in it. */
  const callsTo = remembered((action) => {
    const { method, path } = splitAction(action);
    const hole = String.raw`(?:\$\{[^}]{0,200}\}|["'\x60]\s*\+[^+"'\x60]{0,200}\+\s*["'\x60])`;
    const tail = path.split("/").filter(Boolean).map((s) => (s.startsWith("{") ? hole : escape(s))).join("/");
    // Only a base address may come before it: '/employer/jobs' isn't a call to /jobs.
    const re = new RegExp(String.raw`["'\x60](?:\$\{[^}]{0,200}\}|https?://[\w.:-]+)?(?:${escape(prefix)}|/api(?:/v\d+)?)?/${tail}(?=["'\x60?#]|\$\{|["'\x60]?\s*\+\s*(?:q|query|search|params)\b)`, "g");
    const calls: Array<{ file: string; code: string; at: number; after: string }> = [];
    for (const [file, code] of files) {
      if (ROUTER.test(code)) continue;
      for (const m of code.matchAll(re)) {
        const before = code.slice(Math.max(0, m.index - 80), m.index);
        const after = code.slice(m.index + m[0].length, m.index + m[0].length + 220).split(/\n\s*\n|;\s*\n|\b(?:fetch|request|axios)\b/)[0]!;
        const used = /["'`](GET|POST|PUT|PATCH|DELETE)["'`]\s*,\s*$/i.exec(before)?.[1] ?? /\b(get|post|put|patch|delete|del)\s*(?:<[^()]*>)?\s*\(\s*$/i.exec(before)?.[1] ?? /\bmethod\s*[:=]\s*["'`](\w+)/i.exec(after)?.[1] ?? /\bmethod\s*[:=]\s*["'`](\w+)["'`][^<>;]{0,60}$/i.exec(before)?.[1];
        // A link or an image isn't a call to an API, but it opens the same address.
        if ((used ?? "GET").toUpperCase().replace(/^DEL$/, "DELETE") !== method) continue;
        calls.push({ file, code, at: m.index, after });
      }
    }
    return calls;
  });
  const sendsKey: Pages["sendsKey"] = (action) => callsTo(action).some((c) => SENDS_KEY.test(c.after.split(/\n\s*(?:async\s+)?\w+\s*[:(]/)[0]!.replace(/csrf\w*|xsrf\w*/gi, "")));

  const callers: Pages["callers"] = (action) => {
    const starts = new Set<string>();
    {
      for (const { file, code, at } of callsTo(action)) {
        if (VIEW.test(file)) starts.add(file);
        // The function it's in, and who uses that: listJobs: () => request("GET", "/jobs").
        const above = code.slice(Math.max(0, at - 600), at);
        const names = [...above.matchAll(/(?:^|[\n,{;])\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:(?:const|let|var|function)\s+)?([A-Za-z_$][\w$]*)\s*(?:[:=]\s*(?:async\s*)?(?:function\b|\([^()]*\)\s*(?::[^=\n]+)?=>|[\w$]+\s*=>)|\([^()]*\)\s*(?::[^{\n]+)?\{)/g)].map((x) => x[1]!);
        const name = names.at(-1);
        if (!name || COMMON.has(name) || name.length < 4) continue;
        for (const other of usersOf(name)) if (other !== file) starts.add(other);
      }
    }
    // From a component or a hook up to the pages that show it.
    const out = new Set<string>();
    const done = new Set<string>();
    let level = [...starts];
    for (let hop = 0; hop < 4 && level.length; hop++) {
      const next: string[] = [];
      for (const file of level) {
        if (done.has(file) || routers.some(([n]) => n === file) || AROUND.test(pageName(file))) continue;
        done.add(file);
        if (isPage(file)) out.add(file);
        // Only a component or a hook leads up to its page. Everything imports an API module.
        else if (VIEW.test(file) || /^use[A-Z]/.test(pageName(file))) next.push(...importers(file));
      }
      level = next;
    }
    const thing = (words(splitAction(action).path).at(-1) ?? "").replace(/ies$|y$|s$/, "").toLowerCase();
    const about = (file: string) => Number(thing.length > 2 && pageName(file).toLowerCase().includes(thing));
    return [...out].sort((a, b) => about(b) - about(a) || (a < b ? -1 : 1)).map((file) => {
      const open = openPage(file);
      return { file, ...(open === undefined ? {} : { open }) };
    });
  };
  return { callers, sendsKey };
}

// ---------- the guess ----------

const PUBLIC_WORD = /^(public|health|healthz|ping|status|version|contact|newsletter|subscribe|unsubscribe|sitemap(\.xml)?|robots\.txt|rss|feed)$/i;
/** Said by the last word of a path: nobody can be signed in before they've done it. */
const SIGN_WORD = /^(log-?in|sign-?in|sign-?up|register|csrf|forgot-?password|reset-?password|verify-?email)$/i;
const CLOSED_WORD = /^(admin|internal|private|superuser)$/i;
const OWN_WORD = /^(me|account|accounts|users?|members|customers|profiles?|settings|billing|invoices?|orders?|payments?|messages?|inbox|notifications?|keys|tokens?|sessions?|secrets?|export|receipts?|payouts?|documents?)$/i;

const words = (path: string) => path.split("/").filter((s) => s && !s.startsWith("{"));

/** Reads the project once. The function it gives back guesses for one action, like "GET /jobs/{id}". */
export function publicGuesser(dir: string, folder: string, prefix = ""): (action: string, seen?: SeenOpen) => PublicGuess {
  const api = join(dir, folder);
  const name = (path: string) => relative(dir, path).split(sep).join("/");
  const text = (paths: string[]) => [...new Set(paths)].map((p) => ({ name: name(p), text: readFileSync(p, "utf8") }));
  const code = new Map(text(filesIn(dir, /\.([cm]?[jt]sx?|vue|svelte|html|astro)$/, 1_200)).map((f) => [f.name, f.text]));
  const within = folder === "." ? "" : `${folder}/`;
  const declares = (t: string) => new RegExp(ROUTE.source).test(t);
  const server = new Map([...code].filter(([n, t]) => n.startsWith(within) && /\.[cm]?[jt]s$/.test(n) && declares(t)));
  // The rest of the server's code, for handlers written away from their routes.
  const routes = routesIn(new Map([...server, ...[...code].filter(([n]) => n.startsWith(within) && /\.[cm]?[jt]s$/.test(n) && !server.has(n))]));
  const pages = readPages(new Map([...code].filter(([n]) => !server.has(n))), prefix);
  const written = text([...filesIn(dir, /\.(md|mdx|markdown)$/i, 80), ...filesIn(api, /\.(md|mdx|markdown)$/i, 20)]).filter((f) => !/change-?log|history/i.test(f.name));
  const docs = docSigns(written, prefix);
  const about = wordsAbout(written);
  const byThing = once(() => {
    const out = new Map<string, Array<{ key: string; route: () => RouteCode }>>();
    for (const [key, route] of routes) {
      if (!key.startsWith("GET ")) continue;
      const thing = words(splitAction(key).path).at(-1) ?? "";
      out.set(thing, [...(out.get(thing) ?? []), { key, route }]);
    }
    return out;
  });
  const spec = openApiSigns(text(filesIn(dir, /^(openapi|swagger)[\w.-]*\.(json|ya?ml)$/i, 5)), prefix);

  return (action, seen = {}) => {
    const { method, path } = splitAction(action);
    const key = shape(method, path);
    const parts = words(path);
    const route = routes.get(key)?.();
    const signs: Sign[] = [...(spec.get(key) ?? []), ...(docs.get(key) ?? [])];
    const sign = (side: Sign["side"], weight: Weight, reason: string) => signs.push({ side, weight, reason });

    if (seen.privateFields && method === "GET") sign("private", "says", "its answer has fields that look private");
    if (["PUT", "PATCH", "DELETE"].includes(method)) sign("private", "says", `it ${method === "DELETE" ? "deletes" : "changes"} a record that's already there`);

    const guard = route?.guard;
    if (guard) sign("private", "says", `the route has a sign-in check (${guard}), but it let someone signed out through`);
    if (route) {
      const said = commentSign(route);
      if (said) signs.push(said);
      if (!guard && CHECKS_USER.test(route.handler)) sign("private", "suggests", "its code checks who's signed in");
    }

    const closed = parts.find((p) => CLOSED_WORD.test(p));
    // Not with a record's id in it: /orders/{id}/status is that order's.
    const open = /\{/.test(path) ? undefined : (parts.find((p) => PUBLIC_WORD.test(p)) ?? (SIGN_WORD.test(parts.at(-1) ?? "") ? parts.at(-1) : undefined));
    if (closed) sign("private", "says", `its path has "${closed}" in it`);
    else if (open) sign("public", SIGN_WORD.test(open) ? "says" : "named", `its path has "${open}" in it`);
    const own = parts.find((p) => OWN_WORD.test(p));
    if (own) sign("private", "suggests", `its path is about ${own.toLowerCase()}`);

    // Reading the same things needs signing in: GET /tasks does, and this doesn't.
    const thing = parts.at(-1);
    const sibling = !guard && (byThing().get(thing ?? "") ?? []).some((r) => r.key !== key && (r.route().guard || CHECKS_USER.test(r.route().handler)));
    if (sibling) sign("private", "suggests", `reading ${thing} another way needs signing in`);

    const said = about(method, thing);
    if (said) signs.push(said);

    if (pages.sendsKey(action)) sign("private", "suggests", "your pages send a token with it");
    const callers = pages.callers(action);
    const anyone = callers.find((c) => c.open);
    if (anyone) sign("public", "suggests", `called from ${anyone.file}, a page anyone can open`);
    else if (callers.length && callers.every((c) => c.open === false)) sign("private", "suggests", `only pages behind a sign-in call it, like ${callers[0]!.file}`);

    if (route && !guard) sign("public", "fits", "no sign-in check on this route");
    return decide(signs);
  };
}

const has = (signs: Sign[], side: Sign["side"], weight: Weight) => signs.some((s) => s.side === side && s.weight === weight);

export function decide(signs: Sign[]): PublicGuess {
  const reasons = (side?: Sign["side"], most = 2) => {
    const rank = { says: 0, named: 1, doubts: 2, suggests: 3, fits: 4 };
    const list = signs.filter((s) => !side || s.side === side).sort((a, b) => rank[a.weight] - rank[b.weight]);
    // ${…} would be read as an environment variable in sentinly.yml.
    return [...new Set(list.map((s) => s.reason))].slice(0, most).join("; ").replace(/\$\{/g, "{");
  };
  const [publicSays, privateSays] = [has(signs, "public", "says"), has(signs, "private", "says")];
  const [publicHints, privateHints] = [has(signs, "public", "suggests"), has(signs, "private", "suggests")];
  const named = has(signs, "public", "named");
  const unsure = (why: string): PublicGuess => ({ public: false, confidence: "low", reason: why });
  const against = () => unsure(`the signs disagree: ${reasons("public", 1)}, but ${reasons("private", 1)}`);
  if (privateSays) return publicSays ? against() : { public: false, confidence: "high", reason: reasons("private") };
  if (has(signs, "private", "doubts")) return unsure(reasons("private", 1));
  if (publicSays) return { public: true, confidence: "high", reason: reasons("public") };
  if ((named || publicHints) && privateHints) return against();
  if (named) return { public: true, confidence: "high", reason: reasons("public") };
  // Weak signs say which way to look. They never settle it, however many there are.
  if (publicHints) return unsure(`${reasons("public")}, but nothing says outright that it's public`);
  if (privateHints) return unsure(`${reasons("private")}, but nothing says outright who it's for`);
  return unsure(`nothing says if it's meant to be${signs.length ? `; ${reasons()}` : ""}`);
}
