// Sign in as one account and return the headers every later request should carry.
import { usernameOf } from "./test-email.js";
import type { AuthConfig } from "../config/schema.js";
import { HttpClient, joinUrl, whyUnread, type HttpResponse } from "../http.js";
import { rememberHeaders, rememberSecret, snippet } from "../secrets.js";
import { csrfHeaders, fetchCsrf, mergeCookies, CsrfError } from "./csrf.js";
import { askForLink, type Printed } from "./link.js";
import { whoseSession } from "./whose.js";
import { fillPath, fillValue, readField, splitAction, toForm } from "./template.js";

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

/** What signing in can use of the copy it signs in to. */
export interface SignInHelp {
  /** What the copy prints, for an app that prints its sign-in links there. */
  printed?: Printed | undefined;
  /** Pages with nothing to fill in, like /api/me. They tell whose account a sign-in link opened. */
  reads?: string[] | undefined;
  /** The account's id and the other accounts', when a sign-up of its own gave them. */
  userId?: string | number | undefined;
  others?: Array<string | number> | undefined;
  /** Told when nothing says whose account the link opened. */
  unknown?: () => void;
  /** Told the answer, which may be the only place a new account's id is. */
  answer?: (json: unknown) => void;
}

export async function signIn(
  http: HttpClient,
  appUrl: string,
  auth: AuthConfig,
  creds: Credentials,
  help: SignInHelp = {},
): Promise<Record<string, string>> {
  try {
    const headers = await signInHeaders(http, appUrl, auth, creds, help);
    rememberHeaders(headers);
    return headers;
  } catch (err) {
    if (err instanceof CsrfError) throw new SignInError(err.message);
    throw err;
  }
}

/** Send the login, with a link asked for first when that's how the app signs people in. */
export async function sendLogin(http: HttpClient, appUrl: string, auth: Extract<AuthConfig, { type: "token" | "cookie" }>, creds: Credentials, guard: Record<string, string> | undefined, printed: Printed | undefined, named?: () => void): Promise<HttpResponse> {
  const email = creds.email!;
  const vars = { email, username: usernameOf(email), password: creds.password };
  const headers = guard ? { headers: guard } : {};
  const login = splitAction(auth.login);
  if (!auth.link) {
    const body = fillValue(auth.body, vars);
    return http.request(login.method, joinUrl(appUrl, login.path), { ...(auth.encoding === "form" ? { form: toForm(body) } : { body }), ...headers });
  }
  if (!printed) throw new SignInError("This app signs people in with a link it prints, and Sentinly only reads what its own throwaway copy prints");
  const send = splitAction(auth.link.send);
  const asked = await askForLink(printed, email, () => http.request(send.method, joinUrl(appUrl, send.path), { body: fillValue(auth.link!.body, vars), ...headers }));
  if (!succeeded(asked.res)) throw new SignInError(`${auth.link.send} answered ${describe(asked.res)}`);
  if (!asked.token) throw new SignInError(`${auth.link.send} answered ${asked.res.status}, but the app printed no sign-in link`);
  if (asked.named) named?.();
  const all = { ...vars, link_token: asked.token };
  const body = fillValue(auth.body, all) as Record<string, unknown>;
  const path = fillPath(login.path, all);
  // A link that's opened carries it in its address.
  const res = login.method === "GET"
    ? await http.request("GET", joinUrl(appUrl, `${path}${Object.keys(body).length ? `?${new URLSearchParams(toForm(body))}` : ""}`), headers)
    : await http.request(login.method, joinUrl(appUrl, path), { ...(auth.encoding === "form" ? { form: toForm(body) } : { body }), ...headers });
  return res;
}

async function signInHeaders(
  http: HttpClient,
  appUrl: string,
  auth: AuthConfig,
  creds: Credentials,
  help: SignInHelp,
): Promise<Record<string, string>> {
  if (!creds.builtIn) rememberSecret(creds.password);
  rememberSecret(creds.token);
  if (auth.type === "header") {
    if (!creds.token) throw new SignInError("This account has no token");
    const own = { [auth.header]: auth.scheme ? `${auth.scheme} ${creds.token}` : creds.token };
    return auth.csrf ? { ...csrfHeaders(auth.csrf, await fetchCsrf(http, appUrl, auth.csrf)), ...own } : own;
  }

  if (!creds.email || (!creds.password && !auth.link)) throw new SignInError("This account has no email and password");
  // Behind a CSRF guard the login is a write too: it needs a token of its own first.
  const before = auth.csrf ? await fetchCsrf(http, appUrl, auth.csrf) : undefined;
  const guard = before && auth.csrf ? { Cookie: before.cookie, [auth.csrf.header]: before.token } : undefined;
  let named = false;
  const res = await sendLogin(http, appUrl, auth, creds, guard, help.printed, () => (named = true));
  if (!succeeded(res)) throw new SignInError(`${auth.login} answered ${describe(res)}`);
  help.answer?.(res.json);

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
  if (auth.link) {
    // Whoever it signed in has to be who asked.
    const whose = await whoseSession(http, appUrl, headers, { email: creds.email, userId: help.userId, others: help.others }, res.json, help.reads ?? []);
    if (whose === "somebody else's") throw new SignInError(`${auth.login} signed in a different account from the one the link was for`);
    // The app printed the link beside the address it's for, and nothing it says since goes against that.
    if (!whose && !named) help.unknown?.();
  }
  if (!auth.csrf) return headers;
  // Apps often hand out a new token at sign-in: ask again, as the signed-in account.
  const cookies = mergeCookies(before?.cookie ?? "", headers.Cookie ?? "");
  const after = await fetchCsrf(http, appUrl, auth.csrf, cookies);
  return { ...headers, ...csrfHeaders(auth.csrf, after) };
}
