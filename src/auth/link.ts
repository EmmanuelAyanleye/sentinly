// Apps that sign people in by a link sent to them, with no password. On somebody's own computer such an
// app usually prints the link, and the throwaway copy's output is Sentinly's to read. Never with an app
// that's already running: what that one prints isn't.
import type { AuthConfig } from "../config/schema.js";
import type { HttpResponse } from "../http.js";
import { plain } from "../said.js";
import { rememberSecret } from "../secrets.js";
import { isTestEmail } from "./test-email.js";

/** What the copy prints, from a point on. */
export interface Printed {
  mark(): number;
  since(mark: number): string;
}

export type LinkConfig = NonNullable<Extract<AuthConfig, { type: "token" | "cookie" }>["link"]>;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** One at a time, and none twice: a link that's printed late must never sign somebody else in. */
const states = new WeakMap<Printed, { last: Promise<unknown>; seen: Set<string> }>();

/** The sign-in tokens in some output: ?token=… in a link, or the long last part of its path. */
export function linkTokens(text: string): Array<{ token: string; at: number }> {
  const out: Array<{ token: string; at: number }> = [];
  for (const m of plain(text).matchAll(/\bhttps?:\/\/[^\s"'`<>\\)\]]+/g)) {
    let url: URL;
    try {
      url = new URL(m[0].replace(/[.,;:!]+$/, ""));
    } catch {
      continue;
    }
    // Behind a #, for a page that reads it itself: #/verify?token=…
    const query = [...url.searchParams, ...new URLSearchParams(url.hash.replace(/^#[^?]*\?|^#/, ""))].filter(([, v]) => v.length >= 6);
    const named = query.find(([k]) => /token|code|secret|ticket|magic|otp|^(key|t|k)$/i.test(k));
    const last = url.pathname.split("/").filter(Boolean).at(-1) ?? "";
    const token = named?.[1] ?? (last.length >= 16 && /\d/.test(last) ? decodeURIComponent(last) : undefined);
    if (token) out.push({ token, at: m.index });
  }
  return out;
}

const ADDRESS = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;
/** Before an address: what makes it the one a message goes to. "to: a@b.c", "Sign-in link for a@b.c". */
const SENT_TO = /\b(to|for|recipients?|link)\b[^\n@]{0,40}$/i;
/** A line about a request or a query. The address in it is what was asked, and says nothing about the link. */
const A_REQUEST = /\b(GET|POST|PUT|PATCH)\s+\/|\b(select|insert|update)\s.*\b(from|into|set)\b|\bparam(eter)?s?\b/i;
/** From the address to the link, at most: a whole e-mail may be printed in between. */
const BESIDE = 2_000;

/** Did the app itself say this link is for that address: on the same line, or above it as who the message goes to? */
function isFor(text: string, link: { token: string; at: number }, email: string): boolean {
  const start = text.lastIndexOf("\n", link.at) + 1;
  const end = (text.indexOf("\n", link.at) + 1 || text.length + 1) - 1;
  // The same link may be there twice, as a button and written out.
  const others = linkTokens(text).filter((l) => l.token !== link.token).map((l) => l.at);
  if (others.some((at) => at >= start && at < end)) return false;
  const named = [...text.slice(start, end).replaceAll(/%40/gi, "@").replaceAll(/%2B/gi, "+").matchAll(ADDRESS)].map((m) => m[0]);
  if (!named.some(isTestEmail)) {
    // Back to the link before this one, which has an address of its own.
    const from = Math.max(0, link.at - BESIDE, ...others.filter((at) => at < start).map((at) => text.indexOf("\n", at) + 1));
    for (const line of text.slice(from, start).split("\n")) {
      if (!A_REQUEST.test(line)) named.push(...[...line.matchAll(ADDRESS)].filter((m) => SENT_TO.test(line.slice(0, m.index))).map((m) => m[0]));
    }
  }
  const people = new Set(named.filter(isTestEmail).map((a) => a.toLowerCase()));
  return people.size === 1 && people.has(email.toLowerCase());
}

/**
 * Send what makes the app print a link, and wait for that link. No token when none came.
 * `named`: the app printed it beside that address.
 */
export async function askForLink(printed: Printed, email: string, send: () => Promise<HttpResponse>, waitMs = 5_000): Promise<{ res: HttpResponse; token?: string; named?: true }> {
  let state = states.get(printed);
  if (!state) states.set(printed, (state = { last: Promise.resolve(), seen: new Set() }));
  const { seen, last } = state;
  const mine = last.then(async () => {
    // What came before is all printed once nothing new comes for a moment.
    let mark = printed.mark();
    for (let i = 0; i < 20; i++) {
      await wait(50);
      const now = printed.mark();
      if (now === mark) break;
      mark = now;
    }
    const res = await send();
    if (res.status < 200 || res.status > 399) return { res };
    for (const until = Date.now() + waitMs; ; await wait(25)) {
      const text = plain(printed.since(mark));
      const fresh = linkTokens(text).filter((l) => !seen.has(l.token));
      // Beside the address it was sent to, when the app prints that too.
      const named = text.toLowerCase().indexOf(email.toLowerCase());
      const found = (named !== -1 && fresh.find((l) => l.at >= named)) || fresh.at(-1);
      if (found) {
        for (const l of fresh) {
          seen.add(l.token);
          rememberSecret(l.token);
        }
        return { res, token: found.token, ...(isFor(text, found, email) ? { named: true as const } : {}) };
      }
      if (Date.now() > until) return { res };
    }
  });
  state.last = mine.catch(() => undefined);
  return mine;
}
