// Read actions from an OpenAPI description: a path on the running app, a local URL, or a file.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "yaml";
import type { LoadedConfig } from "../config/load.js";
import { assertLocalAddress } from "../config/safety.js";
import { HttpClient, joinUrl, sayDepth } from "../http.js";
import { makeAction, METHODS, type Action, type Method, type Schema } from "./types.js";

export class OpenApiError extends Error {}

interface Operation {
  parameters?: Array<{ name: string; in: string; required?: boolean } | { $ref: string }>;
  requestBody?: { content?: Record<string, { schema?: Schema }> } | { $ref: string };
}

interface OpenApiDoc {
  paths: Record<string, Record<string, Operation> & { parameters?: Operation["parameters"] }>;
  components?: Record<string, Record<string, unknown>>;
  /** Swagger 2.0 */
  definitions?: Record<string, unknown>;
}

/** Fetch or read the OpenAPI document named by actions.openapi. */
export async function loadOpenApi(loaded: LoadedConfig, http: HttpClient, source: string): Promise<OpenApiDoc> {
  let doc: unknown;
  if (source.startsWith("/") || /^https?:\/\//.test(source)) {
    const url = source.startsWith("/") ? joinUrl(loaded.config.app.url, source) : source;
    assertLocalAddress(url);
    const res = await http.request("GET", url);
    if (res.status < 200 || res.status > 299) throw new OpenApiError(`${url} answered ${res.status}`);
    if (res.tooDeep) throw new OpenApiError(`${url} is ${sayDepth(res.tooDeep)}`);
    doc = res.json ?? parse(res.text);
  } else {
    try {
      doc = parse(readFileSync(resolve(loaded.dir, source), "utf8"));
    } catch (err) {
      throw new OpenApiError(`${source}: ${(err as Error).message.split("\n")[0]}`);
    }
  }
  if (typeof doc !== "object" || doc === null || typeof (doc as OpenApiDoc).paths !== "object") {
    throw new OpenApiError(`${source} has no "paths"`);
  }
  return doc as OpenApiDoc;
}

/** Follow a local "#/a/b/c" reference. */
function follow(doc: OpenApiDoc, ref: string): unknown {
  if (!ref.startsWith("#/")) return undefined;
  let node: unknown = doc;
  for (const part of ref.slice(2).split("/")) {
    if (typeof node !== "object" || node === null) return undefined;
    node = (node as Record<string, unknown>)[part.replace(/~1/g, "/").replace(/~0/g, "~")];
  }
  return node;
}

/** Replace $refs inside a schema with what they point to. Stops at cycles. */
/** How deep a body schema is followed, and how many parts it may have in all. Beyond either, a part is left as {}. */
export const SCHEMA_LIMITS = { depth: 8, parts: 2000 };

/**
 * Resolve $refs in a body schema, cutting loops. A schema that refers to the
 * same part many times can grow without looping (each level pointing twice at
 * the next doubles it), so depth and total size are capped too.
 */
export function resolveSchema(doc: OpenApiDoc, schema: Schema | undefined): Schema | undefined {
  const budget = { parts: SCHEMA_LIMITS.parts };
  return resolveWithin(doc, schema, new Set<string>(), 0, budget);
}

function resolveWithin(
  doc: OpenApiDoc,
  schema: Schema | undefined,
  seen: Set<string>,
  depth: number,
  budget: { parts: number },
): Schema | undefined {
  if (!schema || typeof schema !== "object") return schema;
  if (depth > SCHEMA_LIMITS.depth || budget.parts <= 0) return {};
  budget.parts--;
  if (schema.$ref) {
    if (seen.has(schema.$ref)) return {};
    const target = follow(doc, schema.$ref) as Schema | undefined;
    return resolveWithin(doc, target, new Set([...seen, schema.$ref]), depth, budget);
  }
  const out: Schema = { ...schema };
  const inner = (s: Schema | undefined) => resolveWithin(doc, s, seen, depth + 1, budget);
  if (schema.properties) {
    out.properties = Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, inner(v) ?? {}]));
  }
  if (schema.items) out.items = inner(schema.items);
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    if (schema[key]) out[key] = schema[key]!.map((s) => inner(s) ?? {});
  }
  return out;
}

function jsonBodySchema(doc: OpenApiDoc, op: Operation): Schema | undefined {
  let body = op.requestBody;
  if (body && "$ref" in body) body = follow(doc, body.$ref) as Operation["requestBody"];
  if (!body || "$ref" in body || !body.content) return undefined;
  const entry = Object.entries(body.content).find(([type]) => type.includes("json")) ?? Object.entries(body.content)[0];
  return resolveSchema(doc, entry?.[1].schema);
}

/** Every operation in the document as an action. */
export function actionsFromOpenApi(doc: OpenApiDoc): Action[] {
  const actions: Action[] = [];
  for (const [path, item] of Object.entries(doc.paths)) {
    for (const [verb, op] of Object.entries(item)) {
      const method = verb.toUpperCase() as Method;
      if (!METHODS.includes(method) || typeof op !== "object" || Array.isArray(op)) continue;
      const action = makeAction(method, path, "openapi");
      const operation = op as Operation;
      const bodySchema = jsonBodySchema(doc, operation);
      if (bodySchema) action.bodySchema = bodySchema;
      const params = [...(item.parameters ?? []), ...(operation.parameters ?? [])].map((p) =>
        "$ref" in p ? (follow(doc, p.$ref) as { name: string; in: string; required?: boolean }) : p,
      );
      const requiredQuery = params.filter((p) => p?.in === "query" && p.required).map((p) => p.name);
      if (requiredQuery.length > 0) action.requiredQuery = requiredQuery;
      actions.push(action);
    }
  }
  return actions;
}
