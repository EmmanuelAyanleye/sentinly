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

/** A request of Sentinly's own that got no answer: which one, what happened, and what to do about it. */
export class RequestError extends Error {
  override readonly name = "RequestError";
  /** What it was for, like "Signing up user 1". */
  what?: string;
  /** What the app printed, when it's Sentinly's own copy and nobody else can see that. */
  printed?: string;

  constructor(
    readonly request: string,
    readonly why: string,
    readonly next: string,
    /** Nothing listens there. The app never started, or is gone. */
    readonly down: boolean,
    cause: unknown,
  ) {
    super("", { cause });
    // As it's read, since what it was for is only known further up.
    Object.defineProperty(this, "message", { get: () => `${this.what ? `${this.what}: ` : ""}${this.request} got no answer: ${this.why}. ${this.next}.${this.printed === undefined ? "" : this.printed ? `\nThe last thing the app printed:\n${this.printed}` : " It printed nothing."}`, configurable: true });
  }
}

/** Says what a request was for, should it get no answer. */
export async function during<T>(what: string, sent: Promise<T>): Promise<T> {
  try {
    return await sent;
  } catch (err) {
    if (err instanceof RequestError) err.what ??= what;
    throw err;
  }
}

const seconds = (ms: number): string => `${ms / 1000} second${ms === 1000 ? "" : "s"}`;

/** What went wrong, from the many ways fetch says so. `stopped` is the request the app was last seen to end without an answer. */
function noAnswer(err: unknown, method: string, url: string, ms: number, status: number | undefined, stopped: RequestError | undefined): RequestError {
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string; errors?: Array<{ code?: string }> } };
  const code = e.cause?.code ?? e.cause?.errors?.[0]?.code ?? "";
  const { origin, pathname } = new URL(url);
  const request = `${method} ${pathname}`;
  const read = method === "GET" || method === "HEAD";
  // Sent twice, a write can do its work twice. So that's never done without a word.
  const once = read ? "" : "Sentinly didn't send it a second time, because it may have changed something. ";
  if (code === "ECONNREFUSED") {
    return stopped
      ? new RequestError(request, `nothing listens at ${origin} any more, and the last request before that was ${stopped.request}, where ${stopped.why}`, "That one may have stopped the app. Look at what the app printed, and at the code of that route. Then run this again", true, err)
      : new RequestError(request, `nothing listens at ${origin}`, "Check that the app is running there, and look at what it printed if it stopped. Then run this again", true, err);
  }
  if (e.name === "TimeoutError") return new RequestError(request, `no ${status === undefined ? "answer" : "end to its answer"} within ${seconds(ms)}`, `${once}If the app is only slow, run this again. If it's always this one, look at what that route waits for`, false, err);
  if (/^(ECONNRESET|EPIPE|UND_ERR_SOCKET)$/.test(code) || (e.message === "terminated" && !code)) {
    const how = status === undefined ? "the app closed the connection without answering" : `the app answered ${status} and closed the connection before the end`;
    return new RequestError(request, how, `${once}The app may have crashed on it. Look at what the app printed, and at the code of that route. Then run this again`, false, err);
  }
  const said = [e.cause?.message ?? e.message ?? String(err), code].filter(Boolean).join(", ").replace(/\s+/g, " ").slice(0, 200);
  return new RequestError(request, `it failed (${said})`, `${once}Look at what the app printed, and send that request yourself to see what comes back`, false, err);
}

export class HttpClient {
  constructor(private readonly fetchImpl: FetchLike = fetch) {}

  /** The last request that the app ended without an answer. */
  private stopped: RequestError | undefined;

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
    const ms = options.timeoutMs ?? 10_000;
    let [res, text]: [Response | undefined, string] = [undefined, ""];
    try {
      res = await this.fetchImpl(url, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(ms) });
      text = await res.text();
    } catch (err) {
      const failed = noAnswer(err, method, url, ms, res?.status, this.stopped);
      if (!failed.down) this.stopped = failed;
      throw failed;
    }
    const { json, tooDeep } = readJson(text);
    return { status: res.status, headers: res.headers, text, json, ...(tooDeep ? { tooDeep } : {}) };
  }
}

/** Join an app base URL and a path like "/api/x", keeping any base path. */
export function joinUrl(base: string, path: string): string {
  return base.replace(/\/+$/, "") + (path.startsWith("/") ? path : `/${path}`);
}
