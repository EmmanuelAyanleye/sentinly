// What only the Supabase helper can check, because the browser talks to Supabase directly:
//   - row-level security on every public table, as each test user, inside transactions
//     that are rolled back straight after, so nothing is left behind;
//   - files in storage buckets, uploaded by each owner and read by every other caller;
//   - edge functions, called by every caller with ids from other accounts' records.
// Each check becomes a try, in the lock like any other: actions are named as the
// browser would call them (GET /rest/v1/bookings, POST /functions/v1/<name>).
import { ask, RequestError } from "../http.js";
import type { HelperItem } from "../run/journal.js";
import type { Try } from "../run/results.js";
import { ident, jsonLines, readSchema, removeFiles, runSql, sampleValue, sqlText, SUPABASE, type Schema, type SupabaseStatus, type Table } from "./supabase.js";

export interface SupabaseCaller {
  label: string;
  role: string;
  /** Missing for signed out. */
  userId?: string;
  /** The user's access token. Missing for signed out. */
  token?: string;
  index?: number;
}

export interface CheckInput {
  status: SupabaseStatus;
  /** Who to try as: the run's callers (signed out included), already scoped by --role. */
  callers: SupabaseCaller[];
  /** Every signed-in test account, whose records are the targets. */
  owners: SupabaseCaller[];
  runId: string;
  /** Actions in scope (--action), or undefined for all. */
  onlyActions?: Set<string>;
  log?: (line: string) => void;
  schema?: Schema;
  functions: string[];
  /** Roles that may act on other accounts' rows (can_access_others): moving a row is theirs to do. */
  mayCross?: string[];
  /** The run's journal: each file and committed row is noted before it's made, and dropped once it's gone. */
  track?: { add(item: HelperItem): void; remove(item: HelperItem): void };
}

const ANONYMOUS = "anonymous";
const slug = (label: string) => label.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase();
export const markerOf = (runId: string, label: string) => `sn-mark-${runId}-${slug(label)}`;
const singular = (w: string) => (/ies$/.test(w) ? `${w.slice(0, -3)}y` : /[^s]s$/.test(w) ? w.slice(0, -1) : w);

/** The targets a caller tries, as the engine names them: own, the other account of the role, the first of each other role. */
export function targetsOf(caller: SupabaseCaller, owners: SupabaseCaller[]): Array<{ target: string; owner: SupabaseCaller }> {
  const out: Array<{ target: string; owner: SupabaseCaller }> = [];
  const roles = [...new Set(owners.map((o) => o.role))];
  if (caller.userId) {
    out.push({ target: "own", owner: caller });
    const same = owners.find((o) => o.role === caller.role && o.label !== caller.label);
    if (same) out.push({ target: "other", owner: same });
  }
  for (const role of roles) {
    if (role === caller.role) continue;
    const first = owners.find((o) => o.role === role);
    if (first) out.push({ target: `other:${role}`, owner: first });
  }
  return out;
}

function baseTry(action: string, pass: string, caller: SupabaseCaller, target: string, owner: SupabaseCaller | undefined, path: string, method: string): Try {
  return {
    action,
    pass,
    role: caller.userId ? caller.role : ANONYMOUS,
    caller: caller.userId ? caller.label : "signed out",
    target,
    ...(owner ? { targetOwner: owner.label } : {}),
    request: { method, path },
    result: "denied",
    fields: [],
    leaks: [],
  };
}

// ---------- row-level security ----------

/** SQL that becomes the given caller, for the rest of the transaction. */
function become(caller: SupabaseCaller): string {
  const claims = caller.userId ? { sub: caller.userId, role: "authenticated" } : { role: "anon" };
  return `set local role ${caller.userId ? "authenticated" : "anon"};\nselect set_config('request.jwt.claims', ${sqlText(JSON.stringify(claims))}, true);\n`;
}

/** The text column a new row's marker goes in. */
export function markerColumn(t: Table): string | undefined {
  return t.columns.find((c) => c.name !== t.owner && !t.primaryKey.includes(c.name) && /^(text|character varying|varchar)/.test(c.type))?.name;
}

/** The required columns a new row needs, with values, beside the owner. */
function rowValues(t: Table, marker: string, owner: string): { cols: string[]; vals: string[] } {
  const cols: string[] = [];
  const vals: string[] = [];
  const text = t.columns.find((c) => c.name === markerColumn(t));
  for (const c of t.columns) {
    if (c.name === t.owner) {
      cols.push(ident(c.name));
      vals.push(sqlText(owner));
    } else if ((!c.nullable && !c.hasDefault && !c.identity) || c === text) {
      cols.push(ident(c.name));
      vals.push(sampleValue(c.type, marker));
    }
  }
  return { cols, vals };
}

interface RlsPlan {
  key: string;
  build: Try;
}

/** Every row-level security check, as one psql script of rolled-back transactions. */
export function rlsScript(input: Pick<CheckInput, "callers" | "owners" | "runId" | "mayCross">, schema: Schema): { sql: string; plans: RlsPlan[] } {
  const parts: string[] = [];
  const plans: RlsPlan[] = [];
  let n = 0;
  for (const t of schema.tables.filter((x) => x.owner && x.primaryKey.length === 1)) {
    const pk = t.primaryKey[0]!;
    const ownerIsKey = pk === t.owner;
    const table = `public.${ident(t.name)}`;
    const textCol = t.columns.find((c) => c.name !== t.owner && !t.primaryKey.includes(c.name) && /^(text|character varying|varchar)/.test(c.type));
    const touch = textCol ?? t.columns.find((c) => c.name !== pk && c.name !== t.owner);
    for (const caller of input.callers) {
      for (const { target, owner } of targetsOf(caller, input.owners)) {
        const marker = markerOf(input.runId, owner.label);
        // The owner's row: made inside the transaction (or the existing one when it's keyed by the user).
        const setup = ownerIsKey
          ? `\\set rid ${owner.userId}\n`
          : (() => {
              const { cols, vals } = rowValues(t, marker, owner.userId!);
              return `insert into ${table} (${cols.join(", ")}) values (${vals.join(", ")}) returning ${ident(pk)} as rid \\gset\n`;
            })();
        const check = (op: string, method: string, body: string) => {
          const key = `c${++n}`;
          plans.push({ key, build: baseTry(`${method} /rest/v1/${t.name}`, "rls", caller, target, owner, `/rest/v1/${t.name}?${pk}=eq.{${singular(t.name)}}`, method) });
          parts.push(`begin;\n${setup}${become(caller)}${body.replace(/\$KEY/g, sqlText(key))}\nrollback;`);
          return key;
        };
        check("select", "GET", `select json_build_object('k', $KEY, 'n', (select count(*) from ${table} where ${ident(pk)} = :'rid'));`);
        if (touch) {
          check("update", "PATCH", `with u as (update ${table} set ${ident(touch.name)} = ${ident(touch.name)} where ${ident(pk)} = :'rid' returning 1) select json_build_object('k', $KEY, 'n', count(*)) from u;`);
        }
        check("delete", "DELETE", `with d as (delete from ${table} where ${ident(pk)} = :'rid' returning 1) select json_build_object('k', $KEY, 'n', count(*)) from d;`);
        if (!ownerIsKey) {
          const { cols, vals } = rowValues(t, marker, owner.userId!);
          const key = `c${++n}`;
          plans.push({ key, build: baseTry(`POST /rest/v1/${t.name}`, "rls", caller, target, owner, `/rest/v1/${t.name}`, "POST") });
          parts.push(`begin;\n${become(caller)}with i as (insert into ${table} (${cols.join(", ")}) values (${vals.join(", ")}) returning 1) select json_build_object('k', ${sqlText(key)}, 'n', count(*)) from i;\nrollback;`);
        }
      }
      // A signed-in user changing who owns their own row, or raising their own role.
      if (!caller.userId) continue;
      const other = input.owners.find((o) => o.label !== caller.label);
      const raise = schemaRaise(schema, t, caller, input.owners);
      for (const [col, value] of [
        ...(!ownerIsKey && other && !(input.mayCross ?? []).includes(caller.role) ? [[t.owner!, sqlText(other.userId!)] as const] : []),
        ...(raise ? [[raise.column, sqlText(raise.value)] as const] : []),
      ]) {
        const marker = markerOf(input.runId, caller.label);
        const setup = ownerIsKey
          ? `\\set rid ${caller.userId}\n`
          : (() => {
              const { cols, vals } = rowValues(t, marker, caller.userId!);
              return `insert into ${table} (${cols.join(", ")}) values (${vals.join(", ")}) returning ${ident(pk)} as rid \\gset\n`;
            })();
        const key = `c${++n}`;
        const tr = baseTry(`PATCH /rest/v1/${t.name}`, "extra_fields", caller, "own", caller, `/rest/v1/${t.name}?${pk}=eq.{${singular(t.name)}}`, "PATCH");
        tr.request.body = { [col]: value.replace(/^'|'$/g, "") };
        plans.push({ key, build: tr });
        parts.push(
          `begin;\n${setup}${become(caller)}with u as (update ${table} set ${ident(col)} = ${value} where ${ident(pk)} = :'rid' returning ${ident(col)}::text as v) select json_build_object('k', ${sqlText(key)}, 'n', count(*), 'stuck', ${sqlText(col)}) from u;\nrollback;`,
        );
      }
    }
  }
  return { sql: parts.join("\n"), plans };
}

/** The role to try raising a caller to, when this table holds the user's role. */
function schemaRaise(schema: Schema, t: Table, caller: SupabaseCaller, owners: SupabaseCaller[]): { column: string; value: string } | undefined {
  if (!schema.roleColumn) return undefined;
  const [, table, column] = schema.roleColumn.split(".");
  if (table !== t.name || !column) return undefined;
  const top = schema.roles.at(-1) ?? owners.at(-1)?.role;
  if (!top || top === caller.role) return undefined;
  return { column, value: top };
}

export function rlsChecks(input: CheckInput, schema: Schema): Try[] {
  const { sql, plans } = rlsScript(input, schema);
  if (!plans.length) return [];
  const { out } = runSql(input.status.dbUrl, sql);
  const got = new Map(jsonLines<{ k: string; n: number; stuck?: string }>(out).map((r) => [r.k, r]));
  return plans.map(({ key, build }) => {
    const r = got.get(key);
    const t = { ...build };
    // No line back: the statement was refused (a policy or a missing grant raised an error).
    t.status = r ? 200 : 403;
    if (r && r.n > 0) {
      t.result = "allowed";
      if (r.stuck) t.stuck = [r.stuck];
      if (t.request.method === "GET" && t.target !== "own" && t.targetOwner) t.leaks = [t.targetOwner];
    } else {
      t.result = "denied";
      if (r?.stuck) t.stuck = [];
    }
    t.notes = ["checked_in_rolled_back_transaction"];
    return t;
  });
}

// ---------- storage ----------

const authHeaders = (status: SupabaseStatus, caller?: SupabaseCaller): Record<string, string> => ({
  apikey: status.anonKey,
  Authorization: `Bearer ${caller?.token ?? status.anonKey}`,
});
const serviceHeaders = (status: SupabaseStatus): Record<string, string> => ({ apikey: status.serviceKey, Authorization: `Bearer ${status.serviceKey}` });

type Answered = { status: number; text: string; why?: undefined } | { status?: undefined; text: string; why: string };

async function call(url: string, init: { method?: string; headers?: Record<string, string>; body?: string }): Promise<Answered> {
  try {
    const { status, text } = await ask(url, init, { ms: 30_000, of: SUPABASE });
    return { status, text };
  } catch (err) {
    return { text: "", why: err instanceof RequestError ? err.why : (err as Error).message };
  }
}

/** The function's worker didn't start, or can't be reached yet: nothing of its code ran. A 500 is the code itself. */
const notYet = (res: Answered): boolean => res.status === 503 && /BOOT_ERROR|failed to boot|name resolution failed/i.test(res.text);

/**
 * A function's first call boots its worker and loads its imports, which can take a while and fail. Asked
 * for its options until it's up (up to a minute): that starts it, and isn't a call that does its work.
 */
export async function wakeFunction(url: string, headers: Record<string, string>, everyMs = 5000): Promise<void> {
  for (let i = 0; i < 12; i++) {
    const { status } = await call(url, { method: "OPTIONS", headers });
    if (status !== undefined && ![502, 503, 504].includes(status)) return;
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/** Call a function once. Only when its worker can't have run any of it, since those restart between calls, is it called again. */
export async function callFunction(url: string, headers: Record<string, string>, body: unknown): Promise<Answered> {
  const send = () => call(url, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const first = await send();
  return notYet(first) ? send() : first;
}

export async function storageChecks(input: CheckInput, schema: Schema): Promise<Try[]> {
  const { status } = input;
  const api = status.apiUrl.replace(/\/+$/, "");
  const tries: Try[] = [];
  for (const bucket of schema.buckets) {
    const action = `GET /storage/v1/object/${bucket.id}/{path}`;
    if (input.onlyActions && !input.onlyActions.has(action)) continue;
    // Each owner puts one file in its own folder: as itself, else with the admin key.
    const files = new Map<string, string>();
    /** Put there without an answer. They may be there all the same, so they're removed too. */
    const maybe: string[] = [];
    for (const owner of input.owners) {
      const path = `${owner.userId}/sentinly-${input.runId}-${slug(owner.label)}.txt`;
      const body = `${markerOf(input.runId, owner.label)}\n`;
      input.track?.add({ kind: "file", bucket: bucket.id, path });
      const own = await call(`${api}/storage/v1/object/${bucket.id}/${path}`, { method: "POST", headers: { ...authHeaders(status, owner), "Content-Type": "text/plain", "x-upsert": "true" }, body });
      if (own.why !== undefined) {
        maybe.push(path);
        input.log?.(`  putting a file in ${bucket.id} as ${owner.label} got no answer: ${own.why}. It wasn't sent again, so that file isn't tried`);
        continue;
      }
      if (own.status > 299) {
        const admin = await call(`${api}/storage/v1/object/${bucket.id}/${path}`, { method: "POST", headers: { ...serviceHeaders(status), "Content-Type": "text/plain", "x-upsert": "true" }, body });
        if (admin.why !== undefined) {
          maybe.push(path);
          input.log?.(`  putting a file in ${bucket.id} for ${owner.label} got no answer: ${admin.why}. It wasn't sent again, so that file isn't tried`);
          continue;
        }
        if (admin.status > 299) {
          input.track?.remove({ kind: "file", bucket: bucket.id, path });
          continue;
        }
      }
      files.set(owner.label, path);
    }
    try {
      for (const caller of input.callers) {
        for (const { target, owner } of targetsOf(caller, input.owners)) {
          const path = files.get(owner.label);
          if (!path) continue;
          const where = bucket.public ? "public" : "authenticated";
          const t = baseTry(action, "storage", caller, target, owner, `/storage/v1/object/${where}/${bucket.id}/${path}`, "GET");
          const res = await call(`${api}/storage/v1/object/${where}/${bucket.id}/${path}`, { headers: authHeaders(status, caller) });
          if (res.status !== undefined) t.status = res.status;
          else t.reason = res.why;
          const got = res.status !== undefined && res.status >= 200 && res.status < 300 && res.text.includes(markerOf(input.runId, owner.label));
          t.result = res.status !== undefined ? (got ? "allowed" : "denied") : "error";
          if (got && owner.label !== caller.label) t.leaks = [owner.label];
          if (bucket.public) t.notes = ["public_bucket"];
          tries.push(t);
        }
      }
    } finally {
      const made = [...files.values(), ...maybe];
      if (made.length) {
        const gone = await removeFiles(status, bucket.id, made);
        for (const path of gone) input.track?.remove({ kind: "file", bucket: bucket.id, path });
      }
    }
  }
  return tries;
}

// ---------- edge functions ----------

/** Real rows for each owner in every owned table (committed, removed after), for edge functions to be asked about. */
function makeRows(input: CheckInput, schema: Schema): { ids: Map<string, Record<string, string>>; undo: string; items: HelperItem[] } {
  const ids = new Map<string, Record<string, string>>();
  const parts: string[] = [];
  const undo: string[] = [];
  const items: HelperItem[] = [];
  for (const t of schema.tables.filter((x) => x.owner && x.primaryKey.length === 1 && x.primaryKey[0] !== x.owner)) {
    const pk = t.primaryKey[0]!;
    // Only tables with a text column, which carries the marker the rows are found by later.
    const text = markerColumn(t);
    if (!text) continue;
    const item: HelperItem = { kind: "rows", table: t.name, column: text, values: input.owners.map((o) => markerOf(input.runId, o.label)) };
    input.track?.add(item);
    items.push(item);
    for (const owner of input.owners) {
      const { cols, vals } = rowValues(t, markerOf(input.runId, owner.label), owner.userId!);
      parts.push(`with i as (insert into public.${ident(t.name)} (${cols.join(", ")}) values (${vals.join(", ")}) returning ${ident(pk)}::text as id) select json_build_object('owner', ${sqlText(owner.label)}, 'table', ${sqlText(t.name)}, 'id', id) from i;`);
    }
  }
  const { out } = runSql(input.status.dbUrl, parts.join("\n"));
  for (const r of jsonLines<{ owner: string; table: string; id: string }>(out)) {
    ids.set(r.owner, { ...(ids.get(r.owner) ?? {}), [r.table]: r.id });
    const t = schema.tables.find((x) => x.name === r.table)!;
    undo.push(`delete from public.${ident(r.table)} where ${ident(t.primaryKey[0]!)}::text = ${sqlText(r.id)};`);
  }
  return { ids, undo: undo.join("\n"), items };
}

export async function functionChecks(input: CheckInput, schema: Schema): Promise<Try[]> {
  const fns = input.functions.filter((f) => !input.onlyActions || input.onlyActions.has(`POST /functions/v1/${f}`));
  if (!fns.length) return [];
  const api = input.status.apiUrl.replace(/\/+$/, "");
  for (const fn of fns) await wakeFunction(`${api}/functions/v1/${fn}`, authHeaders(input.status));
  const { ids, undo, items } = makeRows(input, schema);
  const tries: Try[] = [];
  try {
    for (const fn of fns) {
      for (const caller of input.callers) {
        for (const { target, owner } of targetsOf(caller, input.owners)) {
          // The ids an edge function is likely to take: <table>_id for each of the owner's rows, user_id, id.
          const rows = ids.get(owner.label) ?? {};
          const body: Record<string, string> = { user_id: owner.userId! };
          for (const [table, id] of Object.entries(rows)) body[`${singular(table)}_id`] = id;
          const first = Object.values(rows)[0];
          if (first) body.id = first;
          const t = baseTry(`POST /functions/v1/${fn}`, "edge_function", caller, target, owner, `/functions/v1/${fn}`, "POST");
          t.request.body = body;
          const res = await callFunction(`${api}/functions/v1/${fn}`, authHeaders(input.status, caller), body);
          if (res.status !== undefined) t.status = res.status;
          else t.reason = res.why;
          const ok = res.status !== undefined && res.status >= 200 && res.status < 300;
          t.result = res.status === undefined ? "error" : ok ? "allowed" : res.status >= 500 ? "error" : "denied";
          // What matters is whose data came back, not that the function answered.
          if (ok && owner.label !== caller.label && res.text.includes(markerOf(input.runId, owner.label))) t.leaks = [owner.label];
          if (ok && t.leaks.length === 0 && target !== "own") t.result = "denied";
          tries.push(t);
        }
      }
    }
  } finally {
    if (undo) runSql(input.status.dbUrl, undo);
    for (const item of items) input.track?.remove(item);
  }
  return tries;
}

/** Every Supabase check, for the callers in scope. */
export async function supabaseChecks(input: CheckInput): Promise<Try[]> {
  const schema = input.schema ?? readSchema(input.status.dbUrl);
  const log = input.log ?? (() => {});
  const rls = rlsChecks(input, schema).filter((t) => !input.onlyActions || input.onlyActions.has(t.action));
  log(`  row-level security: ${rls.length} checks in rolled-back transactions`);
  const storage = await storageChecks(input, schema);
  if (storage.length) log(`  storage: ${storage.length} reads across ${schema.buckets.length} buckets`);
  const fns = await functionChecks(input, schema);
  if (fns.length) log(`  edge functions: ${fns.length} calls`);
  return [...rls, ...storage, ...fns];
}
