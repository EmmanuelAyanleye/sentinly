export const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type Method = (typeof METHODS)[number];

/** "code": read from the source at this run, and not in the config yet. */
export type ActionSource = "openapi" | "har" | "extra" | "code";

/** A JSON schema, loosely typed: only the parts Sentinly reads. */
export interface Schema {
  type?: string | string[];
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  enum?: unknown[];
  const?: unknown;
  example?: unknown;
  examples?: unknown[];
  default?: unknown;
  format?: string;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number | boolean;
  minLength?: number;
  maxLength?: number;
  anyOf?: Schema[];
  oneOf?: Schema[];
  allOf?: Schema[];
  nullable?: boolean;
  $ref?: string;
}

export interface Action {
  method: Method;
  /** Path with {placeholders}, as the source wrote it, e.g. /api/bookings/{booking_id}. */
  path: string;
  /** "PATCH /api/bookings/{booking_id}" */
  key: string;
  /** Path placeholders in order. */
  params: string[];
  /** Where it was found. The first source wins its path spelling. */
  sources: ActionSource[];
  /** JSON body schema from OpenAPI, with $refs resolved. */
  bodySchema?: Schema;
  /** A body seen in a browser recording. */
  exampleBody?: unknown;
  /** Query parameters the API description marks as required. */
  requiredQuery?: string[];
  /** A new route Sentinly knows too little about to try, and why. */
  cantTry?: string;
}

export interface SkippedAction {
  key: string;
  reason: string;
}

/** "/api/bookings/{booking_id}" and "/api/bookings/{id}" compare equal. */
export function shapeOf(method: string, path: string): string {
  return `${method} ${path.replace(/\{[^}]*\}/g, "{}").replace(/\/+$/, "") || "/"}`;
}

export function paramsOf(path: string): string[] {
  return [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
}

export function makeAction(method: Method, path: string, source: ActionSource): Action {
  return { method, path, key: `${method} ${path}`, params: paramsOf(path), sources: [source] };
}

const METHOD_ORDER: Record<string, number> = { GET: 0, POST: 1, PUT: 2, PATCH: 3, DELETE: 4 };

/** Stable order: by path, then method. Keeps every later output deterministic. */
export function compareActions(a: { method: string; path: string }, b: { method: string; path: string }): number {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  return (METHOD_ORDER[a.method] ?? 9) - (METHOD_ORDER[b.method] ?? 9);
}

/** Whether a route wasn't tried as nobody can tell where it is. */
export const isUnplaced = (reason: string): boolean => /at a path Sentinly can't read|^Sentinly couldn't find where your app mounts/.test(reason);
