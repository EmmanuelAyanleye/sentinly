// Gather every action from every source, drop the ones Sentinly must not try, and match each to a resource.
import { splitAction } from "../auth/template.js";
import type { LoadedConfig } from "../config/load.js";
import type { Config } from "../config/schema.js";
import type { HttpClient } from "../http.js";
import { sampleObject, type BodySource } from "./bodies.js";
import { actionsFromHar, readHar } from "./har.js";
import { actionsFromOpenApi, loadOpenApi } from "./openapi.js";
import { compareActions, makeAction, shapeOf, type Action, type Method, type SkippedAction } from "./types.js";

export type ActionKind =
  /** Makes a new record of a resource: each account runs it to get records of its own. */
  | "create"
  /** Works on one record of a resource, named by the last {placeholder}. */
  | "record"
  /** Has a {placeholder} but no resource matched it. */
  | "unmatched"
  /** No record involved. */
  | "plain";

export interface FoundAction extends Action {
  kind: ActionKind;
  resource?: string;
  /** True when the resource came from the path, not from the config's routes. */
  resourceGuessed?: boolean;
  /** The placeholder that holds the record id. */
  idParam?: string;
  body?: unknown;
  bodyFrom?: BodySource;
  /** A write with no body Sentinly can trust. It can't be tried until the config gives one. */
  needsBody?: boolean;
}

export interface ActionMap {
  actions: FoundAction[];
  skipped: SkippedAction[];
  counts: { openapi: number; har: number; extra: number };
}

const SIGN_OUT = /log-?out|sign-?out|sign_out|log_out/i;
const WRITES = new Set<Method>(["POST", "PUT", "PATCH"]);

function configActions(config: Config): Action[] {
  const listed = [
    ...config.actions.extra,
    ...Object.values(config.resources).flatMap((r) => [r.create, ...r.routes, ...r.destructive]),
  ];
  return listed.map((text) => {
    const { method, path } = splitAction(text);
    return makeAction(method as Method, path, "extra");
  });
}

/** Merge actions with the same shape. The first one keeps its path spelling. */
function merge(lists: Action[][]): Action[] {
  const byShape = new Map<string, Action>();
  for (const action of lists.flat()) {
    const shape = shapeOf(action.method, action.path);
    const existing = byShape.get(shape);
    if (!existing) {
      byShape.set(shape, { ...action, sources: [...action.sources] });
      continue;
    }
    for (const s of action.sources) if (!existing.sources.includes(s)) existing.sources.push(s);
    existing.bodySchema ??= action.bodySchema;
    existing.exampleBody ??= action.exampleBody;
    existing.requiredQuery ??= action.requiredQuery;
  }
  return [...byShape.values()];
}

function skipReason(action: Action, config: Config, ignored: Set<string>): string | undefined {
  const shape = shapeOf(action.method, action.path);
  if (ignored.has(shape)) return "listed in actions.ignore";
  if (config.auth.type !== "header" && shape === shapeOf(...parts(config.auth.login))) {
    return "Sentinly's own sign-in action";
  }
  if (config.accounts.method === "signup" && shape === shapeOf(...parts(config.accounts.signup))) {
    return "Sentinly's own sign-up action";
  }
  if (SIGN_OUT.test(action.path)) return "would sign the test account out";
  return undefined;
}

function parts(text: string): [string, string] {
  const { method, path } = splitAction(text);
  return [method, path];
}

function classify(action: Action, config: Config): Pick<FoundAction, "kind" | "resource" | "resourceGuessed" | "idParam"> {
  const shape = shapeOf(action.method, action.path);
  const entries = Object.entries(config.resources);

  for (const [name, r] of entries) {
    if (shape === shapeOf(...parts(r.create))) return { kind: "create", resource: name };
  }
  if (action.params.length === 0) return { kind: "plain" };

  const idParam = action.params.at(-1)!;
  for (const [name, r] of entries) {
    const listed = [...r.routes, ...r.destructive].map((t) => shapeOf(...parts(t)));
    if (listed.includes(shape)) return { kind: "record", resource: name, idParam };
  }
  // First guess: the action sits right under a resource's create path, like /api/bookings/{id}/cancel.
  for (const [name, r] of entries) {
    const base = splitAction(r.create).path.replace(/\/+$/, "");
    if (action.path.startsWith(`${base}/{`) && action.path.indexOf("{", base.length + 2) === -1) {
      return { kind: "record", resource: name, resourceGuessed: true, idParam };
    }
  }
  return { kind: "unmatched", idParam };
}

function bodyFor(action: FoundAction, config: Config): Pick<FoundAction, "body" | "bodyFrom" | "needsBody"> {
  if (!WRITES.has(action.method) || action.kind === "create") return {};
  const resource = action.resource ? config.resources[action.resource] : undefined;
  const createBody = (resource?.body ?? {}) as Record<string, unknown>;

  if (resource?.update_body && (action.method === "PATCH" || action.method === "PUT")) {
    return { body: resource.update_body, bodyFrom: "update_body" };
  }
  if (action.exampleBody !== undefined) return { body: action.exampleBody, bodyFrom: "recording" };
  if (action.bodySchema) return { body: sampleObject(action.bodySchema, createBody), bodyFrom: "openapi" };
  if (resource && Object.keys(createBody).length > 0 && (action.method === "PATCH" || action.method === "PUT")) {
    return { body: createBody, bodyFrom: "create_body" };
  }
  if (action.method === "PATCH" || action.method === "PUT") return { needsBody: true };
  return {};
}

/** Every action Sentinly knows about, in a stable order, plus the ones it won't try and why. */
export async function collectActions(loaded: LoadedConfig, http: HttpClient): Promise<ActionMap> {
  const { config } = loaded;
  const fromOpenApi = config.actions.openapi ? actionsFromOpenApi(await loadOpenApi(loaded, http, config.actions.openapi)) : [];
  const fromHar = config.actions.har ? actionsFromHar(readHar(config.actions.har, loaded.dir), config.app.url) : [];
  const fromConfig = configActions(config);

  const ignored = new Set(config.actions.ignore.map((t) => shapeOf(...parts(t))));
  const actions: FoundAction[] = [];
  const skipped: SkippedAction[] = [];

  for (const action of merge([fromOpenApi, fromHar, fromConfig])) {
    const reason = skipReason(action, config, ignored);
    if (reason) {
      skipped.push({ key: action.key, reason });
      continue;
    }
    const found: FoundAction = { ...action, ...classify(action, config) };
    Object.assign(found, bodyFor(found, config));
    actions.push(found);
  }

  actions.sort(compareActions);
  skipped.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return {
    actions,
    skipped,
    counts: { openapi: fromOpenApi.length, har: fromHar.length, extra: fromConfig.length },
  };
}
