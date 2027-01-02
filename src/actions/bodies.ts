// Build a request body that is valid for the record's owner, so a refusal means "not allowed", not "bad data".
import { SAMPLE_DAY, SAMPLE_TIME } from "./sample-date.js";
import { TEST_EMAIL_DOMAIN } from "../auth/test-email.js";
import type { Schema } from "./types.js";

export type BodySource = "config" | "update_body" | "recording" | "openapi" | "create_body";

/** Pick the usable branch of anyOf/oneOf (not null), and fold allOf together. */
function simplify(schema: Schema | undefined): Schema {
  if (!schema) return {};
  const choices = schema.anyOf ?? schema.oneOf;
  if (choices) {
    const pick = choices.find((s) => s.type !== "null") ?? choices[0] ?? {};
    return simplify({ ...schema, anyOf: undefined, oneOf: undefined, ...pick });
  }
  if (schema.allOf) {
    const merged: Schema = { ...schema, allOf: undefined, properties: { ...schema.properties }, required: [...(schema.required ?? [])] };
    for (const part of schema.allOf.map(simplify)) {
      Object.assign(merged.properties!, part.properties);
      merged.required!.push(...(part.required ?? []));
      merged.type ??= part.type;
    }
    return merged;
  }
  return schema;
}

function typeOf(schema: Schema): string | undefined {
  if (Array.isArray(schema.type)) return schema.type.find((t) => t !== "null");
  if (schema.type) return schema.type;
  if (schema.properties) return "object";
  return undefined;
}

/** A field that holds an email address, whatever its schema says. */
const EMAIL_NAME = /^(e-?mail|.*_email|email_.*)$/i;

function sampleString(schema: Schema, name = ""): string {
  // An address the app will take, different on every send ({unique}), since apps keep emails unique.
  if (schema.format === "email" || EMAIL_NAME.test(name)) return `sentinly-{unique}@${TEST_EMAIL_DOMAIN}`;
  switch (schema.format) {
    case "date":
      return SAMPLE_DAY;
    case "date-time":
      return SAMPLE_TIME;
    case "time":
      return "10:00:00";
    case "uuid":
      return "00000000-0000-4000-8000-000000000000";
    case "uri":
    case "url":
      return "http://localhost/";
  }
  let text = "sentinly";
  while (schema.minLength !== undefined && text.length < schema.minLength) text += "x";
  if (schema.maxLength !== undefined) text = text.slice(0, schema.maxLength);
  return text;
}

function sampleNumber(schema: Schema, integer: boolean): number {
  let n = typeof schema.minimum === "number" ? schema.minimum : 1;
  if (typeof schema.exclusiveMinimum === "number") n = Math.max(n, schema.exclusiveMinimum + 1);
  if (typeof schema.maximum === "number" && n > schema.maximum) n = schema.maximum;
  return integer ? Math.ceil(n) : n;
}

/** A plausible value for a schema, preferring the values the schema itself suggests. */
export function sampleValue(raw: Schema | undefined, name = ""): unknown {
  const schema = simplify(raw);
  if (schema.const !== undefined) return schema.const;
  if (schema.example !== undefined) return schema.example;
  if (schema.examples?.length) return schema.examples[0];
  if (schema.default !== undefined && schema.default !== null) return schema.default;
  if (schema.enum?.length) return schema.enum.find((v) => v !== null) ?? schema.enum[0];
  switch (typeOf(schema)) {
    case "string":
      return sampleString(schema, name);
    case "integer":
      return sampleNumber(schema, true);
    case "number":
      return sampleNumber(schema, false);
    case "boolean":
      return true;
    case "array":
      return [];
    case "object":
      return sampleObject(schema, {});
    default:
      return "sentinly";
  }
}

/**
 * An object for this schema: every required field, every field the owner's
 * create body also has (using the owner's values), and at least one field
 * so an edit actually changes something.
 */
export function sampleObject(raw: Schema, seed: Record<string, unknown>): Record<string, unknown> {
  const schema = simplify(raw);
  const props = schema.properties ?? {};
  const names = new Set<string>(schema.required ?? []);
  for (const key of Object.keys(seed)) if (key in props) names.add(key);
  if (names.size === 0) {
    const first = Object.keys(props)[0];
    if (first) names.add(first);
  }
  const out: Record<string, unknown> = {};
  for (const name of [...names].sort()) {
    out[name] = name in seed ? seed[name] : sampleValue(props[name], name);
  }
  return out;
}
