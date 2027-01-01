// Every route in a project's code with the path it really answers at. A route is written on a
// router, router.get("/:id"), and the router is mounted somewhere else, app.use("/api/notes", …),
// so its own path is only half of it. A mount path that can't be read, like one built from a
// variable, is reported with its line and never guessed.
import { readRouters, type Router } from "./routers.js";

export interface AppRoute {
  method: string;
  /** With {placeholders}. The full path, or the part after `prefix` when all of them share one. */
  path: string;
  /** As its router has it, with {placeholders}. */
  written: string;
  file: string;
  /** Where it starts in its file. */
  at: number;
  /** Which router it's on. Undefined when that can't be told. */
  router?: string;
  /** Sentinly has always read this one by its name, or knows its router. */
  sure: boolean;
  /** A sign-in check in front of its router: app.use("/notes", requireAuth, notes). */
  guard?: string;
  /** From router.route(path).get(…): the path isn't in the call itself. */
  chained?: true;
}

/** A route whose full path can't be worked out from the code. */
export interface HiddenRoute {
  /** As much as is known, like "GET ${BASE}/notes/{id}". */
  action: string;
  method: string;
  written: string;
  /** What comes after the part that can't be read. */
  rest: string;
  /** Like "server.js line 6". */
  where: string;
  /** The file it's written in. */
  file: string;
  /** beside: on the app itself, when all the others are under a path that can't be read. */
  why: "unread" | "unmounted" | "beside";
}

export interface AppRoutes {
  /**
   * written: no router with a path of its own, or none that could be followed.
   * shared: every route is under one prefix, which stays on the app's address.
   * under: every route is under one path that can't be read. Trying can still find it.
   * full: each route has its full path.
   */
  paths: "written" | "shared" | "under" | "full";
  prefix?: string;
  under?: { text: string; where: string };
  routes: AppRoute[];
  hidden: HiddenRoute[];
  /** Settings that are in those paths, with the default each has. */
  defaults?: Record<string, string>;
  /** Routes with ${…} in their own path. */
  dynamic: string[];
}

const GUARD = /((signed|logged|authed)_?-?in|require\w*(auth|user|login|session|sign|role|admin|account|employer|member|customer|staff|owner)|is_?auth|auth(enticate|enticated|orize|orized|guard|required|only|middleware)|^\W*auth\b|ensure\w*(auth|login|user)|protect|verify_?(token|jwt|session|user)|check_?(auth|token|session|user)|passport\.authenticate|admin_?only|only_?admin|jwt|with_?(auth|user))/i;
const NOT_GUARD = /optional|limit|throttle|maybe|try_?auth|attach|load_?user|csrf/i;
/** The name of a sign-in check, if that's what this is: requireAuth(db) is, rateLimit(5) isn't. */
export const guardName = (code: string): string | undefined => {
  const name = code.slice(0, 200).split("(")[0]!;
  return GUARD.test(name) && !NOT_GUARD.test(name) ? /^[\w$.]+/.exec(name)?.[0] : undefined;
};

/** The names a route is read from without knowing what they are. */
const BY_NAME = /\b(?:app|router|api|server|fastify)\s*\.\s*(get|post|put|patch|delete)\s*\(\s*(["'`])(\/[^"'`]*)\2/gi;
/** More of them, for reading what a route does. */
export const ROUTE = /\b(?:app|router|api|server|fastify|\w*[rR]outer|\w+Routes)\s*\.\s*(get|post|put|patch|delete)\s*\(\s*(["'`])(\/[^"'`]*)\2/g;
const ROUTERISH = /^(?:app|router|api|server|fastify|\w*[rR]outer|\w+Routes|\w+App)$/;
const APP_NAME = /^(?:app|server|fastify)$/i;
const SCRIPT = /\.[cm]?[jt]sx?$/;
const KEYWORD = /^(?:if|for|while|switch|catch|function|return|await|new|typeof|with|super|constructor)$/;
/** Often on the app itself, beside everything else, and only there to say it's up. */
const HEALTH = /^\/(?:health\w*|ping|status|ready\w*|live\w*)$/i;
/** One router mounted in more places than this is a mistake in the reading, not an app. */
const MOST_PLACES = 20;

export const braced = (path: string) => path.replace(/\$\{[^}]*\}|:([A-Za-z_][A-Za-z0-9_]*)/g, (all, name: string | undefined) => (name ? `{${name}}` : all));
/** A route's own path. One that's put together when the app runs stays as it's written. */
const ownPath = (r: { path: string }) => (r.path.includes("${") ? r.path : braced(r.path));
const join = (mount: string, path: string) => (mount && path === "/" ? mount : `${mount}${path}`);

interface Mount {
  child: Router;
  parent: Router;
  paths: Array<{ text: string; unread?: true }>;
  file: string;
  at: number;
  guard?: string;
}
interface Place {
  text: string;
  unread?: { text: string; where: string; id: string };
  rest: string;
  chain: Array<{ mount: Mount; path: string }>;
}
interface Written {
  method: string;
  path: string;
  file: string;
  at: number;
  router: Router;
  /** router.route(path).get(…): the path isn't in the call itself. */
  chained?: true;
  /** A sign-in check on the whole chain. */
  guard?: string;
  byName: boolean;
  /** Only read by one of the wider names. */
  wide: boolean;
  commented: boolean;
  /** A call to an API, like await api.get("/notes"), has the looks of a route. */
  called: boolean;
}

const read = new WeakMap<Map<string, string>, AppRoutes>();
/** Reads the project's files once, by their path from any folder they share. */
export function readApp(sources: Map<string, string>): AppRoutes {
  let app = read.get(sources);
  if (!app) read.set(sources, (app = work(sources)));
  return app;
}

function work(sources: Map<string, string>): AppRoutes {
  const scripts = new Map([...sources].filter(([file]) => SCRIPT.test(file)));
  const R = readRouters(scripts);
  const routes: Written[] = [];
  const mounts: Mount[] = [];
  const guards: Array<{ router: Router; path: string; file: string; at: number; guard: string }> = [];
  /** app.use(…) of something that can't be followed, which could be any router. */
  const loose: Array<{ parent: Router; paths: Mount["paths"]; file: string; at: number }> = [];
  /** The same with a path, when nothing says it's a router. */
  let unknown = 0;
  const where = (file: string, at: number) => `${file} line ${sources.get(file)!.slice(0, at).split("\n").length}`;

  /** swaggerUi.serve, when swaggerUi is an installed package: none of the app's own routers. */
  const fromPackage = (code: string, target: string) => {
    const name = /^[\w$]+/.exec(target)?.[0].replace(/\$/g, "\\$&");
    if (!name) return false;
    const from = new RegExp(`(?:\\b(?:const|let|var)\\s[^;=]*(?<![\\w$])${name}(?![\\w$])[^;=]*=\\s*require\\s*\\(\\s*|\\bimport\\s[^;"'\`]*(?<![\\w$])${name}(?![\\w$])[^;"'\`]*\\bfrom\\s*)["'\`]([^"'\`]+)`).exec(code)?.[1];
    return from !== undefined && !/^(?:[.~#/]|@\/)/.test(from);
  };

  const readUse = (file: string, router: Router, at: number, open: number) => {
    const t = R.text(file);
    const args = R.pieces(file, open);
    if (!args.length) return;
    const first = args.length > 1 ? R.path(file, args[0]![0], args[0]![1]) : undefined;
    const paths = first ?? [{ text: "" }];
    const targets = (first ? args.slice(1) : args).flatMap(([a, b]) => (t.bones[a] === "[" && t.close.get(a) === b - 1 ? R.pieces(file, a) : [[a, b] as [number, number]]));
    const found: Router[] = [];
    let guard: string | undefined;
    for (const [a, b] of targets) {
      const text = t.clean.slice(a, b);
      const v = R.value(file, a, b);
      if (v?.is !== "router" || v.router.kind === "parameter") guard ??= guardName(text);
      if (v?.is === "list") for (const [c, d] of v.items) {
        const item = R.value(v.file, c, d);
        if (item?.is === "router") found.push(item.router);
      }
      else if (v?.is === "router") {
        if (v.router !== router) found.push(v.router);
      } else if (v || guard) continue;
      else if (/rout|controller|api|endpoint|\brequire\s*\(|\bimport\s*\(/i.test(text) && !/limit|cors|log/i.test(text)) loose.push({ parent: router, paths, file, at });
      else if (paths.some((p) => p.text) && !fromPackage(t.clean, text)) unknown++;
    }
    for (const child of found) mounts.push({ child, parent: router, paths, file, at, ...(guard ? { guard } : {}) });
    if (!found.length && guard) for (const p of paths) if (!p.unread) guards.push({ router, path: p.text, file, at, guard });
  };

  for (const [file, code] of sources) {
    if (!/\.\s*(?:get|post|put|patch|delete|use)\b|\(/i.test(code)) continue;
    const script = scripts.has(file);
    const byOpen = new Map<number, Omit<Written, "router" | "commented" | "called"> & { name: string }>();
    const add = (m: RegExpMatchArray, byName: boolean, wide: boolean) => {
      const open = code.indexOf("(", m.index);
      if (!byOpen.has(open)) byOpen.set(open, { method: m[1]!.toUpperCase(), path: m[3]!, file, at: m.index!, byName, wide, name: /^[\w$]+/.exec(m[0])![0] });
    };
    for (const m of code.matchAll(BY_NAME)) add(m, true, false);
    for (const m of code.matchAll(ROUTE)) add(m, false, true);
    if (!script) {
      for (const r of byOpen.values()) routes.push({ ...r, router: { id: `${file}:${r.name}`, file, at: 0, name: r.name, kind: "unknown" }, commented: false, called: false });
      continue;
    }
    if (!byOpen.size && !/\b(?:express|router|routes|app|use)\b/i.test(code)) continue;
    const t = R.text(file);
    // Any other name, when it's a router: notes.get("/:id") after const notes = express.Router().
    for (const m of t.bones.matchAll(/(?<![\w$.])(?:this\s*\.\s*)?([A-Za-z_$][\w$]*)\s*\.\s*(get|post|put|patch|delete)\s*\(\s*(?=["'`])/g)) {
      const open = m.index + m[0].lastIndexOf("(");
      const path = byOpen.has(open) ? undefined : /^(["'`])(\/[^"'`]*)\1/.exec(t.clean.slice(m.index + m[0].length, m.index + m[0].length + 2_000))?.[2];
      if (path !== undefined) byOpen.set(open, { method: m[2]!.toUpperCase(), path, file, at: m.index + m[0].indexOf(m[1]!), byName: false, wide: false, name: m[1]! });
    }
    // `${API}/notes`, API + "/notes" and PATHS.notes, on something that's known to be a router.
    for (const m of t.bones.matchAll(/(?<![\w$.])(?:this\s*\.\s*)?([A-Za-z_$][\w$]*)\s*\.\s*(get|post|put|patch|delete)\s*\(\s*(?=[`A-Za-z_$])/g)) {
      const open = m.index + m[0].lastIndexOf("(");
      const at = m.index + m[0].indexOf(m[1]!);
      const args = byOpen.has(open) ? [] : R.pieces(file, open);
      if (args.length < 2 || !["app", "router"].includes(R.receiver(file, m[1]!, at).kind)) continue;
      const path = R.path(file, args[0]![0], args[0]![1]);
      if (path?.length === 1 && path[0]!.text) byOpen.set(open, { method: m[2]!.toUpperCase(), path: path[0]!.text, file, at, byName: false, wide: false, name: m[1]! });
    }
    // router.route("/notes/:id").all(requireAuth).get(read).put(edit)
    for (const m of t.bones.matchAll(/(?<![\w$.])(?:this\s*\.\s*)?([A-Za-z_$][\w$]*)\s*\.\s*route\s*\(/g)) {
      const open = m.index + m[0].length - 1;
      const at = m.index + m[0].indexOf(m[1]!);
      const args = R.pieces(file, open);
      const router = R.receiver(file, m[1]!, at);
      if (args.length !== 1 || (router.kind === "unknown" && !ROUTERISH.test(m[1]!))) continue;
      const path = R.path(file, args[0]![0], args[0]![1]);
      if (path?.length !== 1 || (path[0]!.unread && !path[0]!.text.includes("${"))) continue;
      let guard: string | undefined;
      for (let end = t.close.get(open); end !== undefined; ) {
        const next = /^\)\s*\.\s*(all|get|post|put|patch|delete)\s*\(/.exec(t.bones.slice(end, end + 5_000));
        if (!next) break;
        const from = end + next[0].length - 1;
        if (next[1] === "all") guard ??= R.pieces(file, from).map(([a, b]) => guardName(t.clean.slice(a, b))).find(Boolean);
        else byOpen.set(from, { method: next[1]!.toUpperCase(), path: path[0]!.text || "/", file, at: end + next[0].indexOf(next[1]!), byName: false, wide: true, name: m[1]!, chained: true, ...(guard ? { guard } : {}) });
        end = t.close.get(from);
      }
    }
    for (const [open, r] of [...byOpen].sort(([a], [b]) => a - b)) {
      const router = R.receiver(file, r.name, r.at);
      if (router.kind === "unknown" && !r.byName && !r.wide) continue;
      // `${API}/notes`, when API is written somewhere.
      const first = r.path.includes("${") ? R.pieces(file, open)[0] : undefined;
      const read = first && R.path(file, first[0], first[1]);
      if (read?.length === 1 && !read[0]!.unread) r.path = read[0]!.text || "/";
      const after = t.bones.slice(t.close.get(open) ?? open, (t.close.get(open) ?? open) + 40);
      const called = router.kind === "unknown" && (/(?:\b(?:await|return)|=>?|[(,:?])\s*$/.test(t.bones.slice(Math.max(0, r.at - 60), r.at)) || /^\)\s*\.\s*(?:then|catch)\b/.test(after) || R.pieces(file, open).length < 2);
      routes.push({ ...r, router, commented: t.bones[r.at] === " ", called });
    }
    for (const m of t.bones.matchAll(/(?<![\w$.])(?:this\s*\.\s*)?([A-Za-z_$][\w$]*)\s*\.\s*use\s*\(/g)) {
      const router = R.receiver(file, m[1]!, m.index);
      if (router.kind === "unknown" && !ROUTERISH.test(m[1]!)) continue;
      // app.use(a).use(b)
      for (let open = m.index + m[0].length - 1, at = m.index; ; ) {
        const [place, from] = [open, at];
        R.each(file, from, () => readUse(file, router, from, place));
        const next = /^\)\s*\.\s*use\s*\(/.exec(t.bones.slice(t.close.get(open) ?? open, (t.close.get(open) ?? open) + 200));
        if (!next) break;
        at = t.close.get(open)! + 1;
        open = at + next[0].length - 2;
      }
    }
    // require("./routes/notes")(app), and setUp(router).
    const made = new Set([...t.clean.matchAll(/([\w$]+)\s*(?::[^=\n]{0,80})?=\s*[^;\n]{0,80}\b(?:Router|express)\s*\(/g)].map((m) => m[1]!));
    for (const m of t.bones.matchAll(/(?<![\w$.])(?:(?:require|import)\s*\(\s*["'`][^"'`\n]*["'`]\s*\)|([A-Za-z_$][\w$]*))(?:\s*\.\s*[A-Za-z_$][\w$]*)*\s*\(/g)) {
      const open = m.index + m[0].length - 1;
      const end = t.close.get(open);
      if (end === undefined || (m[1] && KEYWORD.test(m[1])) || /\bfunction\s*\*?\s*$/.test(t.bones.slice(Math.max(0, m.index - 20), m.index))) continue;
      const names = R.pieces(file, open).map(([a, b]) => t.clean.slice(a, b));
      if (!names.some((n) => /^[\w$]+$/.test(n) && (ROUTERISH.test(n) || made.has(n))) || /^\)\s*(?:\{|=>)/.test(t.bones.slice(end, end + 20))) continue;
      R.value(file, m.index, end + 1);
    }
  }
  for (const g of R.given.values()) mounts.push({ child: g.parameter, parent: g.router, paths: [{ text: "" }], file: g.file, at: g.at });

  // ---------- where each router is ----------

  const mountsOf = new Map<string, Mount[]>();
  for (const m of mounts) mountsOf.set(m.child.id, [...(mountsOf.get(m.child.id) ?? []), m]);
  let elsewhere: Place[] = [];
  const places = (router: Router, seen: string[] = []): Place[] => {
    const own = mountsOf.get(router.id) ?? [];
    const step = (from: Place, path: Mount["paths"][number], file: string, at: number, link?: Place["chain"][number]): Place => ({
      text: from.text + path.text,
      rest: from.unread ? from.rest + path.text : "",
      ...(from.unread ? { unread: from.unread } : path.unread ? { unread: { text: from.text + path.text, where: where(file, at), id: `${file}:${at}` } } : {}),
      chain: link ? [...from.chain, link] : from.chain,
    });
    const out = own.length
      ? own.flatMap((m) => (seen.includes(m.parent.id) || m.parent.id === router.id ? [] : places(m.parent, [...seen, router.id]).flatMap((p) => m.paths.map((path) => step(p, path, m.file, m.at, { mount: m, path: path.text })))))
      : router.kind === "app" || (router.kind !== "router" && APP_NAME.test(router.name))
        ? [{ text: "", rest: "", chain: [] }]
        : elsewhere;
    return (router.prefix ? out.map((p) => step(p, router.prefix!, router.file, router.at)) : out).slice(0, MOST_PLACES);
  };

  const isGiven = new Set([...R.given.values()].map((g) => g.parameter.id));
  const known = (r: Written) => r.router.kind === "app" || r.router.kind === "router" || isGiven.has(r.router.id);
  const kept = routes.filter((r) => r.byName || r.wide || known(r));
  const live = kept.filter((r) => !r.commented && !r.called);
  const sure = (r: Written) => r.byName || known(r);

  const entry = (r: Written, path: string, guard?: string): AppRoute => ({ method: r.method, path, written: braced(r.path), file: r.file, at: r.at, sure: sure(r), ...(r.router.kind === "unknown" ? {} : { router: r.router.id }), ...(r.chained ? { chained: true as const } : {}), ...((r.guard ?? guard) ? { guard: r.guard ?? guard! } : {}) });
  /** Every route with this path, but the ones that are only known when the app runs. */
  const give = (paths: AppRoutes["paths"], list: AppRoute[], more: Partial<AppRoutes> = {}): AppRoutes => ({
    paths,
    routes: list,
    hidden: [],
    ...(R.defaults.size ? { defaults: Object.fromEntries(R.defaults) } : {}),
    dynamic: [...new Set(list.filter((r) => r.sure && r.path.includes("${")).map((r) => `${r.method} ${r.path}`))],
    ...more,
  });
  const asWritten = () => kept.map((r) => entry(r, ownPath(r)));

  const placed = live.filter(sure).map((r) => ({ r, at: places(r.router) }));
  const unreadUses = [...mounts, ...loose].filter((m) => m.paths.some((p) => p.unread));
  // A router with no place of its own can be behind a mount nobody can read or follow.
  const astray = placed.some((x) => !x.at.length) && (unreadUses.length > 0 || unknown > 0 || loose.length > 1);
  if (!astray && !placed.some((x) => x.at.some((p) => p.text))) return give("written", asWritten());

  const onApp = (x: { r: Written; at: Place[] }, path: RegExp) => x.r.method === "GET" && path.test(x.r.path) && x.at.length > 0 && x.at.every((p) => !p.text);
  // A front page on the app itself changes nothing about where the rest is.
  const core = placed.filter((x) => !onApp(x, /^\/$/));
  const all = core.flatMap((x) => x.at);
  const lost = core.filter((x) => !x.at.length);
  const texts = new Set(all.map((p) => p.text));
  if (texts.size === 1 && all.every((p) => !p.unread) && !(lost.length && (unreadUses.length || loose.length || unknown))) return give("shared", asWritten(), { prefix: [...texts][0]! });
  const beside = core.filter((x) => onApp(x, HEALTH));
  const rest = core.filter((x) => !beside.includes(x)).flatMap((x) => x.at);
  const behind = new Set(rest.map((p) => p.unread?.id));
  if (behind.size === 1 && !behind.has(undefined) && !lost.length && rest.every((p) => !p.rest.includes("${"))) {
    const { text, where: line } = rest[0]!.unread!;
    const said = beside.map(({ r }): HiddenRoute => ({ action: `${r.method} ${r.path}`, method: r.method, written: r.path, rest: r.path, where: where(r.file, r.at), file: r.file, why: "beside" }));
    return give("under", live.filter((r) => !beside.some((x) => x.r === r)).flatMap((r) => {
      const at = places(r.router);
      return at.length ? at.map((p) => entry(r, join(braced(p.rest), ownPath(r)))) : [entry(r, ownPath(r))];
    }), { under: { text, where: line }, hidden: said });
  }

  // Routers nobody could follow have to be where something nobody could follow is mounted.
  const readable = loose.filter((l) => l.paths.every((p) => !p.unread)).flatMap((l) => places(l.parent).flatMap((p) => l.paths.map((path): Place => ({ text: p.text + path.text, rest: "", ...(p.unread ? { unread: p.unread } : {}), chain: p.chain }))));
  if (readable.length && !unknown && !loose.some((l) => l.paths.some((p) => p.unread)) && new Set(readable.map((p) => p.text)).size === 1) elsewhere = [readable[0]!];

  /** The sign-in check nearest to a route on the way to it, outside its own router. */
  const guardOn = (place: Place, path: string): string | undefined => {
    let below = path;
    for (const { mount, path: at } of [...place.chain].reverse()) {
      below = join(at, below);
      const over = guards.find((g) => g.router.id === mount.parent.id && g.file === mount.file && g.at < mount.at && (!g.path || below === g.path || below.startsWith(`${g.path}/`)));
      const guard = mount.guard ?? over?.guard;
      if (guard) return guard;
    }
    return undefined;
  };
  const out: AppRoute[] = [];
  const hidden = new Map<string, HiddenRoute>();
  const lostAt = loose.find((l) => l.paths.some((p) => p.unread));
  for (const r of live) {
    const at = places(r.router);
    for (const p of at) {
      if (!p.unread) out.push({ ...entry(r, join(braced(p.text), ownPath(r)), guardOn(p, r.path)), sure: true });
      else {
        const action = `${r.method} ${braced(join(p.text, r.path))}`;
        hidden.set(`${action} ${p.unread.where} ${r.file}`, { action, method: r.method, written: braced(r.path), rest: braced(join(p.rest, r.path)), where: p.unread.where, file: r.file, why: "unread" });
      }
    }
    if (!at.length) {
      const action = `${r.method} ${braced(r.path)}`;
      const line = lostAt ? where(lostAt.file, lostAt.at) : where(r.file, r.at);
      hidden.set(`${action} ${line} ${r.file}`, { action, method: r.method, written: braced(r.path), rest: braced(r.path), where: line, file: r.file, why: lostAt ? "unread" : "unmounted" });
    }
  }
  return give("full", out, { hidden: [...hidden.values()] });
}
