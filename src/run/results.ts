// What one try is, and how its answer is read: result class, field names, leaked markers.
import { enveloped } from "../auth/template.js";
import type { Shown } from "../firebase/backend.js";
import { namesIn, type TheirField } from "./owned.js";
import type { GotFields } from "./things.js";

export type ResultClass = "allowed" | "rejected" | "denied" | "error" | "other" | "skipped" | "unclear";

/** What reading the record back as its owner showed after a write. */
export type ReadBack = "changed" | "unchanged" | "gone" | "unknown";

/**
 * What an answer had in it: something Sentinly saved for the caller ("own"), only other things ("other"),
 * or nothing but ids and what was asked for ("nothing"). Not set for a list of other things.
 */
export type Holds = "own" | "other" | "nothing";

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

/** A request without an answer, by its action. */
export interface Unanswered {
  action: string;
  /** Who sent it, and on whose record. */
  who: string;
  /** Whose record it was, when it wasn't their own. */
  whose?: string;
  why: string;
  /** What had become of the record, read again as its owner. */
  readBack?: "gone" | "changed";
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
  /** With the answer, for a read somebody signed in was allowed: whose things were in it. */
  holds?: Holds;
  /** And which thing of theirs each of its fields came from. */
  got?: GotFields;
  /**
   * With the answer, for a read of the caller's own record: the same for three of their records, each read before
   * anything else was tried. null where it was refused. An answer about the wrong one of them shows here.
   */
  fresh?: Array<GotFields | null>;
  /** With the answer, for a write by a record's own owner: what else of theirs it did something to. */
  beside?: Beside[];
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

/** What a write did to something it wasn't about. `kind` is the resource, like "invoices", or somebody's account. */
export interface Beside {
  kind: string;
  /** gone: whoever it belongs to can't read it any more. */
  did: "gone" | "changed";
  /** It isn't the caller's own. */
  other?: true;
  /** What changed in it. */
  fields?: string[];
}

export interface Sent {
  docs: Array<{ path: string; fields: unknown }>;
  method: string;
  path: string;
  body?: unknown;
  as?: { uid: string; claims: Record<string, unknown> };
}

/**
 * Reads that nobody signed in was tried on somebody else's record with, since Sentinly doesn't know an id that's surely
 * theirs. Not one that anybody signed out can read: whose it is doesn't matter there.
 */
export function withoutTheirId(tries: Array<Pick<Try, "action" | "pass" | "role" | "target" | "result" | "reason">>): string[] {
  const main = tries.filter((t) => t.pass === "main");
  const open = new Set(main.filter((t) => t.role === "anonymous" && t.result === "allowed").map((t) => t.action));
  const theirs = new Map<string, boolean[]>();
  for (const t of main) {
    if (t.role === "anonymous" || t.target === "own" || open.has(t.action)) continue;
    const key = `${t.action}\n${t.role}`;
    theirs.set(key, [...(theirs.get(key) ?? []), t.result === "skipped" && /^no value for \{/.test(t.reason ?? "")]);
  }
  return [...new Set([...theirs].filter(([, all]) => all.every(Boolean)).map(([key]) => key.split("\n")[0]!))].sort();
}

/** { "booking": { … } } → the booking. */
export function unwrap(json: unknown): unknown {
  const whole = enveloped(json);
  if (whole) return whole;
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

/** Every value in an answer. The key says which item of a list it's in, and `field` doesn't: "tags[2].name" is "tags[].name". */
function valuesIn(json: unknown): Map<string, { field: string; value: string }> {
  const out = new Map<string, { field: string; value: string }>();
  const walk = (v: unknown, at: string, field: string): void => {
    if (Array.isArray(v) && v.length) return v.forEach((x, i) => walk(x, `${at}[${i}]`, `${field}[]`));
    if (!isObject(v) || !Object.keys(v).length) return void out.set(at, { field, value: JSON.stringify(v) ?? "" });
    const name = namesIn(v);
    for (const [k, x] of Object.entries(v)) walk(x, at ? `${at}.${k}` : k, field ? `${field}.${name(k)}` : name(k));
  };
  walk(json, "", "");
  return out;
}

export interface Difference {
  /** "paid", or "items[].amount". */
  field: string;
  /** As JSON. Undefined where it wasn't there. */
  was?: string;
  is?: string;
}

/** The same part of both: { "note": { … } } → the note, when both are written like that. */
const unwrapBoth = (before: unknown, after: unknown): [unknown, unknown] => {
  const same = isObject(before) && isObject(after) && Object.keys(before).join() === Object.keys(after).join();
  return same ? [unwrap(before), unwrap(after)] : [before, after];
};

/** What's different between two reads of the same thing. */
export function differences(before: unknown, after: unknown): Difference[] {
  const [was, is] = unwrapBoth(before, after).map(valuesIn) as [ReturnType<typeof valuesIn>, ReturnType<typeof valuesIn>];
  return [...new Set([...was.keys(), ...is.keys()])]
    .filter((at) => was.get(at)?.value !== is.get(at)?.value)
    .map((at) => ({ field: (was.get(at) ?? is.get(at))!.field, ...(was.has(at) ? { was: was.get(at)!.value } : {}), ...(is.has(at) ? { is: is.get(at)!.value } : {}) }));
}

/** The field of the record itself that a value is in: "items" for "items[].amount". */
export const topOf = (field: string): string => field.split(/[.[]/)[0]!;

/**
 * Compare a record read before and after a write. With an object body, only
 * the fields the body set are compared, so fields the app changes by itself
 * (timestamps) don't count. `moving` are fields known to change without any write.
 */
export function compareRecord(
  before: { status: number; json: unknown } | undefined,
  after: { status: number; json: unknown } | undefined,
  body: unknown,
  moving: ReadonlySet<string> = new Set(),
): ReadBack {
  if (!before || !after || before.status < 200 || before.status > 299) return "unknown";
  if (after.status === 404 || after.status === 410) return "gone";
  if (after.status < 200 || after.status > 299) return "unknown";
  const all = differences(before.json, after.json);
  const changed = all.filter((d) => !moving.has(d.field));
  const [was, is] = unwrapBoth(before.json, after.json);
  const sent = isObject(body) && isObject(was) && isObject(is) ? Object.keys(body).filter((k) => k in was || k in is) : [];
  if (!sent.length) return changed.length ? "changed" : "unchanged";
  if (changed.some((d) => sent.includes(topOf(d.field)))) return "changed";
  // What was sent went in fields that never hold still: then nobody can tell whether it was saved.
  const steady = [...valuesIn(was).values(), ...valuesIn(is).values()].some((v) => sent.includes(topOf(v.field)) && !moving.has(v.field));
  return steady ? "unchanged" : "unknown";
}

/** Is what was sent in the record now, and wasn't before? Then the write did that, whatever else changes by itself. */
export function tookIt(before: unknown, after: unknown, body: unknown): boolean {
  const [was, is] = unwrapBoth(before, after);
  return isObject(body) && isObject(was) && isObject(is) && Object.entries(body).some(([k, v]) => k in is && JSON.stringify(is[k]) === JSON.stringify(v) && JSON.stringify(was[k]) !== JSON.stringify(v));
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

export const AN_ID = /^_?(id|uuid|guid)$|_(id|uuid|guid)$|[a-z](Id|ID|Uuid|UUID)$/;

/** What the address of a request already says. Getting it back proves nothing: { id: req.params.id }. */
export const askedIn = (path: string): Set<string> => new Set(path.split(/[/?&=]/).filter(Boolean).flatMap((p) => [p, decoded(p)]));

/**
 * Whose things are in this answer? `marks` are strings only the caller's data has, and `said` is what else its
 * account was made with, by field. What the address already says proves nothing: { id: req.params.id }.
 */
export function holdsOf(answer: { text: string; json?: unknown }, path: string, marks: string[], said: Record<string, unknown> = {}): Holds | undefined {
  const asked = askedIn(path);
  const mine = (text: string) => marks.some((m) => m.length >= 6 && text.includes(m));
  if (answer.json === undefined) {
    const text = [...asked].filter((a) => a.length >= 6).reduce((all, a) => all.replaceAll(a, ""), answer.text);
    return mine(text) ? "own" : text.trim() ? "other" : "nothing";
  }
  // Alone: by itself in the answer. Around: what an empty list comes with too, like { status: "success", data: [], total: 0 }.
  const found = { own: false, alone: false, around: false, listed: false, emptyList: false };
  const walk = (v: unknown, key: string, inList: boolean): void => {
    if (Array.isArray(v)) {
      if (!v.length) found.emptyList = true;
      return v.forEach((x) => walk(x, key, true));
    }
    if (isObject(v)) return Object.entries(v).forEach(([k, x]) => walk(x, k, inList));
    if (v === null || v === "" || asked.has(String(v))) return;
    if (typeof v === "string" && (mine(v) || (v.length > 2 && said[key] === v))) found.own = true;
    else if (AN_ID.test(key)) return;
    else if (inList) found.listed = true;
    else if (typeof v !== "string" || /^(status|message|code|result)$/i.test(key)) found.around = true;
    else found.alone = true;
  };
  walk(answer.json, "", false);
  if (found.own) return "own";
  if (found.alone || (found.around && !found.emptyList && !found.listed)) return "other";
  return found.listed ? undefined : "nothing";
}
const decoded = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/** Labels of accounts (other than the ones excluded) whose marks appear in the text. */
export function findLeaks(text: string, accounts: Marked[], exclude: Set<string>): string[] {
  const found: string[] = [];
  for (const a of accounts) {
    if (exclude.has(a.label)) continue;
    if (a.marks.some((m) => m.length >= 6 && text.includes(m))) found.push(a.label);
  }
  return found.sort();
}
