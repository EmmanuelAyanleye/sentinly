// Reading an answer for what it gives away, beyond its status: the build spec's
// answer checks, and its rules for what counts as a refusal.
import type { DeniedRule } from "../config/schema.js";
import type { HttpResponse } from "../http.js";
import { classify, type ResultClass } from "./results.js";

/** Field names that hold something private, in any answer. */
const PRIVATE_FIELD = /password|passwd|hash|secret|token|api_?key|private_?key/i;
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

/** Names of private-looking fields anywhere in a JSON answer. */
export function privateFields(json: unknown, depth = 0): string[] {
  if (depth > 6 || json === null || typeof json !== "object") return [];
  if (Array.isArray(json)) return [...new Set(json.flatMap((x) => privateFields(x, depth + 1)))];
  const found = new Set<string>();
  for (const [k, v] of Object.entries(json)) {
    if (PRIVATE_FIELD.test(k)) found.add(k);
    for (const f of privateFields(v, depth + 1)) found.add(f);
  }
  return [...found].sort();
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
export function classifyAnswer(answer: HttpResponse, rules: DeniedRule[]): ResultClass {
  if (isLoginAnswer(answer) || matchesDeniedRule(rules, answer)) return "denied";
  return classify(answer.status);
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
