// Fill {placeholders} like {email}, {password}, {role}, {user_id}, {marker}, {unique} and {in_25_days}.

import { randomBytes } from "node:crypto";
import { dayNamed } from "../actions/sample-date.js";

export type Vars = Record<string, string | number | undefined>;

const PLACEHOLDER = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * Fill placeholders in a JSON value. A string that is exactly one placeholder
 * takes the variable's own type, so `"{user_id}"` can become the number 42.
 */
export function fillValue(value: unknown, vars: Vars): unknown {
  // {unique}: different on every fill, for fields an app keeps unique, like a user's email.
  if (vars.unique !== undefined || !JSON.stringify(value ?? null).includes("{unique}")) return fill(value, vars);
  const unique = newUnique();
  issued.add(unique);
  return fill(value, { ...vars, unique });
}

/**
 * The exact {unique} values fills have put in, so a repeat can swap each for a new one.
 * Only fills whose template had {unique} add one.
 */
const issued = new Set<string>();

const newUnique = (): string => randomBytes(4).toString("hex");

/**
 * The same value with every {unique} it was filled with replaced by a new one (the same new
 * one everywhere within it). A repeat sends this, since an app refuses a unique field twice.
 */
export function withFreshUnique<T>(value: T): T {
  // Only the values issued before this call: a new one swapped in must never be swapped again.
  const before = [...issued];
  const fresh = new Map<string, string>();
  const swap = (text: string): string => {
    let out = text;
    for (const old of before) {
      if (!out.includes(old)) continue;
      if (!fresh.has(old)) fresh.set(old, newUnique());
      out = out.replaceAll(old, fresh.get(old)!);
    }
    return out;
  };
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return swap(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  const out = walk(value) as T;
  // So a later repeat can swap these in turn.
  for (const next of fresh.values()) issued.add(next);
  return out;
}

function fill(value: unknown, vars: Vars): unknown {
  if (typeof value === "string") {
    const of = (name: string) => vars[name] ?? dayNamed(name);
    const whole = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
    if (whole && of(whole[1]!) !== undefined) return of(whole[1]!);
    return value.replace(PLACEHOLDER, (match, name: string) => String(of(name) ?? match));
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, vars));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, vars)]));
  }
  return value;
}

/** Fill placeholders in a path, URL-encoding each value. */
export function fillPath(path: string, vars: Vars): string {
  return path.replace(PLACEHOLDER, (match, name: string) =>
    vars[name] === undefined ? match : encodeURIComponent(String(vars[name])),
  );
}

/** Split "METHOD /path" into its parts. */
export function splitAction(action: string): { method: string; path: string } {
  const space = action.indexOf(" ");
  return { method: action.slice(0, space), path: action.slice(space + 1) };
}

/** Read a field from a JSON answer. Dots go deeper: "data.user.id". */
export function readField(json: unknown, field: string): unknown {
  let current: unknown = json;
  for (const key of field.split(".")) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** Turn every value of a filled body into a string, for form posts. */
export function toForm(body: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries((body ?? {}) as Record<string, unknown>)) {
    out[k] = typeof v === "string" ? v : JSON.stringify(v);
  }
  return out;
}

const WRAPS = /^(data|result|item|record|payload|response|body|entity)$/i;
/** What goes beside it, and says how it went: nothing of the record's own. */
const BESIDE = /^(success|succeeded|ok|status|status_?(code|text)|code|message|msg|errors?|error_?(code|message)|timestamp|time|duration|path|version|api_?version|(request|trace|correlation)_?id)$/i;
/** The object in an answer like { success: true, code: 200, data: { id: 7 } }. Undefined when there's anything else beside it. */
export function enveloped(json: unknown): Record<string, unknown> | undefined {
  if (json === null || typeof json !== "object" || Array.isArray(json)) return undefined;
  const top = Object.entries(json as Record<string, unknown>);
  const inner = top.filter(([key]) => WRAPS.test(key));
  const v = inner[0]?.[1];
  if (inner.length !== 1 || top.length < 2 || v === null || typeof v !== "object" || Array.isArray(v)) return undefined;
  return top.every(([key]) => key === inner[0]![0] || BESIDE.test(key)) ? (v as Record<string, unknown>) : undefined;
}

/** A top-level key that looks like the record's own id under another name: jobId, job_id, _id, uuid. */
const OWN_ID_KEY = /^(_id|uuid|guid|[a-z][a-zA-Z0-9]*Id|[a-z][a-z0-9_]*_id|[a-z][a-zA-Z0-9]*Uuid|[a-z][a-z0-9_]*_uuid)$/;

/**
 * A new record's or account's id: the named field, else (for the default "id") an id one level
 * down, as apps often wrap what they made. Only where it can't be another object's id:
 * - under a key named for what was made: { job: { id } } for jobs;
 * - or an object that is the whole answer: { data: { id } } with nothing beside it, or only how it went.
 * Never when the answer has an id-like key of its own (jobId, _id, uuid): then the nested id
 * belongs to something else, like { jobId, employer: { id } }. Guessing wrong would aim later
 * tries, deletes included, at another record.
 */
export function readId(json: unknown, field: string, names: string[] = []): string | number | undefined {
  const scalar = (v: unknown) => (typeof v === "string" || typeof v === "number" ? v : undefined);
  const direct = scalar(readField(json, field));
  if (direct !== undefined || field !== "id" || json === null || typeof json !== "object" || Array.isArray(json)) return direct;
  const whole = enveloped(json);
  if (whole) return readId(whole, field, names);
  const top = Object.entries(json as Record<string, unknown>);
  if (top.some(([key, v]) => OWN_ID_KEY.test(key) && scalar(v) !== undefined)) return undefined;
  const idOf = (v: unknown) => (v !== null && typeof v === "object" && !Array.isArray(v) ? scalar((v as Record<string, unknown>).id) : undefined);
  const wanted = new Set(names.flatMap((n) => [n, n.replace(/s$/, ""), `${n}s`]).map((n) => n.toLowerCase()));
  const named = top.filter(([key, v]) => wanted.has(key.toLowerCase()) && idOf(v) !== undefined);
  if (named.length === 1) return idOf(named[0]![1]);
  return top.length === 1 ? idOf(top[0]![1]) : undefined;
}
