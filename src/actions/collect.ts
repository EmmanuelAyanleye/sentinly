// Gather every action from every source, drop the ones Sentinly must not try, and match each to a resource.
import { splitAction } from "../auth/template.js";
import type { LoadedConfig } from "../config/load.js";
import type { Config } from "../config/schema.js";
import type { HttpClient } from "../http.js";
import { sampleObject, type BodySource } from "./bodies.js";
import { actionsFromCode } from "./from-code.js";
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
  /** Placeholders that hold the ids of the record's parents, outermost first, like post_id for a comment. */
  parentParams?: string[];
  /** Listed under public: meant for anyone, so never flagged. */
  public?: boolean;
  /** Listed under only: the roles allowed to use it. */
  onlyRoles?: string[];
  body?: unknown;
  bodyFrom?: BodySource;
  /** A write with no body Sentinly can trust. It can't be tried until the config gives one. */
  needsBody?: boolean;
}

export interface ActionMap {
  actions: FoundAction[];
  skipped: SkippedAction[];
  counts: { openapi: number; har: number; extra: number };
  /** Routes in the code that the config doesn't have, tried or skipped like any other. */
  fresh: string[];
}

const SIGN_OUT = /log-?out|sign-?out|sign_out|log_out/i;
const WRITES = new Set<Method>(["POST", "PUT", "PATCH"]);

function configActions(config: Config): Action[] {
  const listed = [
    ...config.actions.extra,
    ...Object.values(config.resources).flatMap((r) => [r.create, ...r.routes, ...r.destructive]),
    ...config.public,
    ...Object.keys(config.only),
    ...Object.keys(config.actions.bodies),
    ...config.actions.unsure,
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
  if (action.cantTry && !SIGN_OUT.test(action.path)) return `new in your code since sentinly.yml was written, and ${action.cantTry}`;
  if (config.actions.unsure.some((t) => shapeOf(...parts(t)) === shape)) return "Sentinly couldn't work out what it expects. Give it a body under actions.bodies to have it tried";
  if (config.auth.type !== "header" && shape === shapeOf(...parts(config.auth.login))) {
    return "Sentinly's own sign-in action";
  }
  // When only an admin may make accounts, who else can is worth knowing.
  if (config.accounts.method === "signup" && !config.accounts.first_admin && shape === shapeOf(...parts(config.accounts.signup))) {
    return "Sentinly's own sign-up action";
  }
  if ("link" in config.auth && config.auth.link && shape === shapeOf(...parts(config.auth.link.send))) return "Sentinly's own way to ask for a sign-in link";
  if (config.auth.csrf?.from && shape === shapeOf(...parts(config.auth.csrf.from))) return "Sentinly's own CSRF token action";
  if (SIGN_OUT.test(action.path)) return "would sign the test account out";
  return undefined;
}

function parts(text: string): [string, string] {
  const { method, path } = splitAction(text);
  return [method, path];
}

type Classified = Pick<FoundAction, "kind" | "resource" | "resourceGuessed" | "idParam" | "parentParams">;

/** The path with every placeholder written as {}, so different spellings compare equal. */
function pathShape(path: string): string {
  return path.replace(/\{[^}]*\}/g, "{}").replace(/\/+$/, "");
}

function classify(action: Action, config: Config): Classified {
  const shape = shapeOf(action.method, action.path);
  const entries = Object.entries(config.resources);

  for (const [name, r] of entries) {
    if (shape === shapeOf(...parts(r.create))) {
      // A child's create path carries its parents' ids, like /api/posts/{post_id}/comments.
      return action.params.length > 0
        ? { kind: "create", resource: name, parentParams: action.params }
        : { kind: "create", resource: name };
    }
  }
  if (action.params.length === 0) return { kind: "plain" };

  const idParam = action.params.at(-1)!;
  const record = (resource: string, guessed: boolean): Classified => ({
    kind: "record",
    resource,
    idParam,
    ...(guessed ? { resourceGuessed: true } : {}),
    ...(action.params.length > 1 ? { parentParams: action.params.slice(0, -1) } : {}),
  });

  for (const [name, r] of entries) {
    const listed = [...r.routes, ...r.destructive].map((t) => shapeOf(...parts(t)));
    if (listed.includes(shape)) return record(name, false);
  }
  // First guess: the action sits right under a resource's create path, like
  // /api/bookings/{id}/cancel or /api/posts/{post_id}/comments/{id}. The
  // longest create path wins, so a comment route isn't taken for a post's.
  const actionShape = pathShape(action.path);
  let best: { name: string; length: number } | undefined;
  for (const [name, r] of entries) {
    const base = pathShape(splitAction(r.create).path);
    if (!actionShape.startsWith(`${base}/{}`)) continue;
    if (actionShape.indexOf("{}", base.length + 3) !== -1) continue;
    if (!best || base.length > best.length) best = { name, length: base.length };
  }
  if (best) return record(best.name, true);
  return { kind: "unmatched", idParam };
}

/** Tag actions listed under public and only. */
function settingsFor(action: Action, config: Config): Pick<FoundAction, "public" | "onlyRoles"> {
  const shape = shapeOf(action.method, action.path);
  const out: Pick<FoundAction, "public" | "onlyRoles"> = {};
  if (config.public.some((t) => shapeOf(...parts(t)) === shape)) out.public = true;
  for (const [text, roles] of Object.entries(config.only)) {
    if (shapeOf(...parts(text)) === shape) out.onlyRoles = roles;
  }
  return out;
}

function bodyFor(action: FoundAction, config: Config): Pick<FoundAction, "body" | "bodyFrom" | "needsBody"> {
  if (!WRITES.has(action.method) || action.kind === "create") return {};
  const own = Object.entries(config.actions.bodies).find(([text]) => shapeOf(...parts(text)) === shapeOf(action.method, action.path));
  if (own) return { body: own[1], bodyFrom: "config" };
  const resource = action.resource ? config.resources[action.resource] : undefined;
  const createBody = (resource?.body ?? {}) as Record<string, unknown>;

  if (resource?.update_body && action.method === "PATCH") {
    return { body: resource.update_body, bodyFrom: "update_body" };
  }
  // PUT replaces the whole record, so it needs every field: the create body with update_body on top.
  if (resource?.update_body && action.method === "PUT") {
    return { body: { ...createBody, ...resource.update_body }, bodyFrom: "update_body" };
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
  const fromHar = config.actions.har ? actionsFromHar(readHar(config.actions.har, loaded.dir), config.app.url, loaded.urlInFile) : [];
  const fromConfig = configActions(config);

  const ignored = new Set(config.actions.ignore.map((t) => shapeOf(...parts(t))));
  const actions: FoundAction[] = [];
  const skipped: SkippedAction[] = [];

  const listed = merge([fromOpenApi, fromHar, fromConfig]);
  const fromCode = actionsFromCode(loaded, listed);
  skipped.push(...fromCode.notTried);
  for (const action of merge([listed, fromCode.actions])) {
    let reason = skipReason(action, config, ignored);
    if (!reason && action.sources.includes("code") && classify(action, config).kind === "unmatched") {
      reason = "new in your code since sentinly.yml was written, and Sentinly doesn't know how to make a record for it. Add it under resources to have it tried, or list it under actions.ignore";
    }
    if (reason) {
      skipped.push({ key: action.key, reason });
      continue;
    }
    const found: FoundAction = { ...action, ...classify(action, config), ...settingsFor(action, config) };
    Object.assign(found, bodyFor(found, config));
    actions.push(found);
  }

  actions.sort(compareActions);
  skipped.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  loaded.reads = actions.filter((a) => a.method === "GET" && a.kind === "plain" && !a.requiredQuery?.length).map((a) => a.path);
  return {
    actions,
    skipped,
    counts: { openapi: fromOpenApi.length, har: fromHar.length, extra: fromConfig.length },
    fresh: [...fromCode.actions.map((a) => a.key), ...fromCode.fresh].filter((k) => !SIGN_OUT.test(k)),
  };
}
