// Is an action that works without signing in meant to? Worked out from what the project says about
// it: its docs and OpenAPI description, the route's own code, and the pages that call it.
//
// A missing sign-in check is never proof by itself, since that's also what a hole looks like. Only
// something that says it's meant for anyone makes a sure "public". When the signs disagree, or there
// are none, the guess is unsure, and the action counts as not public.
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
 * says: names this action, and says it outright. suggests: points one way, but could be read another.
 * fits: agrees with a decision, and decides nothing.
 */
type Weight = "says" | "suggests" | "fits";
interface Sign {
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
  /** Names between the path and the handler: signedIn, limiter, requireAuth(db). */
  middleware: string[];
  handler: string;
  /** Comments right above it and inside it. */
  comments: string;
}

const ROUTE = /\b(?:app|router|api|server|fastify|\w*[rR]outer|\w+Routes)\s*\.\s*(get|post|put|patch|delete)\s*\(\s*(["'`])(\/[^"'`]*)\2/g;

/** Where the bracket opened at `from` closes, minding strings and comments. */
function closing(code: string, from: number): number {
  let depth = 0;
  for (let i = from; i < code.length; i++) {
    const ch = code[i]!;
    if (ch === "/" && code[i + 1] === "/") i = (code.indexOf("\n", i) + 1 || code.length) - 1;
    else if (ch === "/" && code[i + 1] === "*") i = (code.indexOf("*/", i) + 2 || code.length) - 1;
    else if (ch === '"' || ch === "'" || ch === "`") {
      for (i++; i < code.length && code[i] !== ch; i++) if (code[i] === "\\") i++;
    } else if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch) && --depth === 0) return i;
  }
  return code.length;
}

/** The pieces between commas that aren't inside brackets or strings. */
function args(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if ("([{".includes(ch)) i = closing(text, i);
    else if (ch === '"' || ch === "'" || ch === "`") {
      for (i++; i < text.length && text[i] !== ch; i++) if (text[i] === "\\") i++;
    } else if (ch === ",") {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out.map((a) => a.trim()).filter(Boolean);
}

const commentsOf = (code: string) => [...code.matchAll(/(?:^|[\s;{}(,])\/\/([^\n]*)|\/\*([\s\S]*?)\*\//g)].map((m) => (m[1] ?? m[2] ?? "").replace(/^[\s*]+/gm, " ").trim());

/** The comment lines that end right above a position. */
function commentAbove(code: string, at: number): string {
  const lines = code.slice(0, at).split("\n").slice(0, -1);
  const out: string[] = [];
  while (lines.length && /^\s*(\/\/|\/?\*)/.test(lines.at(-1)!)) out.unshift(lines.pop()!.replace(/^\s*(\/\/|\/?\*+\/?)\s?/, ""));
  return out.join(" ");
}

function routesIn(sources: Map<string, string>): Map<string, RouteCode> {
  const all = [...sources.values()].join("\n");
  const out = new Map<string, RouteCode>();
  for (const [file, code] of sources) {
    for (const m of code.matchAll(ROUTE)) {
      const key = shape(m[1]!, m[3]!);
      if (out.has(key)) continue;
      const open = code.indexOf("(", m.index);
      const parts = args(code.slice(open + 1, closing(code, open))).slice(1);
      let handler = parts.at(-1) ?? "";
      const named = /^(?:[\w$]+\.)*([A-Za-z_$][\w$]*)$/.exec(handler)?.[1];
      if (named) {
        // The handler is written somewhere else.
        const made = new RegExp(String.raw`(?:function\s+${named.replace(/\$/g, "\\$")}\s*\(|\b${named.replace(/\$/g, "\\$")}\s*[=:]\s*(?:async\s*)?(?:function\s*)?\()`).exec(all);
        if (made) handler = all.slice(made.index, closing(all, all.indexOf("{", made.index + made[0].length)));
      }
      // A guard put on everything after it in this file: router.use(requireAuth).
      const before = [...code.slice(0, m.index).matchAll(/\b\w+\s*\.\s*use\(\s*(?!["'`])([^\n]*)\)/g)].flatMap((u) => args(u[1]!));
      out.set(key, { file, middleware: [...before, ...parts.slice(0, -1)], handler, comments: [commentAbove(code, m.index), ...commentsOf(handler)].join(" ") });
    }
  }
  return out;
}

const GUARD = /((signed|logged|authed)_?-?in|require\w*(auth|user|login|session|sign|role|admin|account|employer|member|customer|staff|owner)|is_?auth|auth(enticate|enticated|orize|orized|guard|required|only|middleware)|^\W*auth\b|ensure\w*(auth|login|user)|protect|verify_?(token|jwt|session|user)|check_?(auth|token|session|user)|passport\.authenticate|admin_?only|only_?admin|jwt|with_?(auth|user))/i;
const NOT_GUARD = /optional|limit|throttle|maybe|try_?auth|attach|load_?user|csrf/i;
const guardOf = (r: RouteCode | undefined): string | undefined => {
  const found = r?.middleware.find((m) => GUARD.test(m.split("(")[0]!) && !NOT_GUARD.test(m.split("(")[0]!));
  return found && /^[\w$.]+/.exec(found)?.[0];
};
const CHECKS_USER = /!\s*(req|request|ctx|c|res\.locals)\s*\??\.\s*(user|session|auth|account|state\.user)\b|\b401\b|\bunauthori[sz]ed\b/i;

/** A comment that owns up to a missing check, whatever else it says. */
const ADMITS = /\b(HOLE|insecure|vulnerab\w+|security (bug|issue|problem))\b|\b(TODO|FIXME|XXX|BUG|HACK)\b.{0,80}\b(auth\w*|sign|signed|log ?in|permission|guard|protect|check)\b|\b(missing|forgot|needs?|should (have|need|require)|must (have|need|require))\b.{0,30}\b(auth\w*|sign-?in|log-?in|guard|permission)\b/i;
const SAYS_PUBLIC = /\b(public|open|works signed out)\b[^.]{0,30}\b(on purpose|by design|intentional(ly)?|deliberate(ly)?)\b|\b(intentional|deliberate)ly (public|open)\b|^\s*public\b\s*[:.\-,(]/i;
const HINTS_PUBLIC = /\b(public|anyone|everyone|visitors?|signed[- ]out|unauthenticated)\b|\bno (auth\w*|sign-?in|log-?in|account)\b|\bwithout (an account|signing in|logging in|auth\w*)\b/i;

// ---------- what the docs say ----------

const PUBLIC_CELL = /^(anyone|everyone|anybody|public|none|no|open|guests?|anonymous|signed[- ]out|no (auth\w*|login|sign-?in|account)|not (needed|required)|unauthenticated|any visitor)\b/i;
const WHO = /^(who|auth\w*|access|caller|roles?|requires?|permissions?|log-?in|sign-?in|allowed)\b/i;
const TEXT_PUBLIC = /\b(anyone|everyone|visitors) (can|may)\b|\b(for|open to) (anyone|everyone)\b|\bno (auth\w*|log-?in|sign-?in|account)\b|\bwithout (an account|signing in|logging in|auth\w*|log-?in|sign-?in)\b|\bunauthenticated\b|\bpublic on purpose\b/i;
const LOOSE_PUBLIC = /\bpublic(ly)?\b|\banyone\b/i;
const TEXT_PRIVATE = /\b(requires?|needs?|must|only)\b[^.]{0,30}\b(auth\w*|sign\w*|log\w*|session|token|account|admins?|staff|owner)\b|\b(signed|logged)[- ]in\b|\b(holes?|bugs?|vulnerab\w+|insecure|should)\b|\b401\b/i;

function docSigns(docs: Array<{ name: string; text: string }>, prefix: string): Map<string, Sign[]> {
  const out = new Map<string, Sign[]>();
  const add = (action: [string, string], sign: Sign) => {
    const [method, path] = action;
    for (const p of new Set([path, ...(prefix && path.startsWith(`${prefix}/`) ? [path.slice(prefix.length)] : [])])) {
      const key = shape(method, p);
      out.set(key, [...(out.get(key) ?? []), sign]);
    }
  };
  const quote = (words: string) => (/^[\w ,'’-]{1,40}$/.test(words) ? ` "${words}"` : "");
  for (const { name, text } of docs) {
    let who = -1;
    let section = "";
    let fenced = false;
    for (const line of text.split("\n")) {
      if (/^\s*```/.test(line)) fenced = !fenced;
      if (/^#+\s/.test(line) && !fenced) section = "";
      // "Public, no login." on a line of its own covers what's under the same heading.
      const bare = !/\b(GET|POST|PUT|PATCH|DELETE) \//.test(line);
      if (bare && !fenced && !TEXT_PRIVATE.test(line)) section = /^\W*(public\b|no (log-?in|sign-?in|auth\w*|account)\b)[^|]*/i.exec(line)?.[0].split(/[.:]/)[0]!.trim() ?? section;
      const cells = /^\s*\|/.test(line) ? line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()) : [];
      if (cells.length && bare && !cells.every((c) => /^:?-*:?$/.test(c))) who = cells.findIndex((c) => WHO.test(c.replace(/[*_`]/g, "")));
      if (!cells.length) who = -1;
      const named = (t: string) => [...t.matchAll(/\b(GET|POST|PUT|PATCH|DELETE) (\/[^\s`"'|),]*)/g)].map((m) => [m[1]!, m[2]!] as [string, string]);
      const under = section ? ({ side: "public", weight: "says", reason: `${name} says${quote(section) || " it's public"}` } as Sign) : undefined;
      if (cells.length) {
        // A table row is about the action it names first. Others may come up in its text.
        const at = cells.findIndex((c) => named(c).length);
        const cell = who >= 0 && who !== at ? (cells[who] ?? "").replace(/[*_`]/g, "").trim() : "";
        for (const action of at < 0 ? [] : named(cells[at]!)) {
          if (!cell || /^(-|—|–|\?|n\/a|tbd)$/i.test(cell)) {
            if (under) add(action, under);
            else for (const s of prose(name, cells.join(". "))) add(action, s);
          } else if (PUBLIC_CELL.test(cell) && !TEXT_PRIVATE.test(cell)) add(action, { side: "public", weight: "says", reason: `${name} says${quote(cell) || " it's for anyone"}` });
          else add(action, { side: "private", weight: "says", reason: `${name} says who it's for:${quote(cell) || " not anyone"}` });
        }
        continue;
      }
      for (const sentence of line.split(/(?<=[.;:!?])\s+(?!`?(?:GET|POST|PUT|PATCH|DELETE) \/)/)) {
        for (const action of named(sentence)) {
          const signs = prose(name, sentence);
          for (const s of signs.length || !under ? signs : [under]) add(action, s);
        }
      }
    }
  }
  return out;
}

/** A sentence about an action. Only an outright "no sign-in" says it; the word public may be about anything. */
function prose(name: string, sentence: string): Sign[] {
  const text = sentence.replace(/`[^`]*`/g, " ");
  const open = TEXT_PUBLIC.exec(text)?.[0];
  const closed = TEXT_PRIVATE.test(text.replace(new RegExp(TEXT_PUBLIC.source, "gi"), " "));
  if (open && !closed) return [{ side: "public", weight: "says", reason: `${name} says "${open.toLowerCase()}"` }];
  if (closed) return open ? [] : [{ side: "private", weight: "says", reason: `${name} says it needs signing in` }];
  const loose = LOOSE_PUBLIC.exec(text)?.[0];
  return loose ? [{ side: "public", weight: "suggests", reason: `${name} says "${loose.toLowerCase()}"` }] : [];
}

const DOES: Record<string, RegExp> = {
  GET: /\b(browse|see|view|read|search|list|look at|check|open)\b/i,
  POST: /\b(add|post|create|submit|send|book|make|leave|write|place)\b/i,
};

/** "Anyone can browse jobs without signing in": no route named, but the thing and what's done with it. */
function wordsAbout(docs: Array<{ name: string; text: string }>, method: string, thing: string | undefined): Sign | undefined {
  if (!thing || !DOES[method]) return undefined;
  const one = thing.replace(/ies$/, "y").replace(/s$/, "").replace(/[-_]/g, " ");
  if (one.length < 3) return undefined;
  const about = new RegExp(String.raw`\b${escape(one).replace(/y$/, "(y|ie)")}s?\b`, "i");
  for (const { name, text } of docs) {
    for (const sentence of text.replace(/```[\s\S]*?```/g, "").split(/(?<=[.!?])\s+|\n\s*[-*#|\n]/)) {
      if (sentence.length > 300 || /\b(GET|POST|PUT|PATCH|DELETE) \//.test(sentence) || !about.test(sentence) || !DOES[method].test(sentence)) continue;
      const sign = prose(name, sentence)[0];
      if (sign?.side === "public" && sign.weight === "says") return { ...sign, weight: "suggests" };
    }
  }
  return undefined;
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
        const sign: Sign = open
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

const PAGE_GUARD = /\b(Require|Protect|Private|Guard|Authed|Authenticated|SignedIn|LoggedIn|WithAuth)\w*|\w*(AuthGuard|RouteGuard|ProtectedRoute|PrivateRoute)\b|\b(requiresAuth|requireAuth|authRequired)\s*:\s*true\b/;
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

/** The parts of a router file that are behind a guard. */
function guardedRanges(code: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const m of code.matchAll(new RegExp(PAGE_GUARD.source, "g"))) {
    const at = m.index;
    const line = code.slice(code.lastIndexOf("\n", at) + 1, at);
    if (/^\s*import\b/.test(line) || /\b(function|const|class)\s+$/.test(line)) continue;
    // <RequireAuth> … </RequireAuth>
    if (code[at - 1] === "<") {
      const end = code.indexOf(`</${m[0]}`, at);
      if (end > at) out.push([at, end]);
    }
    // <Route element={<RequireAuth />}> … </Route>: from there to where that Route closes.
    const route = code.lastIndexOf("<Route", at);
    if (route >= 0 && !code.slice(route, at).includes("</Route") && !/\/>\s*</.test(code.slice(route, at))) {
      let depth = 0;
      for (const t of code.slice(route).matchAll(/<Route\b(?:[^<>]|<[^<>]*\/?>)*?(\/)?>|<\/Route>/g)) {
        if (t[0] === "</Route>") depth--;
        else if (!t[1]) depth++;
        if (depth <= 0) {
          out.push([route, route + t.index + t[0].length]);
          break;
        }
      }
    }
    // { path: "dashboard", element: <RequireAuth>…, children: [ … ] }: the whole object.
    let depth = 0;
    for (let i = at; i >= 0; i--) {
      if (code[i] === "}") depth++;
      else if (code[i] === "{" && --depth < 0) {
        const end = closing(code, i);
        if (/^\{\s*(\/\/[^\n]*\n\s*)*(path|element|component|children|name|index|lazy)\s*:/.test(code.slice(i, i + 300))) {
          out.push([i, end]);
          break;
        }
        depth = 0;
      }
    }
  }
  return out;
}

interface Pages {
  /** Pages (or files) that call an action, and whether anyone can open them. Undefined when that can't be told. */
  callers(action: string): Array<{ file: string; open?: boolean }>;
  /** Do the calls to it send a token along? */
  sendsKey(action: string): boolean;
}

function readPages(files: Map<string, string>, prefix: string): Pages {
  const routers = [...files].filter(([, code]) => ROUTER.test(code));
  const guards = new Map(routers.map(([name, code]) => [name, guardedRanges(code)]));
  const anyGuard = [...guards.values()].some((g) => g.length) || [...files].some(([n, code]) => VIEW.test(n) && PAGE_CHECKS.test(code));
  const middleware = [...files].some(([n, code]) => /(^|\/)(middleware|proxy|hooks\.server)\.[cm]?[jt]s$/.test(n) && /auth|session|login|sign/i.test(code));

  /** Can anyone open this page? Undefined when nothing says, or it isn't a page. */
  const openPage = (file: string): boolean | undefined => {
    const code = files.get(file)!;
    if (PAGE_CHECKS.test(code) || PRIVATE_PLACE.test(file) || (PAGE_GUARD.test(code) && !ROUTER.test(code))) return false;
    const name = pageName(file);
    let seen: boolean | undefined;
    for (const [at, router] of routers) {
      if (at === file) continue;
      for (const m of router.matchAll(new RegExp(String.raw`<${escape(name)}\b|import\(\s*["'\x60][^"'\x60]*/${escape(name)}(?:\.\w+)?["'\x60]|\b[cC]omponent\s*:\s*${escape(name)}\b|\{\s*${escape(name)}\s*\}(?!\s*from)`, "g"))) {
        const guarded = guards.get(at)!.some(([a, b]) => m.index >= a && m.index <= b);
        seen = seen === true || !guarded;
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
  };
  const isPage = (file: string) => /(^|\/)(pages|views|screens|app|routes)\//.test(file) || /\.html$/.test(file) || routers.some(([at, code]) => at !== file && new RegExp(String.raw`<${escape(pageName(file))}\b|/${escape(pageName(file))}["'\x60.]`).test(code));
  const importers = (file: string) => {
    const name = pageName(file) === "index" ? basename(dirname(file)) : pageName(file);
    const re = new RegExp(String.raw`(?:from|import|require)\s*\(?\s*["'\x60][^"'\x60]*(?:^|/)${escape(name)}(?:\.\w+)?["'\x60]`);
    return [...files].filter(([n, code]) => n !== file && re.test(code)).map(([n]) => n);
  };

  /** Every call to an action: the file, and where in it. */
  const callsTo = (action: string) => {
    const { method, path } = splitAction(action);
    const hole = String.raw`(?:\$\{[^}]*\}|["'\x60]\s*\+[^+"'\x60]*\+\s*["'\x60])`;
    const tail = path.split("/").filter(Boolean).map((s) => (s.startsWith("{") ? hole : escape(s))).join("/");
    // Only a base address may come before it: '/employer/jobs' isn't a call to /jobs.
    const re = new RegExp(String.raw`["'\x60](?:\$\{[^}]*\}|https?://[\w.:-]+)?(?:${escape(prefix)}|/api(?:/v\d+)?)?/${tail}(?=["'\x60?#]|\$\{|["'\x60]?\s*\+\s*(?:q|query|search|params)\b)`, "g");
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
  };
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
        const uses = new RegExp(String.raw`(?:\.\s*${escape(name)}\b|\b${escape(name)}\s*\()`);
        for (const [other, text] of files) if (other !== file && uses.test(text)) starts.add(other);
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
  const spec = openApiSigns(text(filesIn(dir, /^(openapi|swagger)[\w.-]*\.(json|ya?ml)$/i, 5)), prefix);

  return (action, seen = {}) => {
    const { method, path } = splitAction(action);
    const key = shape(method, path);
    const parts = words(path);
    const route = routes.get(key);
    const signs: Sign[] = [...(spec.get(key) ?? []), ...(docs.get(key) ?? [])];
    const sign = (side: Sign["side"], weight: Weight, reason: string) => signs.push({ side, weight, reason });

    if (seen.privateFields && method === "GET") sign("private", "says", "its answer has fields that look private");
    if (["PUT", "PATCH", "DELETE"].includes(method)) sign("private", "says", `it ${method === "DELETE" ? "deletes" : "changes"} a record that's already there`);

    const guard = guardOf(route);
    if (guard) sign("private", "says", `the route has a sign-in check (${guard}), but it let someone signed out through`);
    if (route) {
      if (ADMITS.test(route.comments)) sign("private", "says", `a comment in ${route.file} says a check is missing`);
      else if (SAYS_PUBLIC.test(route.comments)) sign("public", "says", `a comment in ${route.file} says it's public on purpose`);
      else if (HINTS_PUBLIC.test(route.comments)) sign("public", "suggests", `a comment in ${route.file} says it's for anyone`);
      if (!guard && CHECKS_USER.test(route.handler)) sign("private", "suggests", "its code checks who's signed in");
    }

    const closed = parts.find((p) => CLOSED_WORD.test(p));
    const open = parts.find((p) => PUBLIC_WORD.test(p)) ?? (SIGN_WORD.test(parts.at(-1) ?? "") ? parts.at(-1) : undefined);
    if (closed) sign("private", "says", `its path has "${closed}" in it`);
    else if (open) sign("public", "says", `its path has "${open}" in it`);
    const own = parts.find((p) => OWN_WORD.test(p));
    if (own && !open) sign("private", "suggests", `its path is about ${own.toLowerCase()}`);

    // Reading the same things needs signing in: GET /tasks does, and this doesn't.
    const thing = parts.at(-1);
    const sibling = [...routes].find(([k, r]) => k !== key && k.startsWith("GET ") && words(splitAction(k).path).at(-1) === thing && (guardOf(r) || CHECKS_USER.test(r.handler)));
    if (sibling && !guard) sign("private", "suggests", `reading ${thing} another way needs signing in`);

    const said = wordsAbout(written, method, thing);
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
  const reasons = (side?: Sign["side"]) => {
    const rank = { says: 0, suggests: 1, fits: 2 };
    const list = signs.filter((s) => !side || s.side === side).sort((a, b) => rank[a.weight] - rank[b.weight]);
    // ${…} would be read as an environment variable in sentinly.yml.
    return [...new Set(list.map((s) => s.reason))].slice(0, 2).join("; ").replace(/\$\{/g, "{");
  };
  const [publicSays, privateSays] = [has(signs, "public", "says"), has(signs, "private", "says")];
  const [publicHints, privateHints] = [has(signs, "public", "suggests"), has(signs, "private", "suggests")];
  const unsure = (why: string): PublicGuess => ({ public: false, confidence: "low", reason: why });
  const against = () => {
    const strongest = (side: Sign["side"]) => (signs.find((s) => s.side === side && s.weight === "says") ?? signs.find((s) => s.side === side && s.weight === "suggests"))!.reason;
    return unsure(`the signs disagree: ${strongest("public")}, but ${strongest("private")}`.replace(/\$\{/g, "{"));
  };
  if (publicSays && privateSays) return against();
  if (privateSays) return { public: false, confidence: "high", reason: reasons("private") };
  if (publicSays) return { public: true, confidence: "high", reason: reasons("public") };
  if (publicHints && privateHints) return against();
  if (privateHints) return { public: false, confidence: "high", reason: reasons("private") };
  if (publicHints) return { public: true, confidence: "high", reason: reasons("public") };
  return unsure(`nothing says if it's meant to be${signs.length ? `; ${reasons()}` : ""}`);
}
