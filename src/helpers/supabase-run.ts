// Wiring the Supabase helper into a run: the public key on every request, the actions
// only the helper can try, and its checks after the other passes.
import type { LoadedConfig } from "../config/load.js";
import type { HttpClient } from "../http.js";
import type { HelperSetup } from "./config-text.js";
import { HelperError } from "./python.js";
import { edgeFunctions, hasMigrations, isSupabaseProject, readSchema, supabaseStatus, type Schema, type SupabaseStatus } from "./supabase.js";

export interface SupabaseContext {
  status: SupabaseStatus;
  schema: Schema;
  functions: string[];
}

export function usesSupabase(loaded: LoadedConfig): boolean {
  const fw = loaded.config.framework;
  return fw === "supabase" || (fw === "auto" && isSupabaseProject(loaded.dir));
}

/** For a Supabase project: check the stack is local, and send its public key (apikey) with every request. */
export function prepareSupabase(loaded: LoadedConfig, http: HttpClient): SupabaseContext | undefined {
  if (!usesSupabase(loaded)) return undefined;
  const status = supabaseStatus(loaded.dir);
  http.defaultHeaders = { ...http.defaultHeaders, apikey: status.anonKey };
  return { status, schema: schemaOf(loaded.dir, status), functions: edgeFunctions(loaded.dir) };
}

/** The schema, or a stop when it reads as empty in a project whose migrations make tables: never a pass on nothing. */
export function schemaOf(dir: string, status: SupabaseStatus): Schema {
  const schema = readSchema(status.dbUrl);
  if (schema.tables.length === 0 && hasMigrations(dir)) {
    throw new HelperError(`The local database at ${status.dbUrl.replace(/\/\/[^@]*@/, "//")} has no public tables, but the project has migrations. Run supabase db reset (or supabase start), then try again.`);
  }
  return schema;
}

/** The actions the helper tries, named as the browser calls them. */
export function supabaseActions(ctx: SupabaseContext): string[] {
  const out: string[] = [];
  for (const t of ctx.schema.tables.filter((x) => x.owner && x.primaryKey.length === 1)) {
    out.push(`GET /rest/v1/${t.name}`, `PATCH /rest/v1/${t.name}`, `DELETE /rest/v1/${t.name}`);
    if (t.primaryKey[0] !== t.owner) out.push(`POST /rest/v1/${t.name}`);
  }
  for (const b of ctx.schema.buckets) out.push(`GET /storage/v1/object/${b.id}/{path}`);
  for (const f of ctx.functions) out.push(`POST /functions/v1/${f}`);
  return out;
}

// ---------- init ----------

export interface SupabaseAnswers {
  roles?: string[];
  canAccessOthers?: string[];
}

/** The whole config for a Supabase project, from the running local stack. */
export function supabaseSetup(dir: string, answers: SupabaseAnswers = {}): HelperSetup {
  const status = supabaseStatus(dir);
  const schema = schemaOf(dir, status);
  const functions = edgeFunctions(dir);
  const roles = answers.roles?.length ? answers.roles : schema.roles;
  if (!roles.length) throw new HelperError("No roles found (like a role column with a check constraint on a profiles table). Pass them with --roles.");
  const unprotected = schema.tables.filter((t) => !t.rls).map((t) => t.name);
  const owned = schema.tables.filter((t) => t.owner).map((t) => t.name);
  return {
    framework: "supabase",
    notes: [
      `Read the local Supabase stack at ${status.apiUrl}: ${schema.tables.length} tables (${owned.length} owned by a user), ${schema.buckets.length} storage buckets, ${functions.length} edge functions.`,
      ...(unprotected.length ? [`Row-level security is off on: ${unprotected.join(", ")}.`] : []),
      "Each table, bucket and edge function is checked as every test user. Table checks run inside transactions that are rolled back.",
      "Test users are made with the local admin key and removed after each run.",
    ],
    url: status.apiUrl.replace(/\/+$/, ""),
    ready: "/auth/v1/health",
    resources: [],
    auth: { type: "token", login: "POST /auth/v1/token?grant_type=password", body: { email: "{email}", password: "{password}" } },
    accounts: { method: "helper" },
    roles,
    ...(answers.canAccessOthers ? { canAccessOthers: answers.canAccessOthers } : {}),
    ...(schema.roleColumn ? { supabaseRoleColumn: schema.roleColumn } : {}),
    resetHint: "npx supabase db reset, which wipes the local database",
  };
}
