// Working out how to test an app by using a throwaway copy of it: where its API is, how to
// sign up and in, which kinds of user there are, what records they own, and what each form
// sends. Everything here talks only to the copy, which is deleted right after.
import { randomBytes } from "node:crypto";
import type { Schema } from "../actions/types.js";
import { csrfHeaders, fetchCsrf, setCookies, type CsrfConfig } from "../auth/csrf.js";
import { signIn } from "../auth/signin.js";
import { fillPath, fillValue, readField, readId, splitAction } from "../auth/template.js";
import { TEST_EMAIL_DOMAIN, usernameOf } from "../auth/test-email.js";
import { guessResources, isHealth, nameApart, readRoles, thingOf, type Route } from "../commands/init.js";
import type { Decision } from "../config/assumptions.js";
import type { AuthConfig, Config } from "../config/schema.js";
import { during, HttpClient, joinUrl, RequestError, sayDepth, whyUnread, type HttpResponse } from "../http.js";
import { rememberSecret, snippet } from "../secrets.js";
import type { RouteBody } from "./bodies.js";
import type { Copy } from "./copy.js";
import { canReadDatabases, NEEDS_NODE, rolesNamedIn, userTableOf } from "./database.js";
import type { ApiProject } from "./project.js";
import type { HiddenRoute } from "./routes.js";
import { markerField, workOut, type Tried } from "./values.js";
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
export function needsSignIn(d: ApiProject["detected"]): asserts d is ApiProject["detected"] & Required<Pick<ApiProject["detected"], "login" | "signup">> {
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
  if (!d.signup) unread("sign-up", /sign-?up|register/i);
  if (!d.login) throw new ExploreError("no sign-in route was found in the code (like POST /login)");
  if (!d.signup) throw new ExploreError("no sign-up route was found in the code (like POST /signup), so there's no way to make test users");
}

export async function explore(copy: Copy, project: ApiProject, bodies: Map<string, RouteBody>, log: (line: string) => void): Promise<Found> {
  const http = new HttpClient();
  const d = project.detected;
  const routes = d.routes;

  // 1. Where the API is: the path under which its own plain reads are found.
  const reads = routes.filter((r) => r.method === "GET" && !r.path.includes("{") && !/log-?out|sign-?out/i.test(r.path)).slice(0, 12);
  let prefix = d.prefix ?? "";
  let most = -1;
  for (const p of d.fullPaths ? [""] : new Set([d.prefix ?? "", "", "/api", "/api/v1", "/v1"])) {
    let found = 0;
    for (const r of reads) {
      const res = await http.request("GET", joinUrl(copy.origin, p + r.path)).catch(() => undefined);
      if (res && res.status !== 404) found++;
    }
    if (found > most) [prefix, most] = [p, found];
  }
  const base = `${copy.origin}${prefix}`;
  const ready = reads.find((r) => isHealth(r, Boolean(d.fullPaths)))?.path;
  if (d.under && most > 0) log(`Your routes are mounted at ${d.under.text} (${d.under.where}), which Sentinly can't read. It found them under ${prefix || "/"} by trying`);

  needsSignIn(d);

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
  const guard = async (): Promise<Record<string, string>> => (csrf ? csrfHeaders(csrf, await fetchCsrf(http, base, csrf)) : {});
  const answerOf = (res: HttpResponse) => ({ status: res.status, text: res.text, json: res.json, ...(res.tooDeep ? { tooDeep: res.tooDeep } : {}) });

  // 3. Sign up. The values are placeholders, so each account gets its own.
  let n = 0;
  const account = () => {
    const email = `sentinly-explore-${++n}-${randomBytes(4).toString("hex")}@${TEST_EMAIL_DOMAIN}`;
    // Random, with a capital, digits and a sign, for apps that want them.
    const random = ["Sentinly", randomBytes(8).toString("hex"), "1a"].join("-");
    rememberSecret(random);
    return { email, username: usernameOf(email), password: random };
  };
  const credentials = (schema: Schema): Record<string, unknown> => {
    const names = Object.keys(schema.properties ?? {});
    const fixed: Record<string, unknown> = {};
    const email = names.find((f) => /^(e-?mail|email_?address)$/i.test(f)) ?? names.find((f) => /^(user_?name|login|identifier)$/i.test(f)) ?? "email";
    fixed[email] = "{email}";
    for (const f of names) if (/pass(word|code|phrase)?/i.test(f)) fixed[f] = "{password}";
    if (!Object.values(fixed).includes("{password}")) fixed.password = "{password}";
    return fixed;
  };
  const signupRoute = key(d.signup);
  const signupInfo = bodies.get(signupRoute) ?? { from: "handler" as const, schema: { type: "object", properties: Object.fromEntries((d.signupFields ?? ["email", "password"]).map((f) => [f, { type: "string" }])) } as Schema };
  const roleInBody = Object.entries(signupInfo.schema.properties ?? {}).find(([f]) => /^(role|account_?type|user_?type|type)$/i.test(f));
  const rolesInBody = (roleInBody?.[1].enum ?? []).filter((r): r is string => typeof r === "string");
  let first = account();
  const loginRoute = key(d.login);
  const loginSchema = bodies.get(loginRoute)?.schema ?? ({ type: "object", properties: { email: { type: "string" }, password: { type: "string" } } } as Schema);
  const loginBody = credentials(loginSchema);
  const signUp = (also: Record<string, unknown> = {}) =>
    workOut(signupInfo.schema, { ...credentials(signupInfo.schema), ...also }, signupInfo.from === "handler", async (body) => {
      first = account();
      return answerOf(await during("Signing a test user up", http.request("POST", joinUrl(base, d.signup!.path), { headers: await guard(), body: fillValue(body, first) })));
    });
  // Signing in is by one name. An app that calls it a username may want a short one, and take an email beside it.
  const name = Object.keys(loginBody).find((f) => loginBody[f] === "{email}")!;
  const signsUpWith = credentials(signupInfo.schema);
  const beside = name in (signupInfo.schema.properties ?? {}) && !(name in signsUpWith);
  let signedUp = await signUp(beside ? { [name]: "{username}" } : {});
  if (beside) loginBody[name] = "{username}";
  if (!signedUp.ok && signedUp.status < 500 && (beside || (signsUpWith[name] === "{email}" && !/mail/i.test(name)))) {
    const other = beside ? "{email}" : "{username}";
    const again = await signUp({ [name]: other });
    if (again.ok) [signedUp, loginBody[name]] = [again, other];
  }
  // Said by SQLite, by Prisma and by most query builders, in the answer or only in the app's own output.
  if (!signedUp.ok && signedUp.status >= 500 && /no such table|table\b.{0,80}\bdoes(n't| not) exist|\bP2021\b/i.test(`${signedUp.text}\n${copy.output()}`)) {
    throw new ExploreError(`your app's database has no tables in the copy, so nobody can sign up. The copy starts with an empty database, and ${project.prepare ? `${project.prepare} didn't make them all` : "Sentinly didn't find what makes them"}. Put the command that does in ${project.folder === "." ? "" : `${project.folder}/`}package.json, as a script called db:migrate, and run ${ME} again`);
  }
  if (!signedUp.ok && signedUp.status === 404 && d.under) {
    throw new ExploreError(`your routes are mounted at a path Sentinly can't read, ${d.under.text} (${d.under.where}), and signing a test user up with ${signupRoute} wasn't there under any path it tried. Write that path out in the code, like app.use("/api", …)`);
  }
  if (!signedUp.ok) throw new ExploreError(`signing a test user up with ${signupRoute} answered ${signedUp.status} ${snippet(signedUp.text)}`.trim());
  const signupBody = { ...signedUp.body };
  log(`Signed a test user up with ${signupRoute}`);

  // 4. Sign in as it.
  const res = await during("Signing in as the test user", http.request("POST", joinUrl(base, d.login.path), { headers: await guard(), body: fillValue(loginBody, first) }));
  if (res.status < 200 || res.status > 399) throw new ExploreError(`signing in with ${loginRoute} answered ${res.status} ${snippet(res.text)}`.trim());
  const tokenField = tokenFieldOf(res.json);
  const session = setCookies(res.headers).split("; ").filter((c) => c && !/^[^=]*(csrf|xsrf)/i.test(c));
  if (!tokenField && !session.length) throw new ExploreError(`${loginRoute} worked, but gave back no cookie or token to stay signed in with${whyUnread(res)}`);
  const shared = { login: loginRoute, body: loginBody, encoding: "json" as const, ...(csrf ? { csrf } : {}) };
  const auth: Found["auth"] = session.length || !tokenField ? { type: "cookie", ...shared } : { type: "token", ...shared, token_field: tokenField, header: "Authorization", scheme: "Bearer" };
  let me = await signIn(http, base, auth, first);
  log(`Signed in with ${loginRoute}`);

  // 5. The kinds of user: named by the signup form, the database's role column, or what signup calls a new account.
  const databases = copy.databases();
  const inCode = readRoles([...project.sources.values()].join("\n"), true);
  if (rolesInBody.length < 2 && databases.length && !canReadDatabases()) {
    const several = inCode.length > 1 ? inCode : rolesNamedIn(databases);
    if (several.length > 1) {
      throw new StopError(`Your app has several kinds of user (${several.join(", ")}), and to test each one Sentinly has to give it its role in the copy's database. That needs ${NEEDS_NODE}, and this is Node ${process.versions.node}`);
    }
  }
  const users = userTableOf(databases, first.email);
  const wrapped = signedUp.json !== null && typeof signedUp.json === "object" && !Array.isArray(signedUp.json) ? Object.entries(signedUp.json).filter(([, v]) => v !== null && typeof v === "object" && !Array.isArray(v)).map(([k]) => k) : [];
  const clean = (r: string) => r.toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^[^a-z]+/, "");
  const named = [...wrapped, ...(users ? [singular(users.table)] : [])].map(clean).find((w) => w && !/^(data|result|user|account|profile|session|response|me|token|tokens)$/.test(w));
  let roles: string[];
  let roleColumn: string | undefined;
  if (roleInBody && rolesInBody.length > 1) {
    roles = rolesInBody;
    signupBody[roleInBody[0]] = "{role}";
  } else if (users?.roleColumn && (users.roles.length > 1 || d.roles.length > 1)) {
    roles = users.roles.length > 1 ? users.roles : d.roles;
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

  // 6. Records each user makes, and a body that makes one.
  const found: Found = { prefix, auth, signup: { route: signupRoute, body: signupBody }, roles, otherRoles, resources: {}, extra: [], bodies: {}, unsure: [], ...(roleColumn ? { roleColumn } : {}), ...(ready ? { ready } : {}) };
  const own = new Map<string, Array<string | number>>();
  const used = new Set<string>([loginRoute, signupRoute, ...(csrf ? [csrf.from] : [])]);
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
  for (const type of types) {
    const route = key(type.create);
    const info = bodies.get(route);
    const { schema, fixed } = withMarker(info);
    const parentIds = type.parent ? own.get(type.parent) : [];
    if (!parentIds) continue;
    const params = [...type.create.path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
    const at = fillPath(type.create.path, Object.fromEntries(params.map((p, i) => [p, parentIds[parentIds.length - params.length + i]])));
    const made = await unlessGone(route, workOut(schema, fixed, info?.from !== "schema", (body) => send("POST", at, body)));
    if (!made?.ok) continue;
    const thing = thingOf(type.create.path);
    let id = readId(made.json, "id", [thing, singular(thing)]);
    let idField: string | undefined;
    if (id === undefined && made.json !== null && typeof made.json === "object") {
      // Its own name for it: jobId, job_id, _id, uuid, maybe one level down.
      const top = made.json as Record<string, unknown>;
      const paths = [...Object.keys(top), ...Object.entries(top).filter(([, v]) => v !== null && typeof v === "object" && !Array.isArray(v)).flatMap(([k, v]) => Object.keys(v as object).map((x) => `${k}.${x}`))];
      const one = singular(thing).toLowerCase();
      idField = paths.find((p) => new RegExp(`(^|\\.)(${one}_?id|_id|uuid)$`, "i").test(p));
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

  const ownerHeaders = me;

  // 7. What every other write expects. Each on an account of its own, since one may change or close it.
  for (const r of routes) {
    const route = key(r);
    if (!["POST", "PUT", "PATCH"].includes(r.method) || SIGN.test(r.path) || route === loginRoute || route === signupRoute) continue;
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
      const up = await http.request("POST", joinUrl(base, d.signup.path), { headers: await guard(), body: fillValue(signupBody, { ...fresh, role: roles[0]! }) });
      if (up.status >= 200 && up.status <= 299) me = await signIn(http, base, auth, fresh).catch(() => me);
    }
    const headers = me;
    let last: Record<string, unknown> = {};
    const got = await unlessGone(route, workOut(schema, fixed, info?.from !== "schema", (body) => send(r.method, path, (last = body), r.path.includes("{") ? ownerHeaders : headers)));
    if (!got) {
      // The run says what became of it, with what it was sent here.
      if (Object.keys(last).length) found.bodies[route] = last;
    } else if (got.ok || ![400, 415, 422].includes(got.status)) {
      if (Object.keys(got.body).length) found.bodies[route] = got.body;
    } else if (/pass(word|code)/i.test(r.path) && info) found.bodies[route] = got.body;
    else found.unsure.push(route);
  }

  for (const r of routes) {
    const route = key(r);
    if (!used.has(route) && r.path !== ready && !found.unsure.includes(route) && !(route in found.bodies) && !Object.values(found.resources).some((x) => x.routes.includes(route))) found.extra.push(route);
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
    accounts: { method: "signup", signup: found.signup.route, signup_body: found.signup.body, ...(found.roleColumn ? { role_column: found.roleColumn } : {}) },
    roles: found.roles,
    ...(found.otherRoles.length ? { roles_not_tried: found.otherRoles } : {}),
    can_access_others: roles.filter((r) => r.decided).map((r) => r.about),
    // Filled in once the run shows what works without signing in.
    assumptions: { ...(roles.length ? { roles: Object.fromEntries(roles.map((r) => [r.about, { allowed: r.decided, confidence: r.confidence, reason: r.reason, by: r.by }])) } : {}) },
  } satisfies Record<string, unknown> as Record<string, unknown> & Partial<Config>;
}
