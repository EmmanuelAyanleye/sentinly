// Whose is what came back? Secrets that an answer gives away, and which of its fields hold another
// account's data. Both need the whole run: what each request made is its caller's own.
import { createHash } from "node:crypto";
import type { HttpResponse } from "../http.js";
import type { Marked } from "./results.js";

export interface Secret {
  /** Its key in the answer, like tracking_token. */
  field: string;
  value: string;
  /** A password, or its hash, is nobody's to see. A key is fine for whoever it was made for. */
  kind: "nobody" | "owner";
  /** The objects it's in, the nearest first. */
  around: Array<Record<string, unknown>>;
}

const PASSWORD = /passw(or)?d|passphrase|pwd/i;
const PASSWORD_HASH = /^(\$(2[abxy]?|argon2\w*|scrypt|pbkdf2[\w-]*|[156])\$|pbkdf2_\w+\$|argon2\$|bcrypt\$)/;
const KEY = /hash|secret|token|api_?key|private_?key/i;
/** token_type, tokens_used, token_expires_at: about one, not one. */
const ABOUT = /^(has|is|needs|no)_|(type|kind|name|count|used|left|limit|total|symbol|ttl|expir\w*|_at|At|_in|_?ids?|Id)$/;

/** Private-looking values anywhere in a JSON answer. A null, a yes or no, or a word too short to be a key isn't one. */
export function secretsIn(json: unknown, around: Secret["around"] = []): Secret[] {
  if (around.length > 6 || json === null || typeof json !== "object") return [];
  if (Array.isArray(json)) return json.flatMap((x) => secretsIn(x, around));
  const here = [json as Record<string, unknown>, ...around];
  return Object.entries(json).flatMap(([field, v]): Secret[] => {
    if (v !== null && typeof v === "object") {
      // tokens: ["…", "…"]
      if (Array.isArray(v)) return v.flatMap((x) => (typeof x === "string" ? of(field, x) : secretsIn(x, here)));
      return secretsIn(v, here);
    }
    return typeof v === "string" || typeof v === "number" ? of(field, String(v)) : [];
  });
  function of(field: string, value: string): Secret[] {
    if (!value || ABOUT.test(field)) return [];
    if (PASSWORD.test(field) || PASSWORD_HASH.test(value)) return [{ field, value, kind: "nobody", around: here }];
    return KEY.test(field) && value.length >= 8 ? [{ field, value, kind: "owner", around: here }] : [];
  }
}

/** One field of an answer with another account's data in it. */
export interface TheirField {
  /** The account, like "customer 2". */
  of: string;
  /** Where: "employer.email", "X-Note header", or "" for somewhere in the text. */
  field: string;
  /** Stands for the value, to see it again elsewhere. Never the value itself. */
  value: string;
  /** The value is that account's alone, like its email, and not the marker Sentinly writes in every text field. */
  unique?: true;
}

/** Every write marks its text with its own number, so an edited record has the same value as before. */
const stamp = (v: string) => createHash("sha256").update(v.replace(/(sn-mark-[\w-]+?)-w\d+/g, "$1")).digest("hex").slice(0, 12);

/** Which fields hold data of other accounts: the same accounts findLeaks finds, field by field. */
export function theirFields(answer: HttpResponse, accounts: Marked[], exclude: Set<string>): TheirField[] {
  const others = accounts.filter((a) => !exclude.has(a.label)).map((a) => ({ label: a.label, marks: a.marks.filter((m) => m.length >= 6) }));
  const found = new Map<string, TheirField>();
  const look = (text: string, field: string) => {
    for (const a of others) {
      const mark = a.marks.find((m) => text.includes(m));
      if (!mark) continue;
      const value = stamp(text);
      found.set(`${a.label}\n${field}\n${value}`, { of: a.label, field, value, ...(mark === text && !mark.startsWith("sn-mark-") ? { unique: true as const } : {}) });
    }
  };
  const walk = (v: unknown, path: string[], depth: number): void => {
    if (typeof v === "string") look(v, path.join("."));
    else if (depth > 12 || v === null || typeof v !== "object") return;
    else if (Array.isArray(v)) v.forEach((x) => walk(x, path, depth + 1));
    else for (const [k, x] of Object.entries(v)) walk(x, [...path, k], depth + 1);
  };
  walk(answer.json, [], 0);
  const inJson = new Set([...found.values()].map((f) => f.of));
  answer.headers.forEach((value, name) => {
    let text = value;
    try {
      text = `${value}\n${decodeURIComponent(value)}`;
    } catch {
      // not percent-encoded
    }
    look(text, `${name} header`);
  });
  // Not a field: a page, an error text, a key.
  for (const a of others) if (!inJson.has(a.label) && a.marks.some((m) => answer.text.includes(m))) found.set(`${a.label}\n`, { of: a.label, field: "", value: "" });
  return [...found.values()].sort((a, b) => (a.of + a.field < b.of + b.field ? -1 : 1));
}

// ---------- the same field in two answers ----------

const WRAPPER = /^(items?|data|results?|rows|list|records?|entries|page|response|payload|body)$/;
const wordsOf = (s: string) => s.replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z\d]+/).filter(Boolean);
const single = (w: string) => (/ies$/.test(w) ? `${w.slice(0, -3)}y` : /[^s]s$/.test(w) ? w.slice(0, -1) : w);

/** What an action answers with: a job for /jobs and /jobs/{id}, an application for /jobs/{id}/applications. */
function thingsOf(action: string): string[] {
  const segs = action.slice(action.indexOf(" ") + 1).split("?")[0]!.split("/").filter(Boolean);
  const names = segs.filter((s) => !s.startsWith("{"));
  const last = names.at(-1) ?? "";
  const at = segs.lastIndexOf(last);
  const before = at > 0 && segs[at - 1]!.startsWith("{") ? names.at(-2) : undefined;
  // /jobs/{id}/summary is still about the job.
  return [last, ...(before && !/s$/.test(last) ? [before] : [])].map((n) => wordsOf(n).map(single).join(" ")).filter(Boolean);
}

/**
 * Is this field, in this action's answer, the one another action shows? Every text field of a test
 * record holds the same marker, so the value alone says nothing: a private note isn't public because
 * a title is. The names have to match, with what they're about: job_title or job.title here, and the
 * title of a job there.
 */
export function sameField(here: { action: string; field: string }, there: { action: string; field: string }): boolean {
  const split = (f: string) => {
    const path = f.split(".");
    return { leaf: wordsOf(path.at(-1)!), holders: path.slice(0, -1).filter((p) => !WRAPPER.test(p)).map((p) => wordsOf(p).map(single).join(" ")) };
  };
  if (!here.field || !there.field || / header$/.test(here.field) || / header$/.test(there.field)) return false;
  const a = split(here.field);
  const b = split(there.field);
  const theirs = [...(b.holders.length ? [b.holders.at(-1)!] : thingsOf(there.action)).map((h) => `${h} ${b.leaf.join(" ")}`), ...(b.leaf.length > 1 ? [b.leaf.join(" ")] : [])];
  return thingsOf(here.action).some((thing) => theirs.some((t) => ` ${[thing, ...a.holders, ...a.leaf].join(" ")}`.endsWith(` ${t}`)));
}
