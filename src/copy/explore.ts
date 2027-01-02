// Working out how to test an app by using a throwaway copy of it: where its API is, how to
// sign up and in, which kinds of user there are, what records they own, and what each form
// sends. Everything here talks only to the copy, which is deleted right after.
import { randomBytes } from "node:crypto";
import type { Schema } from "../actions/types.js";
import { csrfHeaders, fetchCsrf, setCookies, type CsrfConfig } from "../auth/csrf.js";
import { askForLink } from "../auth/link.js";
import { sendLogin, signIn, SignInError } from "../auth/signin.js";
import { fillPath, fillValue, readField, readId, splitAction } from "../auth/template.js";
import { TEST_EMAIL_DOMAIN, usernameOf } from "../auth/test-email.js";
import { guessResources, isHealth, MAYBE_STAFF, nameApart, readRoles, STAFF_LIKE, thingOf, type Route } from "../commands/init.js";
import type { Decision } from "../config/assumptions.js";
import type { AuthConfig, Config } from "../config/schema.js";
import { during, HttpClient, joinUrl, RequestError, sayDepth, whyUnread, type HttpResponse } from "../http.js";
import { rememberSecret, snippet } from "../secrets.js";
import type { RouteBody } from "./bodies.js";
import type { Copy } from "./copy.js";
import { canReadDatabases, namesOfPeople, NEEDS_NODE, rolesNamedIn, userTableOf } from "./database.js";
import { whyNoAccounts } from "./cant.js";
import { linkSignIn, MAIL_FIELD, PASSWORD_FIELD, peopleOf, WHO_FIELD, type LinkSignIn } from "./people.js";
import type { ApiProject } from "./project.js";
import type { HiddenRoute } from "./routes.js";
import { markerField, STRONG, workOut, type Tried } from "./values.js";
import { ME } from "../version.js";

/** Sentinly couldn't work the app out. The message says what was missing, in plain words. */
export class ExploreError extends Error {}

/** Going on would leave something important untested. Trying another way wouldn't help. */
export class StopError extends Error {}

export interface Found {
  /** The path every route is under, like /api. */
  prefix: string;
  auth: Extract<AuthConfig, { type: "token" | "cookie" }>;
  signup: { route: string; body: Record<string, unknown> };
  /** Nobody signs up by themselves: the app's first account does it for them. See accounts.first_admin. */
  firstAdmin?: FirstAdmin;
  /** Where a new account's id is in the answer, when it isn't where it usually is. */
  userIdField?: string;
  roles: string[];
  /** Roles the code or the database names that Sentinly couldn't make a user of. */
  otherRoles: string[];
  /** Where the copy's database keeps a user's role, when there's more than one. */
  roleColumn?: string;
  resources: Record<string, { parent?: string; create: string; body: Record<string, unknown>; id_field?: string; routes: string[] }>;
  extra: string[];
  bodies: Record<string, Record<string, unknown>>;
  unsure: string[];
  ready?: string;
}

type FirstAdmin = { create: string; body: Record<string, unknown> } | { settings: Record<string, string> } | { built_in: { name: string; password: string } };
interface Account {
  email: string;
  username: string;
  password: string;
}

/** Nobody can make an account in it the way it was started. */
export class ClosedError extends ExploreError {}

/** Nothing anybody can set up changes it: the app itself has no test users to make. The message is whole. */
export class CantTestError extends ExploreError {}

const SIGN = /log-?in|log-?out|sign-?in|sign-?up|sign-?out|register|session/i;
const PRIVILEGE = /^(role|roles|is_?admin|is_?staff|is_?superuser|plan|scope|permissions?|user_?id|owner_?id|org_?id|tenant_?id|id)$/i;
const singular = (name: string) => name.replace(/ies$/, "y").replace(/s$/, "");
const key = (r: Route) => `${r.method} ${r.path}`;

/** Records from the routes, plus the ones made under another but read on their own: POST /jobs/{id}/applications with /applications/{id}. */
export function recordTypes(routes: Route[]) {
  const out = guessResources(routes).map((r) => ({ ...r }));
  for (const create of routes.filter((r) => r.method === "POST")) {
    const m = /^(.*)\/\{[^}]+\}\/([^/{}]+)$/.exec(create.path);
    if (!m) continue;
    const [, base, name] = m as unknown as [string, string, string];
    const parent = out.find((r) => r.create.path === base);
    if (!parent || out.some((r) => r.create === create)) continue;
    const own = routes.filter((r) => new RegExp(`(^|/)${name.replace(/[^\w-]/g, "")}/\\{[^}]+\\}(/[^{}]*)?$`).test(r.path) && r !== create);
    if (!own.length) continue;
    // The list under its parent stays with the parent's own routes.
    out.push({ name, create, routes: own, parent: parent.name });
  }
  const names = new Map(out.map((r) => [r, r.name]));
  nameApart(out);
  // Whoever is under a renamed one goes with it.
  for (const r of out) r.parent &&= [...names].find(([p, name]) => name === r.parent && r.create.path.startsWith(`${p.create.path.replace(/\/+$/, "")}/{`))?.[0].name ?? r.parent;
  const claimed = new Set<Route>();
  for (const r of [...out].reverse()) {
    r.routes = r.routes.filter((x) => !claimed.has(x) && !out.some((o) => o.create === x));
    for (const x of r.routes) claimed.add(x);
  }
  return out.filter((r) => r.routes.length).sort((a, b) => Number(Boolean(a.parent)) - Number(Boolean(b.parent)));
}

/** A sign-in token in an answer: the likeliest named field, at most two levels down. */
function tokenFieldOf(json: unknown): string | undefined {
  const all: string[] = [];
  const walk = (v: unknown, path: string, depth: number) => {
    if (v === null || typeof v !== "object" || depth > 2) return;
    for (const [k, x] of Object.entries(v)) {
      const at = path ? `${path}.${k}` : k;
      if (typeof x === "string" && x.length >= 16 && /token|jwt/i.test(k) && !/refresh|csrf|xsrf/i.test(k)) all.push(at);
      else walk(x, at, depth + 1);
    }
  };
  walk(json, "", 0);
  return all.sort((a, b) => Number(/access/i.test(b)) - Number(/access/i.test(a)))[0];
}

/** Sentinly makes its own test users, so an app has to have a way to sign up and in. Known from its code, before it's started. */
export function needsSignIn(project: Pick<ApiProject, "detected" | "sources">): { login: Route; link?: LinkSignIn } {
  const d = project.detected;
  const people = peopleOf(project);
  const ways = Boolean(d.signup) || people.add.length > 0;
  // A password, when there's that too: nothing has to be read from what the copy prints then.
  const link = linkSignIn(project);
  if (link && (!d.login || !ways || d.login === link.send || d.login === link.verify)) return { login: link.verify, link };
  // Named rather than guessed: signing in is needed for everything else.
  const unread = (what: string, re: RegExp) => {
    const r = [(x: HiddenRoute) => x.rest, (x: HiddenRoute) => x.action].map((part) => d.hidden?.find((x) => x.method === "POST" && re.test(part(x)))).find(Boolean);
    if (!r) return;
    throw new ExploreError(
      r.why === "unread"
        ? `the ${what} route, ${r.action}, is behind a mount path Sentinly can't read (${r.where}). Write that path out in the code, like app.use("/api/auth", …)`
        : `Sentinly couldn't find where your app mounts the router of the ${what} route, ${r.action} (${r.where})`,
    );
  };
  if (!d.login) unread("sign-in", /log-?in|sign-?in|session|auth\/token/i);
  if (!ways) unread("sign-up", /sign-?up|register/i);
  const why = d.login && ways ? undefined : whyNoAccounts(project);
  if (why) throw new CantTestError(why);
  if (!d.login) throw new ExploreError("no sign-in route was found in the code (like POST /login)");
  if (!ways) throw new ExploreError("no sign-up route was found in the code (like POST /signup), nor one where an admin makes accounts (like POST /users), so there's no way to make test users");
  return { login: d.login };
}

/** The field somebody signs in with. */
const whoIn = (names: string[]): string => names.find((f) => WHO_FIELD.test(f) && MAIL_FIELD.test(f)) ?? names.find((f) => WHO_FIELD.test(f)) ?? "email";

/** What a copy is started with to have a first admin, when the app makes one from its settings. */
export function adminFromSettings(project: ApiProject, bodies: Map<string, RouteBody>): { settings: Record<string, string>; who: Account } | undefined {
  const values = peopleOf(project).settings?.values;
  const login = project.detected.login;
  if (!values || !login) return undefined;
  // One that signs in with an address needs one, whatever its setting is called.
  const mail = MAIL_FIELD.test(whoIn(Object.keys(bodies.get(key(login))?.schema.properties ?? { email: {} })));
  return { settings: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, mail && v === "{username}" ? "{email}" : v])), who: account() };
}

let accounts = 0;
function account(): Account {
  const email = `sentinly-explore-${++accounts}-${randomBytes(4).toString("hex")}@${TEST_EMAIL_DOMAIN}`;
  // Random, with a capital, digits and a sign, for apps that want them.
  const random = ["Sentinly", randomBytes(8).toString("hex"), "1a"].join("-");
  rememberSecret(random);
  return { email, username: usernameOf(email), password: random };
}

/** Where in an answer a new account's id is, when it's beside the address or name it was made with. */
function idBeside(json: unknown, who: Account, path = "", depth = 0): string | undefined {
  if (json === null || typeof json !== "object" || depth > 3) return undefined;
  const o = json as Record<string, unknown>;
  const at = (k: string) => (path ? `${path}.${k}` : k);
  if (Object.values(o).some((v) => typeof v === "string" && [who.email, who.username].includes(v.toLowerCase()))) {
    const id = ["id", "_id", "uuid", "userId", "user_id"].find((k) => typeof o[k] === "string" || typeof o[k] === "number");
    if (id) return at(id);
  }
  return Object.entries(o).map(([k, v]) => idBeside(v, who, at(k), depth + 1)).find(Boolean);
}

export async function explore(copy: Copy, project: ApiProject, bodies: Map<string, RouteBody>, log: (line: string) => void, given?: ReturnType<typeof adminFromSettings>): Promise<Found> {
  const http = new HttpClient();
  const d = project.detected;
  const routes = d.routes;

  // 1. Where the API is: the path under which its own plain reads are found.
  const reads = routes.filter((r) => r.method === "GET" && !r.path.includes("{") && !/log-?out|sign-?out/i.test(r.path)).slice(0, 12);
  let prefix = d.prefix ?? "";
  let most = -1;
  const up = new Map<string, Set<string>>();
  for (const p of d.fullPaths ? [""] : new Set([d.prefix ?? "", "", "/api", "/api/v1", "/v1"])) {
    let found = 0;
    up.set(p, new Set());
    for (const r of reads) {
      const res = await http.request("GET", joinUrl(copy.origin, p + r.path)).catch(() => undefined);
      if (res && res.status >= 200 && res.status <= 299) up.get(p)!.add(r.path);
      if (res && res.status !== 404) found++;
    }
    if (found > most) [prefix, most] = [p, found];
  }
  const base = `${copy.origin}${prefix}`;
  // One that wants a sign-in, like /ai/status, would never say the app is up.
  const ready = reads.find((r) => isHealth(r, Boolean(d.fullPaths)) && up.get(prefix)?.has(r.path))?.path;
  if (d.under && most > 0) log(`Your routes are mounted at ${d.under.text} (${d.under.where}), which Sentinly can't read. It found them under ${prefix || "/"} by trying`);

  const { login, link } = needsSignIn(project);
  // Asking for a link makes the account too, unless there's a sign-up of its own.
  const signup = d.signup ?? link?.send;
  const people = peopleOf(project);

  // 2. A CSRF guard: which field or cookie really holds the token.
  let csrf: CsrfConfig | undefined;
  if (d.csrf) {
    const from = d.csrf.from;
    const res = await during("Asking for a CSRF token", http.request("GET", joinUrl(base, splitAction(from).path)));
    const field = Object.entries((res.json ?? {}) as Record<string, unknown>).find(([k, v]) => typeof v === "string" && /csrf|xsrf|token/i.test(k))?.[0];
    const cookie = setCookies(res.headers).split("; ").map((c) => c.split("=")[0]!).find((c) => /csrf|xsrf/i.test(c));
    if (field) csrf = { from, field, header: d.csrf.header };
    else if (cookie) csrf = { from, cookie, header: d.csrf.header };
  }
  // Some only compare a cookie with a header, and leave making the value up to their own page.
  if (!csrf && !d.csrf && signup) {
    const code = [...project.sources.values()].join("\n");
    const header = /["'`](x-(?:csrf|xsrf)-token|csrf-token)["'`]/i.exec(code)?.[1];
    // In quotes, or as req.cookies.csrf_token and const { csrf_token } = req.cookies. What's read from the cookies comes first.
    const read = [...code.matchAll(/\bcookies\)?\s*(?:\?\.|\.)\s*([\w$]*(?:csrf|xsrf)[\w$]*)/gi)].map((m) => m[1]!);
    const taken = [...code.matchAll(/\{([^{}]*)\}\s*=\s*[\w$.]*\bcookies\b/gi)].flatMap((m) => m[1]!.split(",").map((f) => f.split(/[:=]/)[0]!.trim())).filter((f) => /^[\w$]*(csrf|xsrf)[\w$]*$/i.test(f));
    const quoted = [...code.matchAll(/["'`]([\w.-]*(?:csrf|xsrf)[\w.-]*)["'`]/gi)].map((m) => m[1]!);
    const cookies = [...new Set([...read, ...taken, ...quoted])].filter((c) => header && c.toLowerCase() !== header.toLowerCase() && !/[./]/.test(c));
    const send = (headers: Record<string, string>) => http.request("POST", joinUrl(base, signup.path), { headers, body: {} }).catch(() => undefined);
    if (header && cookies.length && [401, 403].includes((await send({}))?.status ?? 0)) {
      for (const cookie of cookies.slice(0, 5)) {
        const own: CsrfConfig = { cookie, header };
        const res = await send(csrfHeaders(own, await fetchCsrf(http, base, own)));
        if (!res || [401, 403].includes(res.status)) continue;
        csrf = own;
        log(`Writes need the same value in the ${cookie} cookie and the ${header} header, which the app's own page makes up`);
        break;
      }
    }
  }
  const guard = async (): Promise<Record<string, string>> => (csrf ? csrfHeaders(csrf, await fetchCsrf(http, base, csrf)) : {});
  /** A request that makes the app print a link waits for that link, so the next one that's read is its own. */
  const ask = (route: string, email: string, request: () => Promise<HttpResponse>) => (link && route === key(link.send) ? askForLink(copy.printed, email, request).then((a) => a.res) : request());
  const answerOf = (res: HttpResponse) => ({ status: res.status, text: res.text, json: res.json, ...(res.tooDeep ? { tooDeep: res.tooDeep } : {}) });

  // 3. Sign up. The values are placeholders, so each account gets its own.
  const credentials = (schema: Schema): Record<string, unknown> => {
    const names = Object.keys(schema.properties ?? {});
    const fixed: Record<string, unknown> = { [whoIn(names)]: "{email}" };
    for (const f of names) if (PASSWORD_FIELD.test(f)) fixed[f] = "{password}";
    if (!link && !Object.values(fixed).includes("{password}")) fixed.password = "{password}";
    return fixed;
  };
  const loginRoute = key(login);
  const loginSchema = bodies.get(loginRoute)?.schema ?? ({ type: "object", properties: { email: { type: "string" }, password: { type: "string" } } } as Schema);
  const loginBody: Record<string, unknown> = link ? (link.field ? { [link.field]: "{link_token}" } : {}) : credentials(loginSchema);
  const linkBody = link ? credentials(bodies.get(key(link.send))?.schema ?? ({ type: "object", properties: { email: { type: "string" } } } as Schema)) : {};
  // Some want the address again, beside the token.
  const again = link && Object.keys(bodies.get(loginRoute)?.schema.properties ?? {}).find((f) => MAIL_FIELD.test(f));
  if (again) loginBody[again] = "{email}";
  /** Signing in is by one name. An app that calls it a username may want a short one, and take an email beside it. */
  const name = Object.keys(link ? linkBody : loginBody).find((f) => (link ? linkBody : loginBody)[f] === "{email}")!;

  type Made = Tried & { ok: boolean; route: string; info: RouteBody; who: Account };
  const infoOf = (route: string): RouteBody => {
    const own = bodies.get(route) ?? { from: "handler" as const, schema: { type: "object", properties: Object.fromEntries((d.signupFields ?? (link ? [name] : ["email", "password"])).map((f) => [f, { type: "string" }])) } as Schema };
    // Nobody Sentinly makes is an admin by a flag: who may do what would say nothing then.
    const flags = Object.keys(own.schema.properties ?? {}).filter((f) => /^is_?(admin|staff|super_?user|owner)$/i.test(f));
    return flags.length ? { ...own, schema: { ...own.schema, properties: { ...own.schema.properties, ...Object.fromEntries(flags.map((f) => [f, { const: false } as Schema])) } } } : own;
  };
  /** Send a route that makes an account what it expects. `as`: who sends it, when that isn't somebody signed out. */
  const makeWith = async (route: string, info: RouteBody, as?: Record<string, string>, first = false): Promise<Made> => {
    let who = account();
    const send = (also: Record<string, unknown> = {}) =>
      workOut(info.schema, { ...credentials(info.schema), ...also }, info.from === "handler", async (body) => {
        who = account();
        const headers = as ?? (await guard());
        return answerOf(await during(first ? "Making the first account" : "Signing a test user up", ask(route, who.email, () => http.request("POST", joinUrl(base, splitAction(route).path), { headers, body: fillValue(body, { ...who }) }))));
      });
    const properties = info.schema.properties ?? {};
    const signsUpWith = credentials(info.schema);
    if (as) {
      // Whoever made the first account signs in one way, and so does everybody after them.
      const made = await send(name in properties ? { [name]: loginBody[name] } : {});
      return { ...made, route, info, who };
    }
    const beside = name in properties && !(name in signsUpWith);
    let made = await send(beside ? { [name]: "{username}" } : {});
    if (beside) loginBody[name] = "{username}";
    if (!made.ok && made.status < 500 && (beside || (signsUpWith[name] === "{email}" && !MAIL_FIELD.test(name)))) {
      const other = beside ? "{email}" : "{username}";
      const again = await send({ [name]: other });
      if (again.ok) [made, loginBody[name]] = [again, other];
    }
    return { ...made, route, info, who };
  };
  const loginAction = link && !link.field ? loginRoute.replace(/\{[^}]*\}$/, "{link_token}") : loginRoute;
  const shared = { login: loginAction, body: loginBody, encoding: "json" as const, ...(csrf ? { csrf } : {}), ...(link ? { link: { send: key(link.send), body: linkBody } } : {}) };
  /**
   * It gives back a token as well as a cookie, and its code guards what a cookie does with another token
   * that Sentinly doesn't know where to get. What a cookie is refused then says nothing. Only when the
   * app takes the token for somebody signed in.
   */
  const tokenIsBetter = async (token: unknown): Promise<boolean> => {
    if (csrf || ![...project.sources.values()].some((code) => /["'`]x-(csrf|xsrf)-token["'`]/i.test(code))) return false;
    for (const r of reads) {
      const ask = (headers: Record<string, string>) => http.request("GET", joinUrl(base, r.path), { headers }).catch(() => undefined);
      if (![401, 403].includes((await ask({}))?.status ?? 0)) continue;
      const answer = await ask({ Authorization: `Bearer ${String(token)}` });
      if (answer && answer.status >= 200 && answer.status <= 299) return true;
    }
    return false;
  };
  /** What following a link said about who it is, when asking for one said nothing. */
  let signInAnswer: unknown;
  const pages = routes.filter((r) => r.method === "GET" && !r.path.includes("{") && !/log-?out|sign-?out/i.test(r.path)).map((r) => r.path);
  const signInAs = async (who: Account, builtIn = false): Promise<{ auth: Found["auth"]; headers: Record<string, string> }> => {
    const byLink = (err: unknown): never => {
      throw link && err instanceof SignInError ? new ExploreError(err.message) : err;
    };
    const res = await during("Signing in as the test user", sendLogin(http, base, { type: "cookie", ...shared }, who, await guard(), copy.printed)).catch(byLink);
    if (res.status < 200 || res.status > 399) throw new ExploreError(`signing in with ${loginRoute} answered ${res.status} ${snippet(res.text)}`.trim());
    const tokenField = tokenFieldOf(res.json);
    const session = setCookies(res.headers).split("; ").filter((c) => c && !/^[^=]*(csrf|xsrf)/i.test(c));
    if (!tokenField && !session.length) throw new ExploreError(`${loginRoute} worked, but gave back no cookie or token to stay signed in with${whyUnread(res)}`);
    const byToken = tokenField ? { type: "token" as const, ...shared, token_field: tokenField, header: "Authorization", scheme: "Bearer" } : undefined;
    const auth: Found["auth"] = byToken && (!session.length || (await tokenIsBetter(readField(res.json, tokenField!)))) ? byToken : { type: "cookie", ...shared };
    return { auth, headers: await signIn(http, base, auth, { ...who, ...(builtIn ? { builtIn: true as const } : {}) }, { printed: copy.printed, reads: pages, answer: (json) => (signInAnswer ??= json) }).catch(byLink) };
  };

  const refused = (m: Tried) => m.status >= 400 && m.status <= 499 && m.status !== 429;
  const answered = (m: Made) => `${m.route} answered ${m.status} ${snippet(m.text)}`.trim();
  /** Said by SQLite, by Prisma and by most query builders, in the answer or only in the app's own output. */
  const checkTables = (m: Made) => {
    if (m.ok || m.status < 500 || !/no such table|table\b.{0,80}\bdoes(n't| not) exist|\bP2021\b/i.test(`${m.text}\n${copy.output()}`)) return;
    throw new ExploreError(`your app's database has no tables in the copy, so nobody can sign up. The copy starts with an empty database, and ${project.prepare ? `${project.prepare} didn't make them all` : "Sentinly didn't find what makes them"}. Put the command that does in ${project.folder === "." ? "" : `${project.folder}/`}package.json, as a script called db:migrate, and run ${ME} again`);
  };

  const inCode = readRoles([...project.sources.values()].join("\n"), true);
  const roleField = (info: RouteBody) => Object.entries(info.schema.properties ?? {}).find(([f]) => /^(role|account_?type|user_?type|type)$/i.test(f));
  const namesRoles = (field: ReturnType<typeof roleField>) => (field?.[1].enum ?? []).filter((r): r is string => typeof r === "string");
  /** An admin making an account says what kind it is. The plainest one comes first. */
  const plainFirst = (info: RouteBody): RouteBody => {
    const field = roleField(info);
    if (!field) return info;
    const staff = (r: string) => (STAFF_LIKE.test(r) ? 2 : MAYBE_STAFF.test(r) ? 1 : 0);
    const names = [...new Set([...namesRoles(field), ...inCode])].sort((a, b) => staff(a) - staff(b));
    const plain = names.length && staff(names[0]!) < 2 ? names : ["user", "member", ...names];
    return { ...info, schema: { ...info.schema, properties: { ...info.schema.properties, [field[0]]: { ...field[1], enum: plain } } } };
  };

  interface Admin {
    from: FirstAdmin;
    who: Account;
    builtIn?: true;
    headers: Record<string, string>;
  }
  let admin: Admin | undefined;
  let signedUp: Made | undefined;
  let signedIn: Awaited<ReturnType<typeof signInAs>> | undefined;
  /** The first account is there: does it make others, who can sign in? */
  const addsOthers = async (by: Omit<Admin, "headers">, routes: string[], problems: string[]): Promise<boolean> => {
    let headers: Record<string, string>;
    try {
      headers = (await signInAs(by.who, by.builtIn)).headers;
    } catch (err) {
      if (!(err instanceof ExploreError || err instanceof SignInError)) throw err;
      problems.push(err.message);
      return false;
    }
    for (const route of routes) {
      const made = await makeWith(route, plainFirst(infoOf(route)), headers);
      if (!made.ok) {
        problems.push(`making an account as the first admin with ${answered(made)}`);
        continue;
      }
      try {
        signedIn = await signInAs(made.who);
      } catch (err) {
        if (!(err instanceof ExploreError || err instanceof SignInError)) throw err;
        problems.push(`the account made with ${route} couldn't sign in: ${err.message}`);
        continue;
      }
      [admin, signedUp] = [{ ...by, headers }, made];
      return true;
    }
    return false;
  };

  const adds = people.add.map(key).slice(0, 4);
  const problems: string[] = [];
  let open: Made | undefined;
  if (signup) {
    open = await makeWith(key(signup), infoOf(key(signup)));
    checkTables(open);
  }
  if (open?.ok) {
    // Is it open to everybody, or only to whoever comes first?
    const others = [open.route, ...adds.filter((r) => r !== open!.route)];
    const other = account();
    const headers = await guard();
    const { route, body } = open;
    const second = await during("Signing another test user up", ask(route, other.email, () => http.request("POST", joinUrl(base, signup!.path), { headers, body: fillValue(body, { ...other }) })));
    if (refused(answerOf(second) as Tried)) await addsOthers({ from: { create: open.route, body: open.body }, who: open.who }, others, problems);
    signedUp ??= open;
  } else if (!open || refused(open)) {
    const ways: Array<() => Promise<boolean>> = [];
    if (given) ways.push(async () => {
      loginBody[name] = Object.values(given.settings).includes("{username}") ? "{username}" : "{email}";
      return addsOthers({ from: { settings: given.settings }, who: given.who }, adds, problems);
    });
    for (const r of people.setup) {
      ways.push(async () => {
        const made = await makeWith(key(r), infoOf(key(r)), undefined, true);
        checkTables(made);
        if (made.ok) return addsOthers({ from: { create: made.route, body: made.body }, who: made.who }, adds, problems);
        problems.push(`making the first account with ${answered(made)}`);
        return false;
      });
    }
    if (people.builtIn.length && adds.length) {
      for (const who of namesOfPeople(copy.databases()).slice(0, 4)) {
        for (const password of people.builtIn) {
          ways.push(async () => {
            loginBody[name] = who.includes("@") || MAIL_FIELD.test(name) ? "{email}" : "{username}";
            return addsOthers({ from: { built_in: { name: who, password } }, who: { email: who, username: who, password }, builtIn: true }, adds, problems);
          });
        }
      }
    }
    for (const way of ways) if (!signedUp) await way();
    // Nothing makes a first account, so this may be where everybody signs up.
    if (!open && !ways.length) {
      for (const route of adds) {
        if (signedUp) break;
        const made = await makeWith(route, infoOf(route));
        checkTables(made);
        if (made.ok) signedUp = made;
        else problems.push(`signing a test user up with ${answered(made)}`);
      }
    }
  }
  if (!signedUp) {
    if (open && open.status === 404 && d.under) {
      throw new ExploreError(`your routes are mounted at a path Sentinly can't read, ${d.under.text} (${d.under.where}), and signing a test user up with ${open.route} wasn't there under any path it tried. Write that path out in the code, like app.use("/api", …)`);
    }
    const said = [...(open ? [`signing a test user up with ${answered(open)}`] : []), ...problems];
    throw new (!open || [401, 403].includes(open.status) ? ClosedError : ExploreError)(said.slice(0, 3).join(", and ") || "nobody can sign up, and Sentinly found nothing that makes the first account");
  }
  const first = signedUp.who;
  const signupRoute = signedUp.route;
  const signupInfo = signedUp.info;
  const roleInBody = roleField(infoOf(signupRoute));
  let rolesInBody = namesRoles(roleInBody);
  const signupBody = { ...signedUp.body };
  log(admin ? `Made the first account, an admin, which made a test user with ${signupRoute}` : `Signed a test user up with ${signupRoute}`);

  // 4. Sign in as it.
  signInAnswer = undefined;
  const { auth, headers } = signedIn ?? (await signInAs(first));
  const idIn = (json: unknown) => (readId(json, "id", ["user", "account"]) === undefined ? idBeside(json, first) : undefined);
  const userIdField = idIn(signedUp.json) ?? (link ? idIn(signInAnswer) : undefined);
  let me = headers;
  log(link ? `Signed in with ${loginRoute}, and the link the app printed after ${key(link.send)}` : `Signed in with ${loginRoute}`);

  // 5. The kinds of user: named by the signup form, the database's role column, or what signup calls a new account.
  const databases = copy.databases();
  if (rolesInBody.length < 2 && databases.length && !canReadDatabases()) {
    const several = inCode.length > 1 ? inCode : rolesNamedIn(databases);
    if (several.length > 1) {
      throw new StopError(`Your app has several kinds of user (${several.join(", ")}), and to test each one Sentinly has to give it its role in the copy's database. That needs ${NEEDS_NODE}, and this is Node ${process.versions.node}`);
    }
  }
  const users = userTableOf(databases, first.email);
  // An admin can say what kind an account is, and only the database knows which kinds there are.
  const adminRole = admin && userTableOf(databases, admin.who.email)?.role;
  if (admin && roleInBody && rolesInBody.length < 2 && users?.role) {
    const taken = [users.role];
    for (const role of new Set<string | undefined>([adminRole, ...users.roles, ...inCode])) {
      if (!role || taken.includes(role)) continue;
      const who = account();
      const res = await during("Making another kind of user", http.request("POST", joinUrl(base, splitAction(signupRoute).path), { headers: admin.headers, body: fillValue({ ...signupBody, [roleInBody[0]]: role }, { ...who }) }));
      if (res.status >= 200 && res.status <= 299 && userTableOf(databases, who.email)?.role === role) taken.push(role);
    }
    if (taken.length > 1) rolesInBody = taken;
  }
  const wrapped = signedUp.json !== null && typeof signedUp.json === "object" && !Array.isArray(signedUp.json) ? Object.entries(signedUp.json).filter(([, v]) => v !== null && typeof v === "object" && !Array.isArray(v)).map(([k]) => k) : [];
  const clean = (r: string) => r.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^[^a-z]+/, "");
  const named = [...wrapped, ...(users ? [singular(users.table)] : [])].map(clean).find((w) => w && !/^(data|result|user|account|profile|session|response|me|token|tokens)$/.test(w));
  let roles: string[];
  let roleColumn: string | undefined;
  if (roleInBody && rolesInBody.length > 1) {
    roles = rolesInBody;
    signupBody[roleInBody[0]] = "{role}";
  } else if (users?.roleColumn && (users.roles.length > 1 || d.roles.length > 1 || (users.role && adminRole && adminRole !== users.role))) {
    // Or the two it has given out: the first admin's, and the one everybody that admin makes gets.
    roles = users.roles.length > 1 ? users.roles : d.roles.length > 1 ? d.roles : [users.role!, adminRole!];
    roleColumn = `${users.table}.${users.roleColumn}`;
  } else roles = [named ?? "user"];
  roles = [...new Set(roles)];
  if (roles.some((r) => !/^[a-z][a-z0-9_-]*$/.test(r))) {
    // Stored with capitals: sentinly.yml spells roles in lowercase, so they couldn't be written back as they are.
    roles = [named ?? "user"];
    roleColumn = undefined;
    if (roleInBody) signupBody[roleInBody[0]] = rolesInBody[0];
  }
  // What a new account already is, whatever Sentinly calls it: from the database, the signup's answer, or what was sent.
  const said = [signedUp.json, ...(signedUp.json !== null && typeof signedUp.json === "object" ? Object.values(signedUp.json) : [])].map((v) => (v !== null && typeof v === "object" ? (v as Record<string, unknown>).role : undefined)).find((v) => typeof v === "string") as string | undefined;
  const tested = new Set([...roles, users?.role ?? said ?? "", ...(roleInBody && signupBody[roleInBody[0]] !== "{role}" ? [String(signupBody[roleInBody[0]])] : [])].map((r) => r.toLowerCase()));
  const otherRoles = [...new Set([...rolesInBody, ...(users?.roles ?? []), ...inCode])].filter((r) => !tested.has(r.toLowerCase()));
  if (admin && !roles.some((r) => STAFF_LIKE.test(r)) && !otherRoles.some((r) => STAFF_LIKE.test(r))) otherRoles.push("admin");

  // 6. Records each user makes, and a body that makes one.
  const found: Found = { prefix, auth, signup: { route: signupRoute, body: signupBody }, roles, otherRoles, ...(admin ? { firstAdmin: admin.from } : {}), ...(userIdField ? { userIdField } : {}), resources: {}, extra: [], bodies: {}, unsure: [], ...(roleColumn ? { roleColumn } : {}), ...(ready ? { ready } : {}) };
  const own = new Map<string, Array<string | number>>();
  // Who may make accounts is worth testing, when it isn't everybody.
  const used = new Set<string>([loginRoute, ...(admin ? [] : [signupRoute]), ...(link ? [key(link.send)] : []), ...(csrf?.from ? [csrf.from] : [])]);
  const someone = { email: `sentinly-{unique}@${TEST_EMAIL_DOMAIN}`, username: "sn{unique}", password: STRONG, role: String(signedUp.body[roleInBody?.[0] ?? ""] ?? "user") };
  const accountBody = fillValue(signupBody, someone) as Record<string, unknown>;
  const newAccount = new Map<string, Record<string, unknown>>();
  if (admin) {
    newAccount.set(signupRoute, accountBody);
    if ("create" in admin.from && admin.from.create !== signupRoute) newAccount.set(admin.from.create, fillValue(admin.from.body, someone) as Record<string, unknown>);
    if (open && !newAccount.has(open.route)) newAccount.set(open.route, fillValue(open.body, someone) as Record<string, unknown>);
  }
  const marker = `sn-mark-explore-${randomBytes(3).toString("hex")}`;
  /** A route that ends without an answer doesn't end the rest, unless it took the app with it. */
  const unlessGone = async (route: string, work: Promise<Tried & { ok: boolean }>): Promise<(Tried & { ok: boolean }) | undefined> => {
    try {
      return await during(`Working out what ${route} expects`, work);
    } catch (err) {
      if (!(err instanceof RequestError) || err.down) throw err;
      log(err.message);
      return undefined;
    }
  };
  const send = async (method: string, path: string, body: unknown, headers = me) =>
    answerOf(await http.request(method, joinUrl(base, path), { headers, ...(body === undefined ? {} : { body: fillValue(body, { marker }) }) }));
  /** Drop what a test must not set by itself: whose record it is, and roles. The extra fields pass tries those. */
  const safe = (schema: Schema): Schema => {
    const all = Object.entries(schema.properties ?? {});
    const kept = all.filter(([f]) => !PRIVILEGE.test(f));
    if (!kept.length) return schema;
    return { ...schema, properties: Object.fromEntries(kept), ...(schema.required ? { required: schema.required.filter((f) => kept.some(([k]) => k === f)) } : {}) };
  };
  const withMarker = (info: RouteBody | undefined) => {
    const schema = safe(info?.schema ?? ({ type: "object", properties: {} } as Schema));
    const at = markerField(schema, info?.from === "handler");
    return { schema, fixed: at ? { [at]: "{marker}" } : {} };
  };

  const types = recordTypes(routes);
  const makers = new Map<string, Record<string, string>>();
  for (const type of types) {
    const route = key(type.create);
    const info = bodies.get(route);
    const { schema, fixed } = withMarker(info);
    const parentIds = type.parent ? own.get(type.parent) : [];
    if (!parentIds) continue;
    const params = [...type.create.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
    const at = fillPath(type.create.path, Object.fromEntries(params.map((p, i) => [p, parentIds[parentIds.length - params.length + i]])));
    const makes = (by: Record<string, string>) => {
      const body = newAccount.get(route);
      return unlessGone(route, body ? send("POST", at, body, by).then((a) => ({ ...a, body, ok: a.status >= 200 && a.status <= 299 })) : workOut(schema, fixed, info?.from !== "schema", (b) => send("POST", at, b, by)));
    };
    let by = type.parent ? (makers.get(type.parent) ?? me) : me;
    let made = await makes(by);
    // Something only the admin makes, for everybody else to be kept from.
    if (admin && made && !made.ok && [401, 403].includes(made.status)) made = await makes((by = admin.headers));
    if (!made?.ok) continue;
    makers.set(type.name, by);
    const thing = thingOf(type.create.path);
    let id = readId(made.json, "id", [thing, singular(thing)]);
    let idField: string | undefined;
    if (id === undefined && made.json !== null && typeof made.json === "object") {
      // Its own name for it: jobId, job_id, _id, uuid, maybe one level down.
      const top = made.json as Record<string, unknown>;
      const paths = [...Object.keys(top), ...Object.entries(top).filter(([, v]) => v !== null && typeof v === "object" && !Array.isArray(v)).flatMap(([k, v]) => Object.keys(v as object).map((x) => `${k}.${x}`))];
      const one = singular(thing).toLowerCase();
      idField = paths.find((p) => new RegExp(`(^|\\.)(${one}_?id|_id|uuid|(insert|inserted|created|new)_?id)$`, "i").test(p));
      const v = idField ? readField(made.json, idField) : undefined;
      if (typeof v === "string" || typeof v === "number") id = v;
    }
    if (id === undefined) {
      if (made.tooDeep) log(`${route} made something, but its answer is ${sayDepth(made.tooDeep)}. So there's no id to try the rest of its routes with`);
      continue;
    }
    own.set(type.name, [...parentIds, id]);
    used.add(route);
    found.resources[type.name] = {
      ...(type.parent ? { parent: type.parent } : {}),
      create: route,
      body: made.body,
      ...(idField ? { id_field: idField } : {}),
      routes: type.routes.map(key),
    };
    for (const r of type.routes) used.add(key(r));
  }
  log(`Records it can make: ${Object.keys(found.resources).join(", ") || "none"}`);

  // 7. What every other write expects. Each on an account of its own, since one may change or close it.
  for (const r of routes) {
    const route = key(r);
    if (!["POST", "PUT", "PATCH"].includes(r.method) || SIGN.test(r.path) || route === loginRoute || route === signupRoute) continue;
    if (newAccount.has(route)) continue;
    if (Object.values(found.resources).some((x) => x.create === route)) continue;
    const type = types.find((t) => found.resources[t.name] && t.routes.includes(r));
    const info = bodies.get(route);
    if (!info && r.method === "POST") continue;
    const { schema, fixed } = withMarker(info);
    let path = r.path;
    if (r.path.includes("{")) {
      if (!type) {
        if (info) found.bodies[route] = (await workOut(schema, fixed, info.from !== "schema", async () => ({ status: 200, text: "", json: undefined }))).body;
        else found.unsure.push(route);
        continue;
      }
      const ids = own.get(type.name)!;
      const params = [...r.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
      path = fillPath(r.path, Object.fromEntries(params.map((p, i) => [p, ids[ids.length - params.length + i]])));
    } else {
      const fresh = account();
      const by = admin?.headers ?? (await guard());
      const up = await ask(signupRoute, fresh.email, () => http.request("POST", joinUrl(base, splitAction(signupRoute).path), { headers: by, body: fillValue(signupBody, { ...fresh, role: roles[0]! }) }));
      if (up.status >= 200 && up.status <= 299) me = await signIn(http, base, auth, fresh, { printed: copy.printed, reads: pages }).catch(() => me);
    }
    const headers = me;
    let last: Record<string, unknown> = {};
    const got = await unlessGone(route, workOut(schema, fixed, info?.from !== "schema", (body) => send(r.method, path, (last = body), r.path.includes("{") ? (makers.get(type?.name ?? "") ?? headers) : headers)));
    if (!got) {
      // The run says what became of it, with what it was sent here.
      if (Object.keys(last).length) found.bodies[route] = last;
    } else if (got.ok || ![400, 415, 422].includes(got.status)) {
      // With no fields in its code, an edit the app takes with nothing in it is tried that way: PATCH /ping.
      if (Object.keys(got.body).length || (got.ok && !info && r.method !== "POST" && !r.path.includes("{"))) found.bodies[route] = got.body;
    } else if (/pass(word|code)/i.test(r.path) && info) found.bodies[route] = got.body;
    else found.unsure.push(route);
  }

  for (const [route, body] of newAccount) if (!Object.values(found.resources).some((x) => x.create === route)) found.bodies[route] = body;

  for (const r of routes) {
    const route = key(r);
    if (!used.has(route) && r.path !== ready && !found.unsure.includes(route) && (!(route in found.bodies) || newAccount.has(route)) && !Object.values(found.resources).some((x) => x.routes.includes(route))) found.extra.push(route);
  }
  return found;
}

/** The whole config, with nothing left to fill in. */
export function configFrom(project: ApiProject, start: { command: string; standIn: boolean }, found: Found, roles: Decision[]): Record<string, unknown> {
  return {
    version: 1,
    app: { url: `${new URL(project.detected.url).origin}${found.prefix}`, ...(found.ready ? { ready: found.ready } : {}) },
    start: { command: start.command, folder: project.folder, ...(project.prepare ? { prepare: project.prepare } : {}), ...(Object.keys(project.limits).length ? { env: project.limits } : {}), ...(start.standIn ? { settings: "stand-in" } : {}) },
    framework: "none",
    actions: {
      ...(found.extra.length ? { extra: found.extra } : {}),
      ...(found.ready ? { ignore: [`GET ${found.ready}`] } : {}),
      ...(Object.keys(found.bodies).length ? { bodies: found.bodies } : {}),
      ...(found.unsure.length ? { unsure: found.unsure } : {}),
    },
    ...(Object.keys(found.resources).length ? { resources: found.resources } : {}),
    auth: found.auth,
    accounts: { method: "signup", signup: found.signup.route, signup_body: found.signup.body, ...(found.firstAdmin ? { first_admin: found.firstAdmin } : {}), ...(found.userIdField ? { user_id_field: found.userIdField } : {}), ...(found.roleColumn ? { role_column: found.roleColumn } : {}) },
    roles: found.roles,
    ...(found.otherRoles.length ? { roles_not_tried: found.otherRoles } : {}),
    can_access_others: roles.filter((r) => r.decided).map((r) => r.about),
    // Filled in once the run shows what works without signing in.
    assumptions: { ...(roles.length ? { roles: Object.fromEntries(roles.map((r) => [r.about, { allowed: r.decided, confidence: r.confidence, reason: r.reason, by: r.by }])) } : {}) },
  } satisfies Record<string, unknown> as Record<string, unknown> & Partial<Config>;
}
