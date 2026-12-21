// One small wrapper around fetch, so every request has a timeout and tests can swap fetch out.

export type FetchLike = typeof fetch;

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
