// One small wrapper around fetch, so every request has a timeout and tests can swap fetch out.

export type FetchLike = typeof fetch;

export interface HttpResponse {
  status: number;
  headers: Headers;
  text: string;
  /** Parsed body when it's JSON, otherwise undefined. */
  json: unknown;
  /** How many levels deep the JSON goes, when that's more than Sentinly reads. `json` isn't set then. */
  tooDeep?: number;
}

/** Levels of lists and objects inside each other that Sentinly reads. What walks through them would run out of room far below what an app can send. */
export const DEEPEST = 500;

/** How deep JSON goes, counted without going into it. */
function levelsOf(text: string): number {
  let [now, most] = [0, 0];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x22) {
      // Past a string, whatever is in it.
      for (i++; i < text.length && text.charCodeAt(i) !== 0x22; i++) if (text.charCodeAt(i) === 0x5c) i++;
    } else if (c === 0x5b || c === 0x7b) most = Math.max(most, ++now);
    else if (c === 0x5d || c === 0x7d) now--;
  }
  return most;
}

/** Text as JSON: nothing when it isn't, and how deep it goes when that's too deep to read. */
export function readJson(text: string): { json?: unknown; tooDeep?: number } {
  if (!text) return {};
  try {
    const json: unknown = JSON.parse(text);
    const levels = json !== null && typeof json === "object" ? levelsOf(text) : 0;
    return levels > DEEPEST ? { tooDeep: levels } : { json };
  } catch {
    return {};
  }
}

const levels = (n: number): string => n.toLocaleString("en-US");
/** "nested 3,200 levels deep, and Sentinly reads 500" */
export const sayDepth = (deep: number): string => `nested ${levels(deep)} levels deep, and Sentinly reads ${levels(DEEPEST)}`;
/** For after a message about something that wasn't in an answer. */
export const whyUnread = (res: Pick<HttpResponse, "tooDeep">): string => (res.tooDeep ? `. The answer is ${sayDepth(res.tooDeep)}, so nothing in it could be read` : "");

export interface RequestOptions {
  headers?: Record<string, string>;
  /** Sent as JSON. */
  body?: unknown;
  /** Sent as application/x-www-form-urlencoded instead of JSON. */
  form?: Record<string, string>;
  timeoutMs?: number;
}

export class HttpClient {
  constructor(private readonly fetchImpl: FetchLike = fetch) {}

  /** Sent with every request unless the request sets its own, like Supabase's apikey. */
  defaultHeaders: Record<string, string> = {};

  async request(method: string, url: string, options: RequestOptions = {}): Promise<HttpResponse> {
    const headers: Record<string, string> = { Accept: "application/json", ...this.defaultHeaders, ...options.headers };
    let body: string | undefined;
    if (options.form !== undefined) {
      body = new URLSearchParams(options.form).toString();
      headers["Content-Type"] ??= "application/x-www-form-urlencoded";
    } else if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers["Content-Type"] ??= "application/json";
    }
    const res = await this.fetchImpl(url, {
      method,
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
    const text = await res.text();
    const { json, tooDeep } = readJson(text);
    return { status: res.status, headers: res.headers, text, json, ...(tooDeep ? { tooDeep } : {}) };
  }
}

/** Join an app base URL and a path like "/api/x", keeping any base path. */
export function joinUrl(base: string, path: string): string {
  return base.replace(/\/+$/, "") + (path.startsWith("/") ? path : `/${path}`);
}
