// Double-submit CSRF guards: the app hands out a token (in a JSON field or a cookie) and
// refuses any write that doesn't echo it in a header. Sentinly fetches one for signed out
// and one for each account, so a refusal means "not allowed", never "no token".
import { randomBytes } from "node:crypto";
import type { AuthConfig } from "../config/schema.js";
import { HttpClient, joinUrl, whyUnread } from "../http.js";
import { rememberHeaders, snippet } from "../secrets.js";
import { readField, splitAction } from "./template.js";

export type CsrfConfig = NonNullable<AuthConfig["csrf"]>;

export class CsrfError extends Error {}

/** Cookie "name=value" pairs, from a Cookie header. */
function pairs(cookie: string): Array<[string, string]> {
  return cookie
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p.includes("="))
    .map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)] as [string, string]);
}

/** Two Cookie headers as one; a cookie in the second wins over the same name in the first. */
export function mergeCookies(first: string, second: string): string {
  const all = new Map(pairs(first));
  for (const [k, v] of pairs(second)) all.set(k, v);
  return [...all].map(([k, v]) => `${k}=${v}`).join("; ");
}

/** The cookies an answer sets, as a Cookie header. */
export function setCookies(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((c) => c.split(";")[0]!.trim())
    .filter((pair) => pair.includes("=") && !pair.endsWith("="))
    .join("; ");
}

/**
 * Ask the app for a token, sending the cookies a caller already has. Returns the cookies to
 * send from now on (theirs plus any the answer set) and the token.
 */
export async function fetchCsrf(http: HttpClient, appUrl: string, csrf: CsrfConfig, cookie = ""): Promise<{ cookie: string; token: string }> {
  if (!csrf.from) {
    // The app only compares the two, so any value will do, as its own page does it.
    const token = randomBytes(24).toString("hex");
    return { cookie: mergeCookies(cookie, `${csrf.cookie}=${token}`), token };
  }
  const { method, path } = splitAction(csrf.from);
  // Always its own Cookie header (empty for a new caller), never signed out's from the defaults.
  const res = await http.request(method, joinUrl(appUrl, path), { headers: { Cookie: cookie } });
  if (res.status < 200 || res.status > 299) throw new CsrfError(`${csrf.from}, for the CSRF token, answered ${res.status} ${snippet(res.text)}`.trim());
  const cookies = mergeCookies(cookie, setCookies(res.headers));
  const token = csrf.field !== undefined ? readField(res.json, csrf.field) : new Map(pairs(cookies)).get(csrf.cookie!);
  if (typeof token !== "string" || token === "") {
    throw new CsrfError(csrf.field !== undefined ? `${csrf.from} answered without a "${csrf.field}" field for the CSRF token${whyUnread(res)}` : `${csrf.from} didn't set the "${csrf.cookie}" cookie for the CSRF token`);
  }
  return { cookie: cookies, token };
}

/** The headers that carry a token: the cookies with it, and the header that echoes it. */
export function csrfHeaders(csrf: CsrfConfig, got: { cookie: string; token: string }): Record<string, string> {
  return { ...(got.cookie ? { Cookie: got.cookie } : {}), [csrf.header]: got.token };
}

/**
 * Give signed out a token of its own: every request that carries no headers of its own (signed
 * out, signup) sends it. Without it, the guard would refuse every signed-out write, and a write
 * signed out shouldn't be able to make would look refused for the wrong reason.
 */
export async function prepareCsrf(http: HttpClient, appUrl: string, auth: AuthConfig): Promise<void> {
  if (!auth.csrf) return;
  const headers = csrfHeaders(auth.csrf, await fetchCsrf(http, appUrl, auth.csrf));
  rememberHeaders(headers);
  http.defaultHeaders = { ...http.defaultHeaders, ...headers };
}
