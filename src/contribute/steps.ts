// How somebody else sees a finding happen: commands for a terminal, from a fresh copy of the project
// to the answer that shows it. Made from what the run did, so they do the same. What can't be put in
// commands is said in words instead, and never left out in silence.
import { parse } from "yaml";
import { asPlaceholders } from "../actions/sample-date.js";
import { readId, splitAction } from "../auth/template.js";
import type { Config } from "../config/schema.js";
import { STEPS_ROOT, type Doc, type Shown } from "../firebase/backend.js";
import type { LockEntry } from "../lock/entries.js";
import { article, partsOf } from "../report/hints.js";
import type { RunResult } from "../run/engine.js";
import type { Try } from "../run/results.js";
import { block } from "./markdown.js";

export interface StepLine {
  /** In words. */
  say: string;
  /** Commands, for the same terminal as the ones before it. */
  code?: string;
  /** It gets the app going, which everybody does their own way. */
  start?: true;
}

export interface Steps {
  lines: StepLine[];
  /** The commands do all of it. */
  whole: boolean;
}

export interface StepsInput {
  config: string;
  result: RunResult;
  entry: LockEntry;
  found: Try | undefined;
  /** What installs its packages, like "npm ci". */
  install: string[];
}

const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
/** A shell variable, or a command whose output is wanted. Made here, never from what's in the app. */
type Filled = { name: string } | { run: string };
/** Text that means itself to a shell, inside double quotes. */
const PLAIN = /^[\w./:@%+=,?&~ -]*$/;

/**
 * One word of a command. Everything that comes from the app or the run goes through here or `quote`: its
 * addresses, header names and methods are somebody else's text, and are never read as part of a command.
 */
export function word(...parts: Array<string | Filled>): string {
  // Nothing sends these on purpose, and a terminal can take them for keys.
  const all = parts.map((p) => (typeof p === "string" ? p.replace(/[\x00-\x1f\x7f-\x9f]/g, "") : p)).filter((p) => p !== "");
  if (all.length < 2 && typeof (all[0] ?? "") === "string") return /^[\w./:@%+=,-]+$/.test(String(all[0] ?? "")) ? String(all[0]) : quote(String(all[0] ?? ""));
  if (all.every((p) => typeof p !== "string" || PLAIN.test(p))) {
    return `"${all.map((p, i) => (typeof p === "string" ? p : "run" in p ? `$(${p.run})` : /^\w/.test(String(all[i + 1] ?? "")) && typeof all[i + 1] === "string" ? `\${${p.name}}` : `$${p.name}`)).join("")}"`;
  }
  return all.map((p) => (typeof p === "string" ? quote(p) : "run" in p ? `"$(${p.run})"` : `"$${p.name}"`)).join("");
}
const MARK = /sn-mark-[\w]+?-(anonymous|[a-z][a-z0-9_]*?-\d)(?:-org-?\d)?(?:-w\d+)?(?![\w-])/gi;
const TEST_EMAIL = /sentinly-([a-z][a-z0-9_]*)-(\d)-[\w]+@example\.com/gi;

/** Sentinly's own marks and addresses, as something a person would type. */
export const readable = (text: string): string =>
  text.replace(MARK, (_, who: string) => (who === "anonymous" ? "hello" : `hello from ${who.replace(/_/g, " ").replace(/-(\d)$/, " $1")}`)).replace(TEST_EMAIL, (_, role: string, n: string) => `${role.replace(/_/g, "-")}${n}@example.com`).replace(/\bsn[0-9a-f]{10}\b/g, "their-username");

/** Fields whose values nobody else needs, not even from a throwaway account. */
const CLOSED = /^(password|passwd|pass|pwd|token|access_?token|refresh_?token|id_?token|session(_?id)?|secret|api_?key|salt|hash|(password|token)_?hash|hashed_?password|jwt|csrf\w*)$/i;
export function withoutValues(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(withoutValues);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, CLOSED.test(k) && x !== null && typeof x !== "object" ? "[hidden]" : withoutValues(x)]));
  return v;
}
const JWT = /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g;

/** An answer as it goes in a report: tidy, short, and with nothing in it that opens anything. */
export function shownAnswer(answer: string | undefined, most = 1200): string {
  if (!answer?.trim()) return "";
  let text = answer;
  try {
    text = JSON.stringify(withoutValues(JSON.parse(answer)), null, 2);
  } catch {
    // Cut off, or never JSON.
    text = text.replace(/("(?:[\w-]*(?:password|token|secret|salt|hash|api_?key)[\w-]*)"\s*:\s*)"(?:[^"\\]|\\.)*("|$)/gi, '$1"[hidden]"');
  }
  text = readable(text).replace(JWT, "[hidden]").trim();
  return text.length > most ? `${text.slice(0, most).trimEnd()}\n... (cut)` : text;
}

const shellName = (label: string) => label.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "").replace(/^(\d)/, "_$1");
/** .data["user-id"], from JSON. */
const access = (path: string[]) => path.map((k) => (/^[A-Za-z_$][\w$]*$/.test(k) ? `.${k}` : /^\d+$/.test(k) ? `[${k}]` : `[${JSON.stringify(k)}]`)).join("");
const pick = (path: string[]) => `node -pe ${quote(`JSON.parse(require("fs").readFileSync(0))${access(path)}`)}`;

/** Where in an answer its id is, the way a run finds it. */
export function idPath(answer: string | undefined, field: string, names: string[]): string[] {
  let json: unknown;
  try {
    json = JSON.parse(answer ?? "");
  } catch {
    return field.split(".");
  }
  const id = readId(json, field, names);
  const direct = field.split(".").reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined), json);
  if (id === undefined || direct === id) return field.split(".");
  const under = Object.entries(json as Record<string, unknown>).find(([, v]) => v && typeof v === "object" && (v as Record<string, unknown>)[field] === id);
  return under ? [under[0], field] : field.split(".");
}

/** A body with shell variables in it, quoted for a terminal. */
function dataOf(body: unknown, ids: Map<string, string>): string {
  const spots: string[] = [];
  const swap = (v: unknown): unknown => {
    if ((typeof v === "string" || typeof v === "number") && ids.has(String(v))) {
      spots.push(`${typeof v === "number" ? "" : '"'}'"$${ids.get(String(v))}"'${typeof v === "number" ? "" : '"'}`);
      return `@@${spots.length - 1}@@`;
    }
    if (typeof v === "string") return readable(v);
    if (Array.isArray(v)) return v.map(swap);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x)]));
    return v;
  };
  return quote(JSON.stringify(swap(body))).replace(/"@@(\d+)@@"/g, (_, i: string) => spots[Number(i)]!);
}

/** Text beside text, as one. */
const join = (parts: Array<string | Filled>): Array<string | Filled> =>
  parts.reduce<Array<string | Filled>>((all, p) => (typeof p === "string" && typeof all.at(-1) === "string" ? [...all.slice(0, -1), `${all.at(-1) as string}${p}`] : [...all, p]), []);

const PASSWORD = "Example-pass-1";
/** Sentinly ran it all in Docker. Whoever follows the steps doesn't. */
const RUNS_ITS_CODE = "runs the project's own code on your computer, outside Docker. Only do that if you trust it.";

/** A finding in an API. */
export function apiSteps({ config: text, result, entry, found, install }: StepsInput): Steps {
  const config = parse(text) as Config;
  const lines: StepLine[] = [];
  let whole = true;
  const words = (say: string) => {
    whole = false;
    lines.push({ say });
  };
  const url = (config.app?.url ?? "http://localhost:3000").replace(/\/+$/, "");
  const cd = config.start?.folder && config.start.folder !== "." ? [`cd ${/^[\w./-]+$/.test(config.start.folder) ? config.start.folder : quote(config.start.folder)}`] : [];
  lines.push({
    say: `Start the app, with an empty database${config.start?.settings === "stand-in" ? " and any values for the settings it asks for" : ""}. Here it's at ${url}. ${install.length ? "Installing the packages and starting the app" : "Starting the app"} ${RUNS_ITS_CODE}`,
    code: [...install, ...cd, ...(config.start?.prepare ? [config.start.prepare] : []), config.start?.command ?? "npm start"].join("\n"),
    start: true,
  });
  if (!found) {
    words(`Send ${entry.action} as ${entry.role === "anonymous" ? "someone signed out" : entry.role.replace(/_/g, " ")}.`);
    return { lines, whole };
  }

  const { auth, accounts } = config;
  const label = (who: string) => who.replace(/_/g, " ");
  const caller = found.role === "anonymous" || found.caller === "signed out" ? undefined : found.caller.replace(/ \(.*\)$/, "");
  const known = new Map(result.accounts.map((a) => [a.label, a]));
  const plainKind = accounts?.method === "signup" && (auth?.type === "token" || auth?.type === "cookie") && !("csrf" in auth && auth.csrf) && !accounts.first_admin && !auth.link;

  // ---------- which records and people it's about ----------
  const ids = new Map<string, string>();
  const made: Array<{ name: string; owner: string; resource: string; parents: Array<string | number> }> = [];
  const people = new Set<string>();
  const accountIds = new Set<string>();
  const names = new Set<string>();
  const template = splitAction(found.action).path.split("?")[0]!.split("/");
  const sentPath = found.request.path.split("?")[0]!.split("/");
  let lost = false;
  const record = (id: string, near: string, last: boolean): void => {
    if (ids.has(id)) return;
    const all = result.records.filter((r) => String(r.id) === id);
    const has = (r: string) => config.resources?.[r] && [config.resources[r].create, ...(config.resources[r].routes ?? []), ...(config.resources[r].destructive ?? [])].includes(found.action as never);
    const like = (r: string) => near.toLowerCase().replace(/[-_]/g, "").startsWith(r.toLowerCase().replace(/[-_]/g, "").replace(/s$/, ""));
    const rec = (last ? all.find((r) => has(r.resource) && (!found.targetOwner || r.owner === found.targetOwner)) : undefined) ?? all.find((r) => like(r.resource)) ?? all.find((r) => has(r.resource)) ?? (all.length === 1 ? all[0] : undefined);
    const account = rec ? undefined : result.accounts.find((a) => a.userId !== undefined && String(a.userId) === id);
    if (account) {
      people.add(account.label);
      accountIds.add(account.label);
      ids.set(id, `${shellName(account.label)}_ID`);
      return;
    }
    if (!rec || rec.owner === "signed out" || !config.resources?.[rec.resource]) {
      lost = true;
      return;
    }
    const base = shellName(`${partsOf(`GET /${rec.resource}/{id}`).noun} of ${rec.owner}`);
    let name = base;
    for (let n = 2; names.has(name); n++) name = `${base}_${n}`;
    names.add(name);
    // What it's under has to be there first.
    let up = config.resources[rec.resource]!.parent;
    for (const parent of [...rec.parentIds].reverse()) {
      if (up) record(String(parent), up, false);
      up = up && config.resources[up]?.parent;
    }
    people.add(rec.owner);
    ids.set(id, name);
    made.push({ name, owner: rec.owner, resource: rec.resource, parents: rec.parentIds });
  };
  const params = template.map((s, i) => (/^\{.*\}$/.test(s) ? i : -1)).filter((i) => i >= 0);
  for (const i of params) record(decodeURIComponent(sentPath[i] ?? ""), template[i - 1] ?? "", i === params.at(-1));
  if (caller) people.add(caller);

  // Somebody the sign-up form can't make.
  const base = accounts?.method === "signup" ? (accounts.signup_role ?? config.roles?.[0]) : undefined;
  const raised = [...people].filter((p) => known.get(p)?.role !== base && !(accounts?.method === "signup" && (JSON.stringify(accounts.signup_body).includes('"{role}"') || accounts.role_bodies?.[known.get(p)?.role ?? ""])));
  const inWords = !plainKind || lost || raised.length > 0 || found.role === "broken_token" || /^(file_link|param_swap)$/.test(entry.pass) || [...people].some((p) => !known.has(p) || known.get(p)!.keyOf || known.get(p)!.tenant === 2);

  const request = found.request;
  const asSent = `${request.method} ${readable(request.path)}`;
  if (inWords) {
    const link = auth && "link" in auth ? auth.link : undefined;
    if (people.size && link) words(`This app signs people in with a link and no password. Ask for one with ${link.send}, then open the link the app prints. Opening it sends ${auth!.type === "header" ? "" : (auth as { login: string }).login}.`);
    const first = accounts?.method === "signup" ? accounts.first_admin : undefined;
    if (people.size && first) {
      words(first.create ? `Make the app's first account with ${first.create}. It's the admin.` : first.settings ? `Start the app with ${Object.keys(first.settings).join(" and ")} set. It makes its first admin from ${Object.keys(first.settings).length === 1 ? "that" : "those"}.` : `Sign in as the admin the app comes with.`);
      words(`As that admin, make these accounts with ${(accounts as { signup: string }).signup}, and sign in as each: ${[...people].map(label).join(", ")}.${raised.length ? ` Set the role of ${raised.map(label).join(" and ")} in the database.` : ""}`);
    } else if (people.size) words(`Make these test accounts and sign in as each: ${[...people].map(label).join(", ")}.${raised.length ? ` ${raised.map(label).join(" and ")} can't come from the sign-up form, so set the role in the database.` : ""}`);
    for (const r of made) words(`As ${label(r.owner)}, make a record: ${config.resources![r.resource]!.create}. It's called $${r.name} below.`);
    const path = sentPath.map((s) => (ids.has(decodeURIComponent(s)) ? `$${ids.get(decodeURIComponent(s))}` : s)).join("/");
    words(`${found.role === "broken_token" ? `As ${label(caller ?? "a user")}, with a sign-in token that was changed (${/\((.*)\)/.exec(found.caller)?.[1] ?? "tampered"})` : caller ? `As ${label(caller)}` : "Signed out"}, send ${request.method} ${readable(path)}${request.body === undefined ? "" : ` with ${readable(JSON.stringify(request.body))}`}${Object.keys(request.headers ?? {}).length ? ` and the header ${Object.entries(request.headers!).map(([k, v]) => `${k}: ${v}`).join(", ")}` : ""}.`);
    return { lines, whole };
  }
  if (accounts.method !== "signup" || (auth.type !== "token" && auth.type !== "cookie")) return { lines: [...lines, { say: `Send ${asSent}.` }], whole: false };

  // ---------- commands ----------
  /** Many fields are tried at once. The ones that did nothing only get in the way. */
  const usual = result.tries.find((t) => t.action === found.action && t.pass === "main" && t.request.body && typeof t.request.body === "object")?.request.body as Record<string, unknown> | undefined;
  const onlyStuck = (b: unknown): unknown => (entry.stuck?.length && entry.pass === "extra_fields" && usual && b && typeof b === "object" && !Array.isArray(b) ? Object.fromEntries(Object.entries(b).filter(([k]) => k in usual || entry.stuck!.includes(k))) : b);
  const answerOf = (action: string) => result.tries.find((t) => t.action === action && t.result === "allowed" && t.answer)?.answer;
  const send = (method: string, path: Array<string | Filled>, options: { who?: string | undefined; body?: string | undefined; form?: boolean; headers?: Record<string, string>; status?: boolean; save?: string }): string => {
    const parts = ["curl -s", ...(options.status ? [`-w ${quote("\\n%{http_code}\\n")}`] : []), ...(method === "GET" ? [] : method === "HEAD" ? ["-I"] : [`-X ${word(method)}`]), word({ name: "APP" }, ...path)];
    if (options.save) parts.push(`-c ${options.save}`);
    if (options.who) parts.push(auth.type === "cookie" ? `-b ${jar(options.who)}` : `-H "$${shellName(options.who)}"`);
    for (const [k, v] of Object.entries(options.headers ?? {})) parts.push(`-H ${quote(`${k}: ${v}`)}`);
    if (options.body !== undefined) parts.push(options.form ? options.body : `-H 'Content-Type: application/json' -d ${options.body}`);
    return parts.join(" ");
  };
  const jar = (who: string) => `${who.replace(/\W+/g, "-")}.txt`;
  // The way it was sent, except what an address can't have in it as it is.
  const literal = (text: string) => readable(text).replace(/[\s"<>\\^`{}|[\]]/g, (c) => encodeURIComponent(c));
  const inPath = (path: string): Array<string | Filled> => {
    const [p, q] = path.split("?");
    const parts = p!.split("/").flatMap((s, i): Array<string | Filled> => {
      const name = ids.get(decodeURIComponent(s));
      return [...(i ? ["/"] : []), name ? { name } : literal(s)];
    });
    return join([...parts, ...(q === undefined ? [] : [`?${literal(decodeURIComponent(q.replace(/\+/g, " ")))}`])]);
  };
  const fill = (body: unknown, who: string): unknown => {
    const role = known.get(who)!.role;
    const n = /(\d+)$/.exec(who)?.[1] ?? "1";
    const values: Record<string, string> = { email: `${role.replace(/_/g, "-")}${n}@example.com`, username: `${role.replace(/_/g, "")}${n}`, password: PASSWORD, role, marker: `hello from ${label(who)}`, unique: `${role.replace(/_/g, "")}${n}` };
    const walk = (v: unknown): unknown => (typeof v === "string" ? v.replace(/\{(\w+)\}/g, (all, k: string) => values[k] ?? all) : Array.isArray(v) ? v.map(walk) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v);
    return walk(body);
  };
  const setUp: string[] = [`APP=${word(url)}`];
  // A day that's worked out when the steps are followed, as one that's written down goes by.
  const days = new Set<number>();
  const withDays = (quoted: string) =>
    quoted.replace(/\{in_(\d{1,4})_days\}/g, (_, n: string) => {
      days.add(Number(n));
      return `'"$IN_${n}_DAYS"'`;
    });
  for (const who of [...people].sort()) {
    const role = known.get(who)!.role;
    const signup = splitAction(accounts.signup);
    const body = withDays(quote(JSON.stringify(fill({ ...accounts.signup_body, ...(accounts.role_bodies?.[role] ?? {}) }, who))));
    const up = send(signup.method, [literal(signup.path)], { body });
    setUp.push(accountIds.has(who) ? `${shellName(who)}_ID=$(${up} | ${pick(idPath(answerOf(accounts.signup), accounts.user_id_field ?? "id", ["user", "account", "profile"]))})` : `${up} > /dev/null`);
    const login = splitAction(auth.login);
    const filled = fill(auth.body, who) as Record<string, unknown>;
    const form = auth.encoding === "form";
    const inBody = form ? Object.entries(filled).map(([k, v]) => `--data-urlencode ${quote(`${k}=${String(v)}`)}`).join(" ") : quote(JSON.stringify(filled));
    const signIn = send(login.method, [literal(login.path)], { body: inBody, form, ...(auth.type === "cookie" ? { save: jar(who) } : {}) });
    setUp.push(auth.type === "cookie" ? `${signIn} > /dev/null` : `${shellName(who)}=${word(`${auth.header}: ${auth.scheme ? `${auth.scheme} ` : ""}`, { run: `${signIn} | ${pick(auth.token_field.split("."))}` })}`);
  }
  const settingUp: StepLine = people.size ? { say: `Sign up ${[...people].sort().map(label).join(" and ")}, and sign in as ${people.size > 1 ? "each" : "them"}.`, code: "" } : { say: "Say where the app is.", code: "" };
  lines.push(settingUp);
  for (const r of made) {
    const res = config.resources[r.resource]!;
    const { method, path } = splitAction(res.create);
    const slots = [...path.matchAll(/\{[^}]+\}/g)].length;
    const under = r.parents.slice(-slots || r.parents.length);
    let i = 0;
    const filled = path.replace(/\{[^}]+\}/g, () => String(under[i++] ?? ""));
    const body = Object.keys(res.body ?? {}).length || method !== "GET" ? withDays(dataOf(fill(res.body ?? {}, r.owner), ids)) : undefined;
    const noun = partsOf(`GET /${r.resource}/{id}`).noun;
    lines.push({ say: `As ${label(r.owner)}, make ${article(noun)} ${noun}.`, code: `${r.name}=$(${send(method, inPath(filled), { who: r.owner, body })} | ${pick(idPath(answerOf(res.create), res.id_field ?? "id", [r.resource]))})` });
  }
  const readBack = `GET ${template.join("/")}`;
  const reads = !["GET", "HEAD"].includes(request.method) && result.actions.includes(readBack);
  // A field that sticks is seen by reading it before and after.
  if (reads && caller && entry.stuck?.length) lines.push({ say: `As ${label(caller)}, read it as it is now.`, code: send("GET", inPath(request.path.split("?")[0]!), { who: caller }) });
  const templates = [config.actions?.bodies, config.resources];
  const body = request.body === undefined ? undefined : withDays(dataOf(onlyStuck(asPlaceholders(request.body, templates, Date.parse(result.startedAt))), ids));
  lines.push({
    say: `${caller ? `As ${label(caller)}` : "Signed out"}, send ${request.method} ${readable(template.join("/"))}${people.size > 1 && made.some((r) => r.owner !== caller) ? ` for that ${partsOf(found.action).noun}` : ""}.`,
    code: send(request.method, inPath(request.path), { who: caller, body, headers: request.headers ?? {}, status: true }),
  });

  // What a write did is seen by reading it again.
  if (reads) {
    const owner = found.targetOwner && known.has(found.targetOwner) ? found.targetOwner : caller;
    if (owner && people.has(owner)) lines.push({ say: `As ${label(owner)}, read it again.`, code: send("GET", inPath(request.path.split("?")[0]!), { who: owner, status: true }) });
  }
  setUp.splice(1, 0, ...[...days].sort((a, b) => a - b).map((n) => `IN_${n}_DAYS=$(node -p ${quote(`new Date(Date.now() + ${n} * 864e5).toISOString().slice(0, 10)`)})`));
  settingUp.code = setUp.join("\n");
  return { lines, whole };
}

const part = (o: unknown) => JSON.stringify(o);

/** A sign-in only the emulator takes, in a shell variable. */
const tokenLine = (name: string, claims: object): string =>
  `${name}=$(node -p ${quote(`const part = (o) => Buffer.from(JSON.stringify(o)).toString("base64url"), now = Math.floor(Date.now() / 1000); part({ alg: "none", type: "JWT" }) + "." + part({ iat: now, exp: now + 3600, auth_time: now, ...${readable(part(claims))} }) + "."`)})`;

/** What one of the project's functions does with a record, on the emulator, with nothing but the functions and Firebase's own tools. */
export function jobSteps(s: Shown, rules: string, install: string[]): Steps {
  const post = (writes: object[], as: string) => `curl -s -w ${quote("\\n%{http_code}\\n")} -X POST "$DB:commit" -H ${as} -H 'Content-Type: application/json' -d ${quote(JSON.stringify({ writes }))}`;
  const idOf = (path: string) => path.split("/").at(-1)!;
  const placeOf = (path: string) => path.split("/").slice(0, -1).join("/");
  const lines: StepLine[] = [{ say: `Install the functions' packages, and start Firestore's emulator with ${rules}. Here it's at localhost:8080. ${install.length ? "Installing the packages, and running a function further down," : "Running a function further down"} ${RUNS_ITS_CODE}`, code: [...install, "npx firebase-tools emulators:start --only firestore --project demo-test"].join("\n"), start: true }];
  lines.push({ say: s.needs.length ? `Put ${s.needs.map((d) => d.path).join(" and ")} in the database, past the rules.` : "Say where the database is.", code: [`DB=${quote(`http://localhost:8080/v1/${STEPS_ROOT}`)}`, ...(s.needs.length ? [post(s.needs.map((d) => d.write!), "'Authorization: Bearer owner'")] : [])].join("\n") });
  const add = (d: Doc, name: string, what: string) => {
    const uid = idOf(d.path);
    const claims = { email: `${uid.slice(2)}@example.com`, email_verified: true, sub: uid, user_id: uid, aud: "demo-test", iss: "https://securetoken.google.com/demo-test", firebase: { sign_in_provider: "password", identities: {} } };
    lines.push({ say: `Signed in as ${uid}, add ${what} to ${placeOf(d.path)}. The rules take it.`, code: [tokenLine(name, claims), post([d.write!], `"Authorization: Bearer $${name}"`)].join("\n") });
  };
  add(s.bad, "USER1", "the bad record");
  if (s.good) add(s.good, "USER2", "an ordinary one");
  const get = `[${s.run.split(/[-.]/).map((n) => JSON.stringify(n)).join(", ")}].reduce((o, k) => o[k], { ...m.default, ...m })`;
  const doc = `await require("firebase-admin/firestore").getFirestore().doc(${JSON.stringify(s.bad.path)}).get()`;
  const data = s.on?.kind === "written" ? `{ before: { exists: false, data() {} }, after: ${doc} }` : doc;
  const args = !s.on ? "{}, {}" : s.on.old ? `${data}, { params: ${JSON.stringify(s.on.params)} }` : `{ data: ${data}, params: ${JSON.stringify(s.on.params)} }`;
  const folder = /^[\w./-]+$/.test(s.folder ?? ".") ? (s.folder ?? ".") : quote(s.folder!);
  lines.push({
    say: `Run ${s.run} the way Firebase would${s.on ? " for that record" : " when it's due"}, against the emulator.${s.error ? " It fails." : ""}`,
    code: `(cd ${folder} && FIRESTORE_EMULATOR_HOST=localhost:8080 GCLOUD_PROJECT=demo-test node -e ${quote(`import(require.resolve(process.cwd())).then(async (m) => { await ${get}.run(${args}); process.exit(0); })`)})${s.error ? ' || echo "It failed"' : ""}`,
  });
  const at = placeOf(s.wrote?.path ?? s.good!.path);
  lines.push({ say: s.wrote ? `Look at what it wrote in ${at}.` : `Look in ${at}: nothing was done with the ordinary one either.`, code: `curl -s ${word({ name: "DB" }, `/${at}`)} -H 'Authorization: Bearer owner'` });
  return { lines, whole: true };
}

/** A finding in Firestore's rules, on Firebase's own local emulator. */
export function ruleSteps({ entry, found, install = [] }: Pick<StepsInput, "entry" | "found"> & { install?: string[] }, rules: string): Steps {
  if (found?.shown) return jobSteps(found.shown, rules, install);
  const start: StepLine = { say: `Start Firestore's emulator with ${rules}. Here it's at localhost:8080.`, code: "npx firebase-tools emulators:start --only firestore --project demo-test", start: true };
  const sent = found?.sent;
  const who = entry.role === "anonymous" ? "someone signed out" : `a signed-in ${entry.role.replace(/_/g, " ")}`;
  if (!sent) return { lines: [start, { say: `As ${who}, ${({ get: "read", list: "list", create: "add", update: "change", delete: "delete" } as const)[entry.op ?? "get"]} ${splitAction(entry.action).path}.` }], whole: false };
  const root = "projects/demo-test/databases/(default)/documents";
  const ours = (v: unknown): string => readable(JSON.stringify(v)).replace(/projects\/[\w-]+\/databases\/\(default\)\/documents/g, root);
  const setUp = [`DB=${quote(`http://localhost:8080/v1/${root}`)}`];
  if (sent.docs.length) setUp.push(`curl -s -X POST "$DB:commit" -H 'Authorization: Bearer owner' -H 'Content-Type: application/json' -d ${quote(ours({ writes: sent.docs.map((d) => ({ update: { name: `${root}/${d.path}`, fields: d.fields } })) }))} > /dev/null`);
  const lines: StepLine[] = [start, { say: sent.docs.length ? `Put ${sent.docs.length === 1 ? "a document" : `${sent.docs.length} documents`} in the database, past the rules: ${sent.docs.slice(0, 6).map((d) => d.path).join(", ")}${sent.docs.length > 6 ? " and the rest" : ""}.` : "Say where the database is.", code: setUp.join("\n") }];
  if (sent.as) {
    const claims = { ...sent.as.claims, sub: sent.as.uid, user_id: sent.as.uid, aud: "demo-test", iss: "https://securetoken.google.com/demo-test", firebase: { sign_in_provider: "password", identities: {}, ...(sent.as.claims.firebase as object | undefined) } };
    lines.push({
      say: `Make a sign-in for ${sent.as.uid}, ${who}. Only the emulator takes one like this.`,
      code: tokenLine("USER_TOKEN", claims),
    });
  }
  const path = sent.path.replace(/^\/v1\/projects\/[^/]+\/databases\/\(default\)\/documents/, "");
  const does = { get: "read", list: "list", create: "add", update: "change", delete: "delete" }[entry.op ?? "get"];
  lines.push({
    say: `As ${sent.as ? sent.as.uid : "someone signed out"}, ${does} ${entry.op === "list" ? `documents in ${found.request.path.slice(1)}` : found.request.path.slice(1)}.`,
    code: [`curl -s -w ${quote("\\n%{http_code}\\n")}`, ...(sent.method === "GET" ? [] : [`-X ${word(sent.method)}`]), word({ name: "DB" }, path), ...(sent.as ? ['-H "Authorization: Bearer $USER_TOKEN"'] : []), ...(sent.body === undefined ? [] : [`-H 'Content-Type: application/json' -d ${quote(ours(sent.body))}`])].join(" "),
  });
  return { lines, whole: true };
}

export const stepsToText = (steps: Steps): string =>
  steps.lines.map((l, i) => `${i + 1}. ${l.say}${l.code ? `\n\n${block(l.code, "bash").split("\n").map((c) => `   ${c}`).join("\n")}\n` : ""}`).join("\n");
