// A value the app is likely to accept for each field, and what to try next when it isn't.
import { atTen, fillDays, SAMPLE_DAY, SAMPLE_DAYS } from "../actions/sample-date.js";
import type { Schema } from "../actions/types.js";
import { TEST_EMAIL_DOMAIN } from "../auth/test-email.js";

type Described = Schema & { pattern?: string };

/** The part of a schema a real value fits: not null, first choice. */
export function plain(schema: Schema | undefined): Described {
  if (!schema) return {};
  const choices = schema.anyOf ?? schema.oneOf;
  if (choices) return plain(choices.find((c) => c.type !== "null") ?? choices[0]);
  return schema;
}

export const canBeNull = (schema: Schema | undefined): boolean =>
  Boolean(schema && (schema.nullable || (Array.isArray(schema.type) && schema.type.includes("null")) || (schema.anyOf ?? schema.oneOf)?.some((c) => c.type === "null")));

/** One most rules for a new one take. */
export const STRONG = "Sentinly-{unique}-1a";

const typeOf = (s: Described): string | undefined => (Array.isArray(s.type) ? s.type.find((t) => t !== "null") : s.type) ?? (s.properties ? "object" : undefined);

const NUMBER_NAME = /(^|_)(seats?|count|quantity|qty|amount|price|total|age|rating|score|stars|size|number|num|year|hours?|minutes?|days?|limit|stock|capacity|duration|weight|height|width|points|cents)$/i;
const words = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/** Values to try for a text field, best guess first. */
function textsFor(name: string, s: Described): string[] {
  const n = words(name);
  const unique = `sentinly-{unique}@${TEST_EMAIL_DOMAIN}`;
  const first: string[] = [];
  if (s.format === "email" || /(^|_)e_?mail$/.test(n)) first.push(unique);
  if (s.format === "date-time" || /_at$/.test(n)) first.push(...SAMPLE_DAYS.map(atTen));
  if (s.format === "date" || /date|(^|_)day$|dob|birthday/.test(n)) first.push(...SAMPLE_DAYS.flatMap((d) => [d, atTen(d)]));
  if (s.format === "uri" || s.format === "url" || /url|link|website|href/.test(n)) first.push("https://example.com/sentinly");
  if (s.format === "uuid") first.push("00000000-0000-4000-8000-000000000000");
  if (/phone|mobile|(^|_)tel$/.test(n)) first.push("+14155550123");
  if (/telegram|twitter|instagram|handle|username/.test(n)) first.push("sentinly_{unique}", "@sentinly_test");
  if (/slug|code$/.test(n)) first.push("sentinly-{unique}");
  if (/time$/.test(n)) first.push("10:00");
  if (/currency/.test(n)) first.push("USD");
  if (/country/.test(n)) first.push("US");
  if (/colou?r/.test(n)) first.push("#336699");
  if (/pass/.test(n)) first.push(STRONG);
  if (NUMBER_NAME.test(n)) first.push("1");
  const rest = ["sentinly", "Sentinly test", "1", "10", unique, "https://example.com/sentinly", SAMPLE_DAY, "+14155550123", "A few words Sentinly wrote to test this field, long enough for a minimum length."];
  const fits = (v: string) => {
    const shown = fillDays(v).replaceAll("{unique}", "a1b2c3d4");
    if (s.maxLength !== undefined && shown.length > s.maxLength) return false;
    if (s.minLength !== undefined && shown.length < s.minLength) return false;
    try {
      return s.pattern === undefined || new RegExp(s.pattern, "u").test(shown);
    } catch {
      return true;
    }
  };
  const all = [...new Set([...first, ...rest])];
  const good = all.filter(fits);
  if (good.length) return good;
  const min = s.minLength ?? 0;
  return min > 0 ? ["sentinly".padEnd(min, "x"), ...all] : all;
}

/** Values to try for one field, best guess first. */
export function valuesFor(name: string, raw: Schema | undefined, guessed: boolean): unknown[] {
  const s = plain(raw);
  if (s.const !== undefined) return [s.const];
  if (s.example !== undefined) return [s.example];
  if (s.enum?.length) return s.enum.filter((v) => v !== null);
  if (guessed) {
    // Only the name is known. A number for a count, true for a flag, text otherwise.
    const n = words(name);
    const texts = textsFor(name, s);
    // The type its code checks for, when it does.
    if (typeOf(s) === "number" || typeOf(s) === "integer") return [1, 2, 10, 100];
    if (typeOf(s) === "boolean") return [true, false];
    if (typeOf(s) === "array") return [[], ["sentinly"], [1]];
    if (NUMBER_NAME.test(n)) return [1, "1", 10, ...texts];
    if (/^(is|has|can|allow|enable)_|(^|_)(enabled|active|published|done|completed|visible|private|public)$/.test(n)) return [true, false, "true", ...texts];
    if (/_id$/.test(n)) return [1, "1", ...texts];
    if (/(tags|items|ids|list)$/.test(n)) return [[], ["sentinly"], ...texts];
    return [...texts, 1, true, [], {}];
  }
  switch (typeOf(s)) {
    case "string":
      return textsFor(name, s);
    case "integer":
    case "number": {
      const low = typeof s.minimum === "number" ? s.minimum : typeof s.exclusiveMinimum === "number" ? s.exclusiveMinimum + 1 : 1;
      const high = typeof s.maximum === "number" ? s.maximum : Math.max(low, 1000);
      return [...new Set([Math.max(low, Math.min(2, high)), low, high, 10, 100])].filter((n) => n >= low && n <= high);
    }
    case "boolean":
      return [true, false];
    case "array":
      return s.items ? [[valuesFor(name.replace(/s$/, ""), s.items, false)[0]], []] : [[]];
    case "object":
      return [Object.fromEntries(Object.entries(s.properties ?? {}).filter(([k]) => !s.required || s.required.includes(k)).map(([k, v]) => [k, valuesFor(k, v, false)[0]]))];
    default:
      return textsFor(name, s);
  }
}

const MARKER_NAMES = ["note", "notes", "title", "text", "description", "content", "body", "comment", "message", "name", "subject", "caption", "label", "summary", "bio"];

/** The text field that carries an account's marker: free text with room for it. */
export function markerField(schema: Schema, guessed: boolean): string | undefined {
  const free = Object.entries(schema.properties ?? {})
    .filter(([name, raw]) => {
      const s = plain(raw);
      return (typeOf(s) === "string" || (guessed && typeOf(s) === undefined)) && !s.enum && s.const === undefined && !s.format && !s.pattern && (s.maxLength ?? 1000) >= 40 && !/pass|secret|token|hash|e-?mail|phone|url|link|date|_id$|Id$/i.test(name) && !NUMBER_NAME.test(words(name));
    })
    .map(([name]) => name);
  return MARKER_NAMES.map((m) => free.find((f) => f.toLowerCase() === m)).find(Boolean) ?? free[0];
}

export interface Tried {
  body: Record<string, unknown>;
  status: number;
  text: string;
  json: unknown;
  tooDeep?: number;
}

const leftOut = Symbol("left out");
const ABOUT_DAYS = /\b(days?|dates?|weeks?|months?|weekends?|past|future|ahead|advance|notice|earlier|later|too (soon|far|late|early))\b/;

/**
 * Find a body the app accepts: send the best guess, then change the field the refusal names
 * (or each in turn), up to `most` requests. Returns the last answer either way.
 */
export async function workOut(
  schema: Schema,
  fixed: Record<string, unknown>,
  guessed: boolean,
  send: (body: Record<string, unknown>) => Promise<Omit<Tried, "body">>,
  most = 30,
): Promise<Tried & { ok: boolean }> {
  const names = Object.keys(schema.properties ?? {});
  const required = new Set(schema.required ?? []);
  const options = new Map<string, unknown[]>();
  for (const name of names) {
    if (name in fixed) continue;
    const raw = schema.properties![name];
    const list = valuesFor(name, raw, guessed);
    // Leaving it out, or sending null, is a choice too when the schema (or a guess) allows it.
    options.set(name, [...list, ...(canBeNull(raw) ? [null] : []), ...(!required.has(name) || guessed ? [leftOut] : [])]);
  }
  const at = new Map([...options.keys()].map((n) => [n, 0]));
  const build = () => {
    const body: Record<string, unknown> = {};
    for (const n of names) {
      const v = n in fixed ? fixed[n] : options.get(n)![at.get(n)!];
      if (v !== leftOut) body[n] = v;
    }
    for (const [k, v] of Object.entries(fixed)) if (!(k in body)) body[k] = v;
    return body;
  };
  let last: Tried = { body: build(), status: 0, text: "", json: undefined };
  const seen = new Set<string>();
  const queue: Array<Map<string, number>> = [new Map(at)];
  let sent = 0;
  while (queue.length && sent < most) {
    const choice = queue.shift()!;
    for (const [n, i] of choice) at.set(n, i);
    const body = build();
    const key = JSON.stringify(body);
    if (seen.has(key)) continue;
    seen.add(key);
    const answer = await send(body);
    sent++;
    last = { body, ...answer };
    if (answer.status >= 200 && answer.status <= 299) return { ...last, ok: true };
    // Not about the body: signed out, not allowed, not found, or too many.
    if (![400, 409, 415, 422, 500].includes(answer.status)) return { ...last, ok: false };
    const said = answer.text.toLowerCase();
    const named = [...options.keys()].filter((n) => said.includes(`"${n.toLowerCase()}"`) || new RegExp(`\\b${words(n).replace(/_/g, "[ _-]?")}\\b`).test(said));
    // "Bookings open 14 days ahead" names no field, and is about the one with a day in it.
    const blamed = named.length || !ABOUT_DAYS.test(said) ? named : [...options.keys()].filter((n) => /\{in_\d+_days\}/.test(JSON.stringify(body[n] ?? null)));
    const next: Array<Map<string, number>> = [];
    for (const n of blamed.length ? blamed : options.keys()) {
      const i = choice.get(n)!;
      // Without it first: an extra field the app doesn't want is the commonest refusal.
      const without = options.get(n)!.findIndex((v) => v === null || v === leftOut);
      if (without > i) next.push(new Map(choice).set(n, without));
      if (i + 1 < options.get(n)!.length) next.push(new Map(choice).set(n, i + 1));
    }
    // What a refusal names is tried before anything still waiting.
    if (blamed.length) queue.unshift(...next);
    else queue.push(...next);
  }
  return { ...last, ok: false };
}
