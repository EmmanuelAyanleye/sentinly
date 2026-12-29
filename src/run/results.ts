// What one try is, and how its answer is read: result class, field names, leaked markers.
import type { Shown } from "../firebase/backend.js";
import { namesIn, type TheirField } from "./owned.js";

export type ResultClass = "allowed" | "rejected" | "denied" | "error" | "other" | "skipped" | "unclear";

/** What reading the record back as its owner showed after a write. */
export type ReadBack = "changed" | "unchanged" | "gone" | "unknown";

export interface Checked {
  /** The action that read the record, like "GET /bookings/{id}". */
  read: string;
  /** The fields compared. */
  fields: string[];
  /** Fields the write sent that the read doesn't show. */
  unseen?: string[];
  /** Kinds of record that belong under this one, and that a fresh one has none of. */
  children?: string[];
}

export interface TryRequest {
  method: string;
  /** Path with real ids filled in, as sent. */
  path: string;
  body?: unknown;
  /** Headers a variant added, like X-HTTP-Method-Override. Never the sign-in. */
  headers?: Record<string, string>;
}

/** The security rule that let a request through. */
export interface RuleRef {
  file: string;
  line: number;
  /** "/orders/{orderId}" */
  match: string;
  /** "allow read: if request.auth != null" */
  allow: string;
  /** What to write there instead. */
  fix: string;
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
  /** Which fields those were in. */
  theirs?: TheirField[];
  /** For private_field: the fields, like password_hash. */
  exposed?: string[];
  /** For a write that changed nothing: what was read before and after. */
  checked?: Checked;
  /** The same write changed nothing for the record's owner either, or the same read showed them nothing, so there was nothing to see. */
  noEffect?: boolean;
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
  /** On a database with security rules: what was done with the record, and the rule that allowed it. */
  op?: "get" | "list" | "create" | "update" | "delete";
  rule?: RuleRef;
  /** Records of this kind belong to nobody. */
  unowned?: true;
  /** The rule asks for this kind of user, and an ordinary one can't do it. */
  granted?: true;
  /** The start of the answer, kept only for replay and for a report. */
  answer?: string;
  /** With the answer, for security rules: what was in the database, and the request as it was sent. */
  sent?: Sent;
  /** With a function of the project's: what came of it in a few words, and everything that showed it. */
  did?: string;
  shown?: Shown;
  /** With the answer, for extra fields: the ones that reading it back shows at all, whatever is in them. */
  shows?: string[];
}

export interface Sent {
  docs: Array<{ path: string; fields: unknown }>;
  method: string;
  path: string;
  body?: unknown;
  as?: { uid: string; claims: Record<string, unknown> };
}

/** { "booking": { … } } → the booking. */
export function unwrap(json: unknown): unknown {
  const inner = isObject(json) ? Object.values(json) : [];
  return inner.length === 1 && isObject(inner[0]) ? inner[0] : json;
}

/** What compareRecord went by, and whether the write asked for a value the record didn't have. */
export function comparedFields(before: unknown, body: unknown): { fields: string[]; unseen: string[]; asked: boolean } {
  const was = unwrap(before);
  const record = isObject(was) ? was : {};
  const sent = isObject(body) ? Object.keys(body) : [];
  const shown = sent.filter((k) => k in record);
  return {
    fields: shown.length ? shown : fieldsOf(was),
    unseen: shown.length ? [] : sent,
    asked: shown.some((k) => JSON.stringify(record[k]) !== JSON.stringify((body as Record<string, unknown>)[k])),
  };
}

export const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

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
  // A name that is data is written once, however many there are.
  return [...new Set(Object.keys(obj).map(namesIn(obj as Record<string, unknown>)))].sort();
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
