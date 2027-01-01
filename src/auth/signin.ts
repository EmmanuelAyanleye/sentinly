// Sign in as one account and return the headers every later request should carry.
import { usernameOf } from "./test-email.js";
import type { AuthConfig } from "../config/schema.js";
import { HttpClient, joinUrl, whyUnread, type HttpResponse } from "../http.js";
import { rememberHeaders, rememberSecret, snippet } from "../secrets.js";
import { csrfHeaders, fetchCsrf, mergeCookies, CsrfError } from "./csrf.js";
import { fillValue, readField, splitAction, toForm } from "./template.js";

export interface Credentials {
  email?: string;
  password?: string;
  token?: string;
  /** It comes with the app, and its password is in the app's own code: often a common word, and never a secret. */
  builtIn?: true;
}

export class SignInError extends Error {}

function succeeded(res: HttpResponse): boolean {
  // A login form often answers with a redirect after setting its cookie.
  return res.status >= 200 && res.status < 400;
}

function describe(res: HttpResponse): string {
  const text = snippet(res.text);
  return text ? `${res.status} ${text}` : String(res.status);
}

/** Collect "name=value" pairs from every Set-Cookie header into one Cookie header. */
export function cookieHeader(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((c) => c.split(";")[0]!.trim())
    .filter((pair) => pair.includes("=") && !pair.endsWith("="))
    .join("; ");
}

export async function signIn(
  http: HttpClient,
  appUrl: string,
  auth: AuthConfig,
  creds: Credentials,
): Promise<Record<string, string>> {
  try {
    const headers = await signInHeaders(http, appUrl, auth, creds);
    rememberHeaders(headers);
    return headers;
  } catch (err) {
    if (err instanceof CsrfError) throw new SignInError(err.message);
    throw err;
  }
}

async function signInHeaders(
  http: HttpClient,
  appUrl: string,
  auth: AuthConfig,
  creds: Credentials,
): Promise<Record<string, string>> {
  if (!creds.builtIn) rememberSecret(creds.password);
  rememberSecret(creds.token);
  if (auth.type === "header") {
    if (!creds.token) throw new SignInError("This account has no token");
    const own = { [auth.header]: auth.scheme ? `${auth.scheme} ${creds.token}` : creds.token };
    return auth.csrf ? { ...csrfHeaders(auth.csrf, await fetchCsrf(http, appUrl, auth.csrf)), ...own } : own;
  }

  if (!creds.email || !creds.password) throw new SignInError("This account has no email and password");
  const { method, path } = splitAction(auth.login);
  const body = fillValue(auth.body, { email: creds.email, username: usernameOf(creds.email), password: creds.password });
  // Behind a CSRF guard the login is a write too: it needs a token of its own first.
  const before = auth.csrf ? await fetchCsrf(http, appUrl, auth.csrf) : undefined;
  const res = await http.request(method, joinUrl(appUrl, path), {
    ...(auth.encoding === "form" ? { form: toForm(body) } : { body }),
    ...(before && auth.csrf ? { headers: { Cookie: before.cookie, [auth.csrf.header]: before.token } } : {}),
  });
  if (!succeeded(res)) throw new SignInError(`${auth.login} answered ${describe(res)}`);

  let headers: Record<string, string>;
  if (auth.type === "token") {
    const token = readField(res.json, auth.token_field);
    if (typeof token !== "string" || token === "") {
      throw new SignInError(`${auth.login} answered without a "${auth.token_field}" field${whyUnread(res)}`);
    }
    headers = { [auth.header]: auth.scheme ? `${auth.scheme} ${token}` : token };
  } else {
    const cookie = cookieHeader(res.headers);
    if (!cookie) throw new SignInError(`${auth.login} answered ${res.status} but didn't set a cookie`);
    headers = { Cookie: cookie };
  }
  if (!auth.csrf) return headers;
  // Apps often hand out a new token at sign-in: ask again, as the signed-in account.
  const cookies = mergeCookies(before?.cookie ?? "", headers.Cookie ?? "");
  const after = await fetchCsrf(http, appUrl, auth.csrf, cookies);
  return { ...headers, ...csrfHeaders(auth.csrf, after) };
}
