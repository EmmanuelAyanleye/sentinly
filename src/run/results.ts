// What one try is, and how its answer is read: result class, field names, leaked markers.

export type ResultClass = "allowed" | "rejected" | "denied" | "error" | "other" | "skipped" | "unclear";

/** What reading the record back as its owner showed after a write. */
export type ReadBack = "changed" | "unchanged" | "gone" | "unknown";

export interface TryRequest {
  method: string;
  /** Path with real ids filled in, as sent. */
  path: string;
  body?: unknown;
  /** Headers a variant added, like X-HTTP-Method-Override. Never the sign-in. */
  headers?: Record<string, string>;
}

export interface Try {
  /** "PATCH /api/bookings/{booking_id}" */
  action: string;
  /** Which pass made it: main, extra_fields, variant:<name>, broken_token, param_swap or file_link. */
  pass: string;
  /** The caller's role, or "anonymous" when signed out. */
  role: string;
  /** The caller's label, like "customer 1", or "signed out". */
  caller: string;
  /**
   * Whose record or value the request was aimed at: own, other (the other
   * account of the same role), other:<role>, other_tenant,
   * other_tenant:<role>, mixed (own parent with another account's child),
   * seen (an id seen in an answer, owner unknown) or none.
   */
  target: string;
  /** Label of the account that owns the target, when known. */
  targetOwner?: string;
  request: TryRequest;
  status?: number;
  result: ResultClass;
  /** Status the same request got when sent as the target's owner. */
  ownerStatus?: number;
  /** Field names in the answer, sorted. */
  fields: string[];
  /** Labels of other accounts whose markers came back in the answer. */
  leaks: string[];
  /** After a write: what reading the record back as its owner showed. */
  readBack?: ReadBack;
  /** Extra fields that were sent and then read back with the sent value. */
  stuck?: string[];
  /**
   * Yellow observations: private_field, chatty_error, cacheable, cors_any_origin,
   * exists_differs, counts_others, guessable_ids.
   */
  notes?: string[];
  /** True when a try that looked like a hole didn't happen again on its second run. */
  flaky?: boolean;
  /** Why it was skipped. */
  reason?: string;
  /** The start of the answer, kept only for replay. */
  answer?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Compare a record read before and after a write. With an object body, only
 * the fields the body set are compared, so fields the app changes by itself
 * (timestamps) don't count.
 */
export function compareRecord(
  before: { status: number; json: unknown } | undefined,
  after: { status: number; json: unknown } | undefined,
  body: unknown,
): ReadBack {
  if (!before || !after || before.status < 200 || before.status > 299) return "unknown";
  if (after.status === 404 || after.status === 410) return "gone";
  if (after.status < 200 || after.status > 299) return "unknown";
  if (isObject(body) && isObject(before.json) && isObject(after.json)) {
    const a = after.json;
    const b = before.json;
    const keys = Object.keys(body).filter((k) => k in a || k in b);
    if (keys.length) return keys.some((k) => JSON.stringify(a[k]) !== JSON.stringify(b[k])) ? "changed" : "unchanged";
  }
  return JSON.stringify(after.json) === JSON.stringify(before.json) ? "unchanged" : "changed";
}

/** The build spec's result classes. Only "allowed" counts as getting through. */
export function classify(status: number): ResultClass {
  if (status >= 200 && status <= 299) return "allowed";
  if (status === 400 || status === 409 || status === 422) return "rejected";
  if (status === 401 || status === 403 || status === 404 || status === 405) return "denied";
  if (status >= 500) return "error";
  return "other";
}

/** Top-level field names of a JSON answer, or of the first object in a list. */
export function fieldsOf(json: unknown): string[] {
  let obj: unknown = json;
  if (Array.isArray(json)) obj = json.find((x) => x !== null && typeof x === "object" && !Array.isArray(x));
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return [];
  return Object.keys(obj).sort();
}

export interface Marked {
  label: string;
  /** Strings that only this account's data contains: its marker, its email. */
  marks: string[];
}

/** Labels of accounts (other than the ones excluded) whose marks appear in the text. */
export function findLeaks(text: string, accounts: Marked[], exclude: Set<string>): string[] {
  const found: string[] = [];
  for (const a of accounts) {
    if (exclude.has(a.label)) continue;
    if (a.marks.some((m) => m.length >= 6 && text.includes(m))) found.push(a.label);
  }
  return found.sort();
}
