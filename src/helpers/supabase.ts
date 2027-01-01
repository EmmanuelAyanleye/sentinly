// The Supabase helper: talks to the local Supabase stack the CLI runs, never a hosted one.
// It reads the schema, makes test users with the local admin key, and checks row-level
// security as each user inside transactions that are rolled back straight after.
import { fillDays, SAMPLE_DAY, SAMPLE_TIME } from "../actions/sample-date.js";
import { runEmailSuffix } from "../auth/test-email.js";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { HelperItem } from "../run/journal.js";
import { ask, during, readJson, type Service } from "../http.js";
import { HelperError, hostsOf, isLocalHost } from "./python.js";

export interface SupabaseStatus {
  apiUrl: string;
  dbUrl: string;
  /** The public (anon or publishable) key: what a browser sends. */
  anonKey: string;
  /** The local admin (service role or secret) key. Never written anywhere. */
  serviceKey: string;
}

/** Where the Supabase CLI is: the project's own, else one on the PATH. */
function cli(dir: string): string {
  const local = join(dir, "node_modules", ".bin", "supabase");
  return existsSync(local) ? local : "supabase";
}

/** A Supabase project folder: supabase/config.toml (CLI 1 and 2) or config.jsonc (CLI 3). */
export function isSupabaseProject(dir: string): boolean {
  return ["config.toml", "config.jsonc", "config.json"].some((f) => existsSync(join(dir, "supabase", f)));
}

/**
 * The running local stack's addresses and keys, from `supabase status`. Refuses anything that
 * isn't on this machine: the helper writes users and runs SQL, so only ever locally.
 */
export function supabaseStatus(dir: string): SupabaseStatus {
  const run = spawnSync(cli(dir), ["status", "-o", "json"], { cwd: dir, encoding: "utf8", timeout: 60_000 });
  if (run.error || run.status !== 0) {
    const why = run.error ? run.error.message : (run.stderr || run.stdout).trim().split("\n").slice(-2).join(" ");
    throw new HelperError(`The local Supabase stack isn't running (supabase status: ${why}). Start it with: supabase start`);
  }
  let s: Record<string, string>;
  try {
    s = JSON.parse(run.stdout.slice(run.stdout.indexOf("{"))) as Record<string, string>;
  } catch {
    throw new HelperError("supabase status didn't print JSON the helper can read.");
  }
  const status = {
    apiUrl: s.API_URL ?? "",
    dbUrl: s.DB_URL ?? "",
    anonKey: s.ANON_KEY ?? s.PUBLISHABLE_KEY ?? "",
    serviceKey: s.SERVICE_ROLE_KEY ?? s.SECRET_KEY ?? "",
  };
  if (!status.apiUrl || !status.dbUrl || !status.anonKey || !status.serviceKey) throw new HelperError("supabase status is missing the API address, database address or keys.");
  for (const [what, url] of [
    ["API", status.apiUrl],
    ["database", status.dbUrl],
  ] as const) {
    const remote = hostsOf(url).find((h) => !isLocalHost(h));
    if (remote) throw new HelperError(`The Supabase ${what} is at ${remote}, not on this machine. The helper only works with the local stack (supabase start).`);
  }
  return status;
}

/**
 * libpq settings that would send psql somewhere other than DB_URL (PGHOSTADDR wins over the
 * URL's host), or change who it connects as. psql never sees them.
 */
const PG_ENV = /^PG(HOST|HOSTADDR|PORT|DATABASE|USER|PASSWORD|PASSFILE|SERVICE|SERVICEFILE|OPTIONS|SSL.*|TARGETSESSIONATTRS|CONNECT_TIMEOUT)$/;

/**
 * Run SQL with psql against the local database, going only where DB_URL says. A statement
 * that's refused doesn't stop the rest (that's what the checks look for); psql failing to
 * connect or run stops the helper.
 */
export function runSql(dbUrl: string, sql: string): { out: string; err: string } {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !PG_ENV.test(k)));
  const run = spawnSync("psql", [dbUrl, "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=0"], { input: sql, encoding: "utf8", timeout: 300_000, maxBuffer: 64 * 1024 * 1024, env: { ...env, PGCONNECT_TIMEOUT: "10" } });
  if (run.error) throw new HelperError(`Couldn't run psql (the PostgreSQL client), which the Supabase helper needs: ${run.error.message}`);
  if (run.status !== 0) {
    throw new HelperError(`psql couldn't reach the local database (exit ${run.status ?? "signal"}): ${run.stderr.trim().split("\n").slice(-2).join(" ")}`);
  }
  return { out: run.stdout, err: run.stderr };
}

/** The project's migrations: when there are any, an empty schema means the read went wrong. */
export function hasMigrations(dir: string): boolean {
  const root = join(dir, "supabase", "migrations");
  return existsSync(root) && readdirSync(root).some((f) => f.endsWith(".sql"));
}

/** The JSON lines a script printed with select json_build_object(...). */
export function jsonLines<T>(out: string): T[] {
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{"))
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as T];
      } catch {
        return [];
      }
    });
}

export interface Column {
  name: string;
  type: string;
  nullable: boolean;
  hasDefault: boolean;
  identity: boolean;
}
export interface Table {
  name: string;
  rls: boolean;
  columns: Column[];
  primaryKey: string[];
  /** The column that names the owning user (references auth.users), if any. */
  owner?: string;
}
export interface Schema {
  tables: Table[];
  /** Role names from a check constraint like role in ('customer', 'staff', 'admin'). */
  roles: string[];
  /** Where a user's role lives: "public.profiles.role", if found. */
  roleColumn?: string;
  buckets: Array<{ id: string; public: boolean }>;
}

const SCHEMA_SQL = `
select json_build_object('table', c.relname, 'rls', c.relrowsecurity,
  'columns', (select json_agg(json_build_object('name', a.attname, 'type', format_type(a.atttypid, a.atttypmod),
      'nullable', not a.attnotnull, 'hasDefault', a.atthasdef, 'identity', a.attidentity <> '') order by a.attnum)
    from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped),
  'primaryKey', (select coalesce(json_agg(a.attname), '[]'::json) from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
    where i.indrelid = c.oid and i.indisprimary),
  'owner', (select a.attname from pg_constraint k join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
    where k.conrelid = c.oid and k.contype = 'f' and k.confrelid = 'auth.users'::regclass limit 1),
  'checks', (select coalesce(json_agg(pg_get_constraintdef(k.oid)), '[]'::json) from pg_constraint k where k.conrelid = c.oid and k.contype = 'c'))
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind = 'r' order by c.relname;
select json_build_object('bucket', id, 'public', public) from storage.buckets order by id;
`;

/** Read the public tables, their owners and row-level security, the role list and the buckets. */
export function readSchema(dbUrl: string): Schema {
  const { out } = runSql(dbUrl, SCHEMA_SQL);
  const rows = jsonLines<Record<string, unknown>>(out);
  const tables: Table[] = [];
  let roles: string[] = [];
  let roleColumn: string | undefined;
  const buckets: Schema["buckets"] = [];
  for (const r of rows) {
    if (typeof r.bucket === "string") {
      buckets.push({ id: r.bucket, public: Boolean(r.public) });
      continue;
    }
    const columns = (r.columns as Column[]) ?? [];
    const t: Table = { name: String(r.table), rls: Boolean(r.rls), columns, primaryKey: (r.primaryKey as string[]) ?? [], ...(r.owner ? { owner: String(r.owner) } : {}) };
    tables.push(t);
    // role text check (role = any (array['customer'::text, ...]))
    for (const check of (r.checks as string[]) ?? []) {
      const m = /\(\(?(role)\b[^']*?((?:'[^']+'(?:::\w+)?[,\s]*)+)/i.exec(check);
      if (m && columns.some((c) => c.name === m[1])) {
        const names = [...m[2]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!);
        if (names.length >= 2 && t.owner && t.primaryKey.includes(t.owner)) {
          roles = names;
          roleColumn = `public.${t.name}.${m[1]}`;
        }
      }
    }
  }
  return { tables, roles, ...(roleColumn ? { roleColumn } : {}), buckets };
}

/** The project's edge functions: each folder under supabase/functions, but not _shared. */
export function edgeFunctions(dir: string): string[] {
  const root = join(dir, "supabase", "functions");
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith("_") && !d.name.startsWith("."))
    .map((d) => d.name)
    .sort();
}

const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;
export const sqlText = quote;
export const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

/** A value Postgres accepts for a column of this type. */
export function sampleValue(type: string, marker: string): string {
  if (/^(text|character varying|varchar|character|citext)/.test(type)) return quote(marker);
  if (/^(integer|bigint|smallint|numeric|real|double precision)/.test(type)) return "2";
  if (/^boolean/.test(type)) return "false";
  if (/^date/.test(type)) return `'${fillDays(SAMPLE_DAY)}'`;
  if (/^timestamp/.test(type)) return `'${fillDays(SAMPLE_TIME)}'`;
  if (/^uuid/.test(type)) return "gen_random_uuid()";
  if (/^jsonb?/.test(type)) return quote(JSON.stringify({ note: marker }));
  return quote(marker);
}

// ---------- test accounts, with the local admin key ----------

export interface SupabaseAccount {
  email: string;
  password: string;
  role: string;
}

const admin = (status: SupabaseStatus) => ({ apikey: status.serviceKey, Authorization: `Bearer ${status.serviceKey}`, "Content-Type": "application/json" });

/** What to look at when the local Supabase doesn't answer. */
export const SUPABASE: Service = { it: "Supabase", look: "Look at what its containers printed, with docker logs", start: "Check that it runs, with supabase status, and start it with supabase start" };

/**
 * Make each account as a confirmed user, then give it its role: in the role column the
 * config names (like public.profiles.role), else in the user's app_metadata.
 */
export async function makeSupabaseAccounts(status: SupabaseStatus, accounts: SupabaseAccount[], roleColumn?: string): Promise<string[]> {
  const api = status.apiUrl.replace(/\/+$/, "");
  const ids: string[] = [];
  for (const a of accounts) {
    const body = JSON.stringify({ email: a.email, password: a.password, email_confirm: true, ...(roleColumn ? {} : { app_metadata: { role: a.role } }) });
    const res = await during(`Making test user ${a.email}`, ask(`${api}/auth/v1/admin/users`, { method: "POST", headers: admin(status), body }, { ms: 30_000, of: SUPABASE }));
    const user = (readJson(res.text).json ?? {}) as { id?: string; msg?: string; message?: string };
    if (res.status > 299 || !user.id) throw new HelperError(`Supabase didn't make test user ${a.email}: ${res.status} ${user.msg ?? user.message ?? ""}`.trim());
    ids.push(user.id);
    if (roleColumn) {
      const [schema, table, column] = roleColumn.split(".");
      const key = await keyColumn(status, schema!, table!);
      const headers = { ...admin(status), ...(schema === "public" ? {} : { "Content-Profile": schema! }), Prefer: "return=minimal" };
      const set = await during(`Giving ${a.email} its role`, ask(`${api}/rest/v1/${table}?${key}=eq.${user.id}`, { method: "PATCH", headers, body: JSON.stringify({ [column!]: a.role }) }, { ms: 30_000, of: SUPABASE }));
      if (set.status > 299) throw new HelperError(`Supabase didn't give ${a.email} the role ${a.role} in ${roleColumn}: ${set.status}`);
    }
  }
  return ids;
}

/** The column of a role table that holds the user's id: its key when that references auth.users. */
async function keyColumn(status: SupabaseStatus, schema: string, table: string): Promise<string> {
  const { out } = runSql(
    status.dbUrl,
    `select json_build_object('col', a.attname) from pg_constraint k join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1]
     where k.conrelid = ${sqlText(`${schema}.${table}`)}::regclass and k.contype = 'f' and k.confrelid = 'auth.users'::regclass limit 1;`,
  );
  return jsonLines<{ col: string }>(out)[0]?.col ?? "id";
}

/** Remove a run's test users (their rows go with them, where the schema cascades). Returns what went and what wouldn't. */
export async function removeSupabaseAccounts(status: SupabaseStatus, runId: string): Promise<{ removed: number; failed: string[] }> {
  const api = status.apiUrl.replace(/\/+$/, "");
  // Find them all first: deleting while paging would skip some.
  const ours: Array<{ id: string; email: string }> = [];
  for (let page = 1; page < 50; page++) {
    const res = await during("Looking for the run's test users", ask(`${api}/auth/v1/admin/users?page=${page}&per_page=200`, { headers: admin(status) }, { ms: 30_000, of: SUPABASE }));
    const body = (readJson(res.text).json ?? {}) as { users?: Array<{ id: string; email?: string }> };
    const users = body.users ?? [];
    ours.push(...users.filter((x) => x.email?.endsWith(runEmailSuffix(runId))).map((u) => ({ id: u.id, email: u.email! })));
    if (users.length < 200) break;
  }
  let removed = 0;
  const failed: string[] = [];
  for (const { id, email } of ours) {
    const del = await fetch(`${api}/auth/v1/admin/users/${id}`, { method: "DELETE", headers: admin(status), signal: AbortSignal.timeout(30_000) }).catch(() => undefined);
    if (del?.ok) removed++;
    // Often rows that reference the user without on delete cascade.
    else failed.push(`${email} (delete answered ${del?.status ?? "nothing"})`);
  }
  return { removed, failed };
}

// ---------- files and rows the checks make ----------

/** Delete files from a bucket with the admin key. Returns the paths that are gone, checked by listing the bucket after. */
export async function removeFiles(status: SupabaseStatus, bucket: string, paths: string[]): Promise<string[]> {
  const api = status.apiUrl.replace(/\/+$/, "");
  await fetch(`${api}/storage/v1/object/${bucket}`, { method: "DELETE", headers: admin(status), body: JSON.stringify({ prefixes: paths }), signal: AbortSignal.timeout(30_000) }).catch(() => undefined);
  const gone: string[] = [];
  for (const path of paths) {
    const slash = path.lastIndexOf("/");
    const [folder, name] = slash < 0 ? ["", path] : [path.slice(0, slash), path.slice(slash + 1)];
    const res = await fetch(`${api}/storage/v1/object/list/${bucket}`, {
      method: "POST",
      headers: admin(status),
      body: JSON.stringify({ prefix: folder, search: name, limit: 10 }),
      signal: AbortSignal.timeout(30_000),
    }).catch(() => undefined);
    if (!res?.ok) continue;
    const listed = (await res.json().catch(() => undefined)) as Array<{ name?: string }> | undefined;
    if (Array.isArray(listed) && !listed.some((o) => o.name === name)) gone.push(path);
  }
  return gone;
}

/**
 * Remove what an interrupted run's checks made (files, and rows found by their marker).
 * Returns what couldn't be removed, for the leftovers list.
 */
export async function removeItems(status: SupabaseStatus, items: HelperItem[]): Promise<string[]> {
  const left: string[] = [];
  const files = new Map<string, string[]>();
  for (const item of items) if (item.kind === "file") files.set(item.bucket, [...(files.get(item.bucket) ?? []), item.path]);
  for (const [bucket, paths] of files) {
    const gone = new Set(await removeFiles(status, bucket, paths));
    const stuck = paths.filter((p) => !gone.has(p));
    if (stuck.length) left.push(`${stuck.length} file${stuck.length === 1 ? "" : "s"} in storage bucket ${bucket}: ${stuck.join(", ")}`);
  }
  const rows = items.filter((i): i is Extract<HelperItem, { kind: "rows" }> => i.kind === "rows");
  if (rows.length) {
    const sql = rows
      .map((r) => `with d as (delete from public.${ident(r.table)} where ${ident(r.column)} = any(array[${r.values.map(sqlText).join(", ")}]) returning 1) select json_build_object('table', ${sqlText(r.table)}, 'n', count(*)) from d;`)
      .join("\n");
    const { err } = runSql(status.dbUrl, sql);
    if (err.trim()) left.push(`rows the edge function checks made in ${rows.map((r) => r.table).join(", ")} (${err.trim().split("\n")[0]})`);
  }
  return left;
}
