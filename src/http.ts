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
}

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
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    return { status: res.status, headers: res.headers, text, json };
  }
}

/** Join an app base URL and a path like "/api/x", keeping any base path. */
export function joinUrl(base: string, path: string): string {
  return base.replace(/\/+$/, "") + (path.startsWith("/") ? path : `/${path}`);
}
