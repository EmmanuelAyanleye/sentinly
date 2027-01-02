// Another value for what an edit sends. Sentinly fills an edit in the way it filled in the new record, so an app that
// takes it may have nothing to change, and then nobody can tell whether it did anything.
import { otherDays } from "./sample-date.js";
import type { Schema } from "./types.js";

/** An id may be somebody else's, and the rest says who somebody is or what they may do. */
const LEFT_ALONE = /(^|_|-)ids?$|Ids?$|role|admin|owner|user|account|org|team|tenant|permission|scope|e-?mail|password|token|secret|key/i;
/** At most this many bodies for one edit. */
const MOST = 14;

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function choicesOf(schema: Schema | undefined): unknown[] {
  return [...(schema?.enum ?? []), ...[...(schema?.anyOf ?? []), ...(schema?.oneOf ?? [])].flatMap((s) => s.enum ?? [])].filter((v) => v !== null);
}

/** One step up or down for a number, the other one of two, and so on. Most likely to be taken first. */
function othersFor(value: unknown, schema: Schema | undefined): unknown[] {
  const choices = choicesOf(schema);
  if (choices.length) return choices.filter((v) => !same(v, value)).slice(0, 3);
  if (typeof value === "boolean") return [!value];
  if (typeof value === "number") return [value + 1, value - 1].filter((n) => n >= 0 || value < 0);
  if (typeof value !== "string" || value.includes("{")) return [];
  const clock = /^(\d\d)(:\d\d.*)$/.exec(value);
  if (clock) return [`${String((Number(clock[1]) + 1) % 24).padStart(2, "0")}${clock[2]}`];
  if (/^\d+(\.\d+)?$/.test(value)) return [String(Number(value) + 1)];
  return /^[\w .,-]+$/.test(value) ? [`${value} 2`] : [];
}

/**
 * The same body with one of its values changed, each time another one. Days go together, so an end stays after its start.
 */
export function otherValues(body: unknown, schema?: Schema): unknown[] {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return [];
  const fields = Object.entries(body as Record<string, unknown>).filter(([name]) => !LEFT_ALONE.test(name));
  const one = (kind: (v: unknown) => boolean) =>
    fields.filter(([, v]) => kind(v)).flatMap(([name, v]) => othersFor(v, schema?.properties?.[name]).map((other) => ({ ...body, [name]: other })));
  const text = (v: unknown) => typeof v === "string";
  return [...one((v) => !text(v)), ...otherDays(body).map((o) => o.body), ...one(text)].slice(0, MOST);
}
