// Reading an answer for what it gives away, beyond its status: the build spec's
// answer checks, and its rules for what counts as a refusal.
import type { DeniedRule } from "../config/schema.js";
import type { HttpResponse } from "../http.js";
import { classify, type ResultClass } from "./results.js";

/** Signs that an error answer says more than it should. */
const CHATTY = [
  /Traceback \(most recent call last\)/,
  /File "[^"]+", line \d+/,
  /\bat [\w.$<>]+ \((?:file:\/\/)?\/[^)]+:\d+:\d+\)/,
  /\b(SELECT|INSERT|UPDATE|DELETE)\b[^"]{0,200}\b(FROM|INTO|SET)\b/,
  /SQLSTATE|sqlite3?\.|psycopg|ORA-\d{5}|PG::|ActiveRecord::|SequelizeDatabaseError/i,
  /(?:\/(?:home|usr|var|opt|srv|app|Users)\/[\w.-]+){2,}/,
];

/** Every header value, as one text to search for markers. Values are also tried decoded. */
export function headersText(headers: Headers): string {
  const out: string[] = [];
  headers.forEach((value, name) => {
    out.push(`${name}: ${value}`);
    try {
      const decoded = decodeURIComponent(value);
      if (decoded !== value) out.push(decoded);
    } catch {
      // not percent-encoded
    }
  });
  return out.join("\n");
}

/** An error answer with a stack trace, SQL or file paths in it. */
export function isChatty(status: number, text: string): boolean {
  return status >= 400 && CHATTY.some((re) => re.test(text));
}

/** A private answer that shared caches are allowed to keep. */
export function isCacheable(answer: HttpResponse): boolean {
  if (answer.status < 200 || answer.status > 299 || !answer.text) return false;
  return !/no-store|private/i.test(answer.headers.get("cache-control") ?? "");
}

/** A redirect to a login page, or a login page itself. */
export function isLoginAnswer(answer: HttpResponse): boolean {
  if (answer.status >= 300 && answer.status < 400) {
    const to = answer.headers.get("location") ?? "";
    return /log-?in|sign-?in|auth/i.test(to);
  }
  const type = answer.headers.get("content-type") ?? "";
  return answer.status < 300 && /html/i.test(type) && /<input[^>]+type=["']?password/i.test(answer.text);
}

/** The app's own signs, from denied_when, that a request was refused. */
export function matchesDeniedRule(rules: DeniedRule[], answer: HttpResponse): boolean {
  return rules.some(
    (r) => (r.status === undefined || r.status === answer.status) && (r.body_contains === undefined || answer.text.includes(r.body_contains)),
  );
}

/** The build spec's classes, then: a login redirect or page, or a denied_when match, is a refusal. */
/** A page's status and text, without the parts made anew for every answer. A HEAD has no text, only its length. */
export const pageOf = (answer: HttpResponse): string => `${answer.status} ${answer.headers.get("content-length") ?? ""} ${answer.text.replace(/(nonce|csrf[\w-]*|value|content)=("[^"]*"|'[^']*')/gi, "$1")}`;

export function classifyAnswer(answer: HttpResponse, rules: DeniedRule[]): ResultClass {
  if (isLoginAnswer(answer) || matchesDeniedRule(rules, answer)) return "denied";
  return classify(answer.status);
}

/** The note on a try that got a page, when the app didn't say whether any address gets that one. */
export const ANY_PAGE = "any_page";
/** The note on a try that got JSON too deep to read. It got something, and there's no telling whose. */
export const TOO_DEEP = "too_deep";
/** The note on what an account got, when nothing says whose account its sign-in link opened. */
export const WHOSE_UNKNOWN = "whose_unknown";
/** The note on what somebody signed out sent to an address like /ping, when it did nothing that shows anywhere. */
export const NOTHING_SEEN = "nothing_seen";
/** POST /health and the like, and nothing more to the path: most only say that the app is up. */
export const isPulse = (method: string, path: string): boolean => method === "POST" && /^(\/(api|v\d+))*\/(healthz?|ping|status)\/?$/i.test(path.split("?")[0]!);
/** Ids of the request itself, which an app gives to every one. */
const OF_THE_REQUEST = /^(x_?)?(request|req|trace|span|correlation|transaction|session|process|instance|host|build|deployment)_?(id|uuid)$/i;
/** Everything in some JSON with its name. What's in a list goes by the list's. */
function* leaves(json: unknown, name = ""): Generator<[string, string | number | boolean]> {
  if (Array.isArray(json)) for (const v of json) yield* leaves(v, name);
  else if (json !== null && typeof json === "object") for (const [k, v] of Object.entries(json)) yield* leaves(v, k);
  else if (["string", "number", "boolean"].includes(typeof json)) yield [name, json as string | number | boolean];
}
/**
 * Does an answer have a new id in it, or what was sent? One that only says the app is up has neither.
 * `bare`: what the same request without anything in it got, as what's in there too isn't new.
 */
export function givesBack(answer: HttpResponse, sent: unknown, bare: HttpResponse | undefined): boolean {
  const had = new Set([...leaves(bare?.json)].map((l) => JSON.stringify(l)));
  const fresh = [...leaves(answer.json)].filter((l) => !had.has(JSON.stringify(l)));
  if (fresh.some(([name]) => /^(_?id|uuid|guid|[a-z]\w*(Id|_id|Uuid|_uuid))$/.test(name) && !OF_THE_REQUEST.test(name))) return true;
  const was = [...leaves(sent)];
  // A marker of Sentinly's can be anywhere. A short word or a number only counts where it has the same name.
  return was.some(([name, v]) => (typeof v === "string" && v.length > 8 && answer.text.includes(v) && !bare?.text.includes(v)) || fresh.some(([k, is]) => k === name && is === v));
}
/** Why a 200 with nothing of anybody else's in it counts as a no. */
export const SAME_AS_NONE = "the same answer as for an id that doesn't exist";
/** Why a try that got a page counts as refused: any address gets that one. */
export const SAME_PAGE = "answered with the page any address gets";

/**
 * The address of a request with the last word of its route made up: /notes/7/pin to /notes/7/no-such-page, and
 * /notes/7 to /no-such-page/7. Undefined when the route has no word of its own, or the address isn't laid out like it.
 */
export function madeUpAddress(route: string, sent: string): string | undefined {
  const words = route.split("?")[0]!.split("/").filter(Boolean);
  const [bare, ...query] = sent.split("?") as [string, ...string[]];
  const segs = bare.split("/");
  const filled = segs.flatMap((s, i) => (s ? [i] : []));
  const last = words.map((w) => !w.includes("{")).lastIndexOf(true);
  if (last === -1 || filled.length !== words.length) return undefined;
  segs[filled[last]!] = "sentinly-no-such-page";
  return [segs.join("/"), ...query].join("?");
}

/** How long a 429 asks to wait, in milliseconds. */
export function retryAfterMs(headers: Headers): number | undefined {
  const value = headers.get("retry-after");
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}
