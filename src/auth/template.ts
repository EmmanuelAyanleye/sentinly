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
  return fill(value, vars.unique === undefined ? { ...vars, unique: randomBytes(4).toString("hex") } : vars);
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
