// Routes added to the code since sentinly.yml was written. The config lists the ones that were
// there the first time, so without this a new one would never be tried, nor mentioned.
import { join } from "node:path";
import { splitAction } from "../auth/template.js";
import { detect, sourcesIn, type Route } from "../commands/init.js";
import type { LoadedConfig } from "../config/load.js";
import { fieldsFromHandler, handlersOf } from "../copy/bodies.js";
import { makeAction, shapeOf, type Action, type Method, type SkippedAction } from "./types.js";

export interface CodeActions {
  /** Routes the config doesn't have. */
  actions: Action[];
  /** Routes that can't be tried whatever the config says, with why. */
  notTried: SkippedAction[];
  /** Which of those are new since the config was written. */
  fresh: string[];
}

/** Only for an app Sentinly starts itself: that's where it knows which code is running. */
export function actionsFromCode(loaded: LoadedConfig, listed: Action[]): CodeActions {
  const { config, dir } = loaded;
  if (!config.start) return { actions: [], notTried: [], fresh: [] };
  const api = join(dir, config.start.folder);
  const sources = sourcesIn(api);
  const found = detect(api, sources);
  const own = [
    ...(config.auth.type === "header" ? [] : [config.auth.login]),
    ...(config.auth.csrf ? [config.auth.csrf.from] : []),
    ...(config.accounts.method === "signup" ? [config.accounts.signup, ...(config.accounts.set_role ? [config.accounts.set_role] : [])] : []),
    ...(config.app.ready ? [`GET ${config.app.ready}`] : []),
    ...config.actions.ignore,
  ].map((t) => splitAction(t));
  const known = new Set([...listed, ...own].map((a) => shapeOf(a.method, a.path)));
  const ignored = new Set(config.actions.ignore.map((t) => splitAction(t)).map((a) => shapeOf(a.method, a.path)));
  // What's on the app's address in the config isn't in its actions.
  const base = new URL(config.app.url).pathname.replace(/\/+$/, "");
  /** A full path as the config would have it. Undefined for one that isn't under the config's address. */
  const under = (path: string) => (!base ? path : path === base ? "/" : path.startsWith(`${base}/`) ? path.slice(base.length) : undefined);
  const claimed = new Set<string>();
  if (found.fullPaths) {
    for (const r of found.routes) {
      const at = under(r.path);
      if (at !== undefined) claimed.add(shapeOf(r.method, at));
    }
  }
  /** Listed the way its router has it, by a config from before Sentinly read where routers are mounted. */
  const listedAsWritten = (method: string, written: string) => known.has(shapeOf(method, written)) && !claimed.has(shapeOf(method, written));
  // The config may have the path under which every route is mounted written out.
  const isNew = (method: string, path: string, written?: string) => {
    if (!found.fullPaths) return ["", found.prefix ?? ""].every((p) => !known.has(shapeOf(method, p + path)));
    const at = under(path);
    return !(at === undefined ? ignored.has(shapeOf(method, path)) : known.has(shapeOf(method, at))) && !(written !== undefined && listedAsWritten(method, written));
  };
  const outside = (r: Route) => found.fullPaths && under(r.path) === undefined;

  const code = [...sources.values()].join("\n");
  const handlers = handlersOf(sources);
  const out: Action[] = [];
  const notTried: SkippedAction[] = [];
  const fresh: string[] = [];
  for (const r of found.routes) {
    if (!isNew(r.method, r.path, r.written)) continue;
    if (outside(r)) {
      const key = `${r.method} ${r.path}`;
      notTried.push({ key, reason: `new in your code since sentinly.yml was written, and it isn't under ${base}, which app.url ends with. Take ${base} off app.url and put it in front of the actions to have it tried, or list it under actions.ignore` });
      fresh.push(key);
      continue;
    }
    const action = makeAction(r.method as Method, found.fullPaths ? under(r.path)! : r.path, "code");
    const handler = handlers.get(`${r.method} ${r.path}`);
    const takesBody = r.method !== "GET" && r.method !== "DELETE" && (r.method !== "POST" || !handler || /\bbody\b/.test(handler) || fieldsFromHandler(handler, code).length > 0);
    if (takesBody) action.cantTry = "nothing says what to send with it. Give it a body under actions.bodies to have it tried, or list it under actions.ignore";
    out.push(action);
  }
  for (const text of found.dynamic ?? []) {
    const { method, path: full } = splitAction(text);
    const path = found.fullPaths ? under(full) ?? full : full;
    if (isNew(method, full.replace(/\$\{[^}]*\}/g, "{x}").replace(/:([A-Za-z_]\w*)/g, "{$1}"))) {
      out.push({ ...makeAction(method as Method, path, "code"), cantTry: "its path is put together while the app runs. Add it under actions.extra with its real path to have it tried, or list that under actions.ignore" });
    }
  }
  // Said every time, as nothing else would: these are in the code, and nobody tried them.
  for (const h of found.hidden ?? []) {
    if (listedAsWritten(h.method, h.written)) continue;
    // Added by hand with its real path: the config has one that ends the same way, and no other route's.
    const end = shapeOf(h.method, h.rest).slice(h.method.length + 1);
    if (/\/[\w.-]/.test(end) && [...known].some((k) => k.startsWith(`${h.method} `) && k.endsWith(end) && !claimed.has(k))) continue;
    const how = "Add it under actions.extra with its real path to have it tried";
    if (h.why === "beside") {
      notTried.push({ key: h.action, reason: `it's on the app itself (${h.where}), and all the others are under ${base || "a path"}, which app.url ends with` });
      continue;
    }
    notTried.push({ key: h.action, reason: h.why === "unread" ? `its router is mounted in ${h.where}, at a path Sentinly can't read. ${how}, or write that path out in the code` : `Sentinly couldn't find where your app mounts its router (${h.where}). ${how}` });
  }
  return { actions: out, notTried, fresh };
}
