// Sign in as one account and return the headers every later request should carry.
import type { AuthConfig } from "../config/schema.js";
import { HttpClient, joinUrl, type HttpResponse } from "../http.js";
import { rememberHeaders, rememberSecret, snippet } from "../secrets.js";
import { fillValue, readField, splitAction, toForm } from "./template.js";

export interface Credentials {
  email?: string;
  password?: string;
  token?: string;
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
  const headers = await signInHeaders(http, appUrl, auth, creds);
  rememberHeaders(headers);
  return headers;
}

async function signInHeaders(
  http: HttpClient,
  appUrl: string,
  auth: AuthConfig,
  creds: Credentials,
): Promise<Record<string, string>> {
  rememberSecret(creds.password);
  rememberSecret(creds.token);
  if (auth.type === "header") {
    if (!creds.token) throw new SignInError("This account has no token");
    return { [auth.header]: auth.scheme ? `${auth.scheme} ${creds.token}` : creds.token };
  }

  if (!creds.email || !creds.password) throw new SignInError("This account has no email and password");
  const { method, path } = splitAction(auth.login);
  const body = fillValue(auth.body, { email: creds.email, password: creds.password });
  const res = await http.request(
    method,
    joinUrl(appUrl, path),
    auth.encoding === "form" ? { form: toForm(body) } : { body },
  );
  if (!succeeded(res)) throw new SignInError(`${auth.login} answered ${describe(res)}`);

  if (auth.type === "token") {
    const token = readField(res.json, auth.token_field);
    if (typeof token !== "string" || token === "") {
      throw new SignInError(`${auth.login} answered without a "${auth.token_field}" field`);
    }
    return { [auth.header]: auth.scheme ? `${auth.scheme} ${token}` : token };
  }

  const cookie = cookieHeader(res.headers);
  if (!cookie) throw new SignInError(`${auth.login} answered ${res.status} but didn't set a cookie`);
  return { Cookie: cookie };
}
