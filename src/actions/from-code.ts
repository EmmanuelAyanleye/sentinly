// Routes added to the code since sentinly.yml was written. The config lists the ones that were
// there the first time, so without this a new one would never be tried, nor mentioned.
import { join } from "node:path";
import { splitAction } from "../auth/template.js";
import { detect, sourcesIn, type Route } from "../commands/init.js";
import type { LoadedConfig } from "../config/load.js";
import { fieldsFromHandler, handlersOf } from "../copy/bodies.js";
import type { HiddenRoute } from "../copy/routes.js";
import { makeAction, paramsOf, shapeOf, type Action, type Method, type SkippedAction } from "./types.js";

export interface CodeActions {
  /** Routes the config doesn't have. */
  actions: Action[];
  /** Routes that can't be tried whatever the config says, with why. */
  notTried: SkippedAction[];
  /** Which of those are new since the config was written. */
  fresh: string[];
}

/** The paths without the parts that can't be read: /orders/{id}, for ${BASE}/orders/{id}. */
const readable = (path: string) => path.slice(path.lastIndexOf("${") === -1 ? 0 : path.indexOf("}", path.lastIndexOf("${")) + 1);
/** Not a real path, so it can't be left in by mistake and look right. */
const REAL = "/your/real/path";

/**
 * What to write in sentinly.yml to have routes tried whose path can't be read. One with an id needs a
 * record to try it on, so it goes under resources: under actions.extra it would only find nothing there.
 */
export function howToAdd(route: { method: string; path: string }, together: Array<{ method: string; path: string }>, file?: string): string {
  const ids = (r: { path: string }) => paramsOf(readable(r.path)).length;
  // What makes the record goes with what's done to it.
  if (!ids(route) && !(route.method === "POST" && together.some(ids))) return "Add it under actions.extra with its real path to have it tried";
  const words = (p: string) => p.split("/").filter((s) => s && !s.includes("{"));
  const base = readable(together.find((r) => paramsOf(readable(r.path)).length === 1)?.path ?? route.path).split("/{")[0]!;
  const named = file?.replace(/\.\w+$/, "").replace(/(^|\/)(?:index|routes?|router)$/, "").split("/").at(-1)?.replace(/[^A-Za-z0-9]+(?:routes?|router|controller)$/i, "").replace(/[^\w-]/g, "");
  const thing = words(base).at(-1)?.replace(/[^\w-]/g, "") || named || "records";
  const real = `${REAL}${base.replace(/\/+$/, "") || `/${thing}`}`;
  const routes = [...new Set(together.filter((r) => paramsOf(readable(r.path)).length === 1).map((r) => `${r.method} ${real}${readable(r.path).slice(base.length)}`))];
  return `Add it under resources with its real path, with what makes a record of it and what that takes, to have it tried. Like this: resources: { ${thing}: { create: "POST ${real}", body: { title: "{marker}" }, routes: [${(routes.length ? routes : [`GET ${real}/{id}`]).map((r) => `"${r}"`).join(", ")}] } }`;
}

const literal = (path: string) => path.split("/").filter((s) => s && !s.includes("{"));
/** The words of a name, one form for one and many: orderItems and order-items are both order, item. */
const wordsOf = (text: string) => text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map((w) => w.replace(/ies$/, "y").replace(/s$/, ""));
/** What files and paths are called whatever they're about. As wordsOf has them. */
const SAYS_NOTHING = /^(api|app|src|lib|dist|server|main|index|modules?|features?|rest|http|public|private|v?\d+|routes?|routers?|routing|controllers?|handlers?|endpoints?|resources?|js|ts|mjs|cjs|mts|cts)$/;
const telling = (text: string) => wordsOf(text).filter((w) => !SAYS_NOTHING.test(w));

/** What a router's file says it's about: its own name, or its folder's for notes/index.js. */
function aboutFile(file: string): { name: string[]; folders: string[] } {
  const parts = file.replace(/\.\w+$/, "").split(/[\\/]/);
  while (parts.length && !telling(parts.at(-1)!).length) parts.pop();
  return { name: telling(parts.at(-1) ?? ""), folders: parts.slice(0, -1).flatMap(wordsOf) };
}

/** The one file that a mount path like /api/notes is about. Undefined when none is, or more than one could be. */
function fileFor(mount: string, files: string[]): string | undefined {
  const words = new Set(literal(mount).flatMap(wordsOf));
  // /api/notes is about notes. /api/notes/archive isn't, or not for sure.
  const last = literal(mount).map(telling).filter((w) => w.length).at(-1) ?? [];
  const could = files.flatMap((file) => {
    const { name, folders } = aboutFile(file);
    if (!name.length || !name.every((w) => words.has(w)) || !name.some((w) => last.includes(w))) return [];
    const met = folders.filter((w) => words.has(w)).length;
    return [{ file, met: name.length + met, not: folders.length - met }];
  }).sort((a, b) => b.met - a.met || a.not - b.not);
  return could[1] && could[1].met === could[0]!.met && could[1].not === could[0]!.not ? undefined : could[0]?.file;
}

/**
 * The hidden routes that somebody has added to sentinly.yml by hand, by what the config has and the code
 * doesn't. One that's taken for added is never mentioned again, so it has to be clear which one is meant.
 */
function addedByHand(hidden: HiddenRoute[], entries: string[]): Set<HiddenRoute> {
  const files = [...new Set(hidden.map((h) => h.file))];
  const pathOf = (method: string, path: string) => shapeOf(method, path || "/").slice(method.length + 1).replace(/^\/$/, "");
  const meant = new Map<string, { routes: HiddenRoute[]; entries: number }>();
  for (const entry of entries) {
    const path = entry.slice(entry.indexOf(" ") + 1);
    const could = hidden.filter((h) => {
      if (!entry.startsWith(`${h.method} `)) return false;
      const all = pathOf(h.method, readable(h.action.slice(h.method.length + 1)));
      const written = pathOf(h.method, readable(h.written));
      if (all ? !path.endsWith(all) : path.endsWith("}")) return false;
      const file = fileFor(path.slice(0, path.length - written.length), files);
      if (file) return file === h.file;
      // No file is named like it. The words in the path say it, where the file has no name of its own to go by.
      const mounted = all.endsWith(written) ? all.slice(0, all.length - written.length) : "";
      return literal(mounted).length > 0 || (literal(written).length > 0 && !aboutFile(h.file).name.length);
    });
    if (!could.length) continue;
    const key = could.map((h) => hidden.indexOf(h)).join();
    meant.set(key, { routes: could, entries: (meant.get(key)?.entries ?? 0) + 1 });
  }
  // An entry is one route. When it could be any of two, both stay listed until there's an entry for each.
  return new Set([...meant.values()].flatMap((m) => (m.entries >= m.routes.length ? m.routes : [])));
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
    ...(config.auth.csrf?.from ? [config.auth.csrf.from] : []),
    ...("link" in config.auth && config.auth.link ? [config.auth.link.send] : []),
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
      out.push({ ...makeAction(method as Method, path, "code"), cantTry: `its path is put together while the app runs. ${howToAdd({ method, path }, [{ method, path }])}. Or list it under actions.ignore` });
    }
  }
  // Said every time, as nothing else would: these are in the code, and nobody tried them.
  // GET /{id} on the app's own address isn't one of them: an older Sentinly guessed that, and nothing is there.
  const hidden = (found.hidden ?? []).filter((h) => !((base || /[\w-]/.test(h.written.replace(/\{[^}]*\}/g, ""))) && listedAsWritten(h.method, h.written)));
  const added = addedByHand(hidden, [...known].filter((k) => !claimed.has(k)));
  for (const h of hidden) {
    if (added.has(h)) continue;
    if (h.why === "beside") {
      notTried.push({ key: h.action, reason: `it's on the app itself (${h.where}), and all the others are under ${base || "a path"}, which app.url ends with` });
      continue;
    }
    const pathOf = (x: HiddenRoute) => x.action.slice(x.method.length + 1);
    const how = howToAdd({ method: h.method, path: pathOf(h) }, hidden.filter((x) => x.file === h.file && x.where === h.where && x.why === h.why).map((x) => ({ method: x.method, path: pathOf(x) })), h.file);
    notTried.push({ key: h.action, reason: h.why === "unread" ? `its router (${h.file}) is mounted in ${h.where}, at a path Sentinly can't read. Write that path out in the code. Or: ${how}` : `Sentinly couldn't find where your app mounts its router (${h.where}). ${how}` });
  }
  return { actions: out, notTried, fresh };
}
