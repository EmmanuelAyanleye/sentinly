// What one try is, and how its answer is read: result class, field names, leaked markers.

export type ResultClass = "allowed" | "rejected" | "denied" | "error" | "other" | "skipped";

export interface TryRequest {
  method: string;
  /** Path with real ids filled in, as sent. */
  path: string;
  body?: unknown;
}

export interface Try {
  /** "PATCH /api/bookings/{booking_id}" */
  action: string;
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
  /** Why it was skipped. */
  reason?: string;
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
