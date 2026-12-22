// Routes added to the code since sentinly.yml was written. The config lists the ones that were
// there the first time, so without this a new one would never be tried, nor mentioned.
import { join } from "node:path";
import { splitAction } from "../auth/template.js";
import { detect } from "../commands/init.js";
import type { LoadedConfig } from "../config/load.js";
import { fieldsFromHandler, handlersOf } from "../copy/bodies.js";
import { sourcesIn } from "../copy/project.js";
import { makeAction, shapeOf, type Action, type Method } from "./types.js";

/** Only for an app Sentinly starts itself: that's where it knows which code is running. */
export function actionsFromCode(loaded: LoadedConfig, listed: Action[]): Action[] {
  const { config, dir } = loaded;
  if (!config.start) return [];
  const api = join(dir, config.start.folder);
  const found = detect(api);
  const own = [
    ...(config.auth.type === "header" ? [] : [config.auth.login]),
    ...(config.auth.csrf ? [config.auth.csrf.from] : []),
    ...(config.accounts.method === "signup" ? [config.accounts.signup, ...(config.accounts.set_role ? [config.accounts.set_role] : [])] : []),
    ...(config.app.ready ? [`GET ${config.app.ready}`] : []),
    ...config.actions.ignore,
  ].map((t) => splitAction(t));
  const known = new Set([...listed, ...own].map((a) => shapeOf(a.method, a.path)));
  // The config may have the path under which every route is mounted written out.
  const isNew = (method: string, path: string) => ["", found.prefix ?? ""].every((p) => !known.has(shapeOf(method, p + path)));

  const sources = sourcesIn(api);
  const code = [...sources.values()].join("\n");
  const handlers = handlersOf(sources);
  const out: Action[] = [];
  for (const r of found.routes) {
    if (!isNew(r.method, r.path)) continue;
    const action = makeAction(r.method as Method, r.path, "code");
    const handler = handlers.get(`${r.method} ${r.path}`);
    const takesBody = r.method !== "GET" && r.method !== "DELETE" && (r.method !== "POST" || !handler || /\bbody\b/.test(handler) || fieldsFromHandler(handler, code).length > 0);
    if (takesBody) action.cantTry = "nothing says what to send with it. Give it a body under actions.bodies to have it tried, or list it under actions.ignore";
    out.push(action);
  }
  for (const text of found.dynamic ?? []) {
    const { method, path } = splitAction(text);
    if (isNew(method, path.replace(/\$\{[^}]*\}/g, "{x}").replace(/:([A-Za-z_]\w*)/g, "{$1}"))) {
      out.push({ ...makeAction(method as Method, path, "code"), cantTry: "its path is put together while the app runs. Add it under actions.extra with its real path to have it tried, or list that under actions.ignore" });
    }
  }
  return out;
}
