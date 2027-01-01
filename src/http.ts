// One small wrapper around fetch, so every request has a timeout and tests can swap fetch out.

import { Socket } from "node:net";

export type FetchLike = typeof fetch;

/**
 * Before each request, fetch tells the connection how urgent it is. When the other side has just closed it, macOS
 * says no to that, and Node.js throws it where nothing can catch it: the whole program ends. An app that crashes
 * closes connections like that. Without the hint, the request finds out by itself and fails as any other does.
 */
const sockets = Socket.prototype as unknown as { setTypeOfService?: (this: Socket, tos: number) => Socket };
const setHint = sockets.setTypeOfService;
if (setHint) {
  sockets.setTypeOfService = function (tos) {
    try {
      return setHint.call(this, tos);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).syscall === "setTypeOfService") return this;
      throw err;
    }
  };
}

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
  /** The app may still be starting: no answer yet doesn't mean it stopped. */
  starting?: boolean;
}

/** A request of Sentinly's own that got no answer: which one, what happened, and what to do about it. */
export class RequestError extends Error {
  override readonly name = "RequestError";
  /** What it was for, like "Signing up user 1". */
  what?: string;
  /** It waited, and no answer came in time. */
  late?: true;
  /** The app closed the connection. */
  cut?: true;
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

/** Who a request went to, and what to look at when there's no answer. */
export interface Service {
  it: string;
  look: string;
  start: string;
}
const APP: Service = { it: "the app", look: "Look at what the app printed, and at the code of that route", start: "Check that the app is running there, and look at what it printed if it stopped" };

/** What went wrong, from the many ways fetch says so. `before` is the request before it, and what came of that. */
function noAnswer(err: unknown, method: string, url: string, ms: number, status: number | undefined, { it, look, start }: Service, before?: string): RequestError {
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string; errors?: Array<{ code?: string }> } };
  const code = e.cause?.code ?? e.cause?.errors?.[0]?.code ?? "";
  const { origin, pathname } = new URL(url);
  const request = `${method} ${pathname}`;
  const read = method === "GET" || method === "HEAD";
  // Sent twice, a write can do its work twice. So that's never done without a word.
  const once = read ? "" : "Sentinly didn't send it a second time, because it may have changed something. ";
  if (code === "ECONNREFUSED") {
    return before
      ? new RequestError(request, `nothing listens at ${origin} any more, and the last request before that was ${before}`, `That one may have stopped ${it}. ${look}. Then run this again`, true, err)
      : new RequestError(request, `nothing listens at ${origin}`, `${start}. Then run this again`, true, err);
  }
  if (e.name === "TimeoutError") return Object.assign(new RequestError(request, `no ${status === undefined ? "answer" : "end to its answer"} within ${seconds(ms)}`, `${once}If ${it} is only slow, run this again. If it's always this one, look at what it waits for`, false, err), { late: true as const });
  if (/^(ECONNRESET|EPIPE|UND_ERR_SOCKET)$/.test(code) || (e.message === "terminated" && !code)) {
    const how = status === undefined ? `${it} closed the connection without answering` : `${it} answered ${status} and closed the connection before the end`;
    return Object.assign(new RequestError(request, how, `${once}${it[0]!.toUpperCase()}${it.slice(1)} may have crashed on it. ${look}. Then run this again`, false, err), { cut: true as const });
  }
  const said = [e.cause?.message ?? e.message ?? String(err), code].filter(Boolean).join(", ").replace(/\s+/g, " ").slice(0, 200);
  return new RequestError(request, `it failed (${said})`, `${once}${look}. Then send that request yourself to see what comes back`, false, err);
}

/** Send one request, once, and read its answer to the end. Without an answer, it's a RequestError. */
export async function ask(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string },
  options: { ms: number; of?: Service; before?: string; fetchImpl?: FetchLike },
): Promise<{ status: number; headers: Headers; text: string }> {
  let status: number | undefined;
  try {
    const res = await (options.fetchImpl ?? fetch)(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(options.ms) });
    status = res.status;
    return { status, headers: res.headers, text: await res.text() };
  } catch (err) {
    throw noAnswer(err, init.method ?? "GET", url, options.ms, status, options.of ?? APP, options.before);
  }
}

export class HttpClient {
  constructor(private readonly fetchImpl: FetchLike = fetch) {}

  /** By address: the last read that was answered. Asked again to see whether the app still answers anything. */
  private readonly answered = new Map<string, { url: string; headers: Record<string, string> }>();
  /** By address: which request the app stopped answering at. */
  private readonly silent = new Map<string, string>();

  /** Ask again whether it answers, though it stopped before. */
  tryAgain(): void {
    this.silent.clear();
  }

  /**
   * One slow request isn't an app that's stuck. So something it answered before is asked again, more than once:
   * waiting out every request there is, on an app that answers none, takes a quarter of an hour and shows nothing.
   */
  private async stillAnswers(origin: string, ms: number): Promise<boolean> {
    const front = { url: `${origin}/`, headers: {} };
    const last = this.answered.get(origin) ?? front;
    for (const { url, headers } of [last, front, last]) {
      try {
        await ask(url, { headers }, { ms, fetchImpl: this.fetchImpl });
        return true;
      } catch (err) {
        // Closing the connection is something too. Whether anything still listens there, the next request finds out.
        if (!(err instanceof RequestError && err.late)) return true;
      }
    }
    return false;
  }

  /**
   * After the app closed the connection: does it still answer anything? One that crashed can take connections for a
   * moment longer and cuts those off too, and one that's broken may go on doing that. So something it answered before
   * is asked again, and its front page, for about two seconds. Without that, the request after the crash would be
   * named as the one that stopped it. An app that never answered anything isn't asked: that's no change.
   */
  private async answersNothing(origin: string, ms: number): Promise<boolean> {
    const last = this.answered.get(origin);
    if (!last) return false;
    let late = 0;
    for (const wait of [0, 30, 60, 120, 240, 480, 960]) {
      await new Promise((done) => setTimeout(done, wait));
      for (const { url, headers } of [last, { url: `${origin}/`, headers: {} }]) {
        try {
          await ask(url, { headers }, { ms, fetchImpl: this.fetchImpl });
          return false;
        } catch (err) {
          // Nothing listens there any more: the next request finds that out, and which one it was.
          if (!(err instanceof RequestError) || err.down) return false;
          // Waiting that long each time shows nothing more.
          if (err.late && ++late === 3) return true;
        }
      }
    }
    return true;
  }

  /** The last request, and what came of it: the one to look at when the app is gone after. */
  private before: string | undefined;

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
    const { origin, pathname } = new URL(url);
    const stopped = (cause: unknown) => Object.assign(new RequestError(`${method} ${pathname}`, this.silent.get(origin)!, `That one may have stopped the app. ${APP.look}. Then run this again`, true, cause), { late: true as const });
    if (this.silent.has(origin)) throw stopped(undefined);
    const ms = options.timeoutMs ?? 10_000;
    const { status, headers: got, text } = await ask(url, { method, headers, body }, { ms, before: this.before, fetchImpl: this.fetchImpl }).catch(async (err: unknown) => {
      if (err instanceof RequestError && !err.down) this.before = `${err.request}, where ${err.why}`;
      if (err instanceof RequestError && err.late && !options.starting && !(await this.stillAnswers(origin, ms))) {
        this.silent.set(origin, `${err.request} got ${err.why}, and nothing after it got an answer either`);
        throw stopped(err);
      }
      if (err instanceof RequestError && err.cut && !options.starting && (await this.answersNothing(origin, ms))) {
        this.silent.set(origin, `at ${err.request} ${err.why}, and nothing after it got an answer either`);
        throw stopped(err);
      }
      throw err;
    });
    if (method === "GET") this.answered.set(origin, { url, headers });
    this.before = `${method} ${pathname}, which it answered with ${status}`;
    const { json, tooDeep } = readJson(text);
    return { status, headers: got, text, json, ...(tooDeep ? { tooDeep } : {}) };
  }
}

/** Join an app base URL and a path like "/api/x", keeping any base path. */
export function joinUrl(base: string, path: string): string {
  return base.replace(/\/+$/, "") + (path.startsWith("/") ? path : `/${path}`);
}
