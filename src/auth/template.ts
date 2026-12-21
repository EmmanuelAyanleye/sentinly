// Fill {placeholders} like {email}, {password}, {role}, {user_id}, {marker} and {unique}.

import { randomBytes } from "node:crypto";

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
    const whole = /^\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
    if (whole && vars[whole[1]!] !== undefined) return vars[whole[1]!];
    return value.replace(PLACEHOLDER, (match, name: string) => (vars[name] === undefined ? match : String(vars[name])));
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

/**
 * A new record's or account's id: the named field, else (for the default "id") an id one level
 * down, as apps often wrap what they made: { job: { id } }. Only where it's sure to be the right
 * one: under a key named for what was made (job or jobs, for jobs), or the only object there with
 * an id. { employer: { id }, job: { id } } with no name to go by gives none: guessing the
 * employer's id as the job's would aim later tries, deletes included, at the wrong record.
 */
export function readId(json: unknown, field: string, names: string[] = []): string | number | undefined {
  const scalar = (v: unknown) => (typeof v === "string" || typeof v === "number" ? v : undefined);
  const direct = scalar(readField(json, field));
  if (direct !== undefined || field !== "id" || json === null || typeof json !== "object" || Array.isArray(json)) return direct;
  const withId = Object.entries(json as Record<string, unknown>)
    .map(([key, v]) => ({ key: key.toLowerCase(), id: v !== null && typeof v === "object" && !Array.isArray(v) ? scalar((v as Record<string, unknown>).id) : undefined }))
    .filter((x): x is { key: string; id: string | number } => x.id !== undefined);
  const wanted = new Set(names.flatMap((n) => [n, n.replace(/s$/, ""), `${n}s`]).map((n) => n.toLowerCase()));
  const named = withId.filter((x) => wanted.has(x.key));
  if (named.length === 1) return named[0]!.id;
  return withId.length === 1 ? withId[0]!.id : undefined;
}
