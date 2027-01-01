import { SAMPLE_DAY } from "../src/actions/sample-date.js";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config/load.js";
import { helperConfigText } from "../src/helpers/config-text.js";
import { rlsScript, targetsOf, type SupabaseCaller } from "../src/helpers/supabase-checks.js";
import { supabaseActions } from "../src/helpers/supabase-run.js";
import { HelperError } from "../src/helpers/python.js";
import { runSql, sampleValue, type Schema } from "../src/helpers/supabase.js";
import { schemaOf } from "../src/helpers/supabase-run.js";
import { Journal, journalPath, readLeftJournal } from "../src/run/journal.js";
import { tempDir } from "./helpers.js";
import type { LockEntry } from "../src/lock/entries.js";
import { hint } from "../src/report/hints.js";

const uid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const owners: SupabaseCaller[] = [
  { label: "customer 1", role: "customer", userId: uid(1), token: "t1" },
  { label: "customer 2", role: "customer", userId: uid(2), token: "t2" },
  { label: "staff 1", role: "staff", userId: uid(3), token: "t3" },
  { label: "staff 2", role: "staff", userId: uid(4), token: "t4" },
];
const col = (name: string, type: string, extra: Partial<{ nullable: boolean; hasDefault: boolean; identity: boolean }> = {}) => ({ name, type, nullable: false, hasDefault: false, identity: false, ...extra });
const schema: Schema = {
  roles: ["customer", "staff"],
  roleColumn: "public.profiles.role",
  buckets: [{ id: "receipts", public: false }],
  tables: [
    { name: "profiles", rls: true, primaryKey: ["id"], owner: "id", columns: [col("id", "uuid"), col("email", "text"), col("role", "text", { hasDefault: true })] },
    {
      name: "bookings",
      rls: true,
      primaryKey: ["id"],
      owner: "user_id",
      columns: [col("id", "bigint", { identity: true }), col("user_id", "uuid", { hasDefault: true }), col("date", "date"), col("note", "text", { hasDefault: true })],
    },
    { name: "logs", rls: false, primaryKey: ["id"], columns: [col("id", "bigint", { identity: true }), col("line", "text")] },
  ],
};

describe("the Supabase helper", () => {
  it("aims each caller at its own row, the other of its role and the first of each other role", () => {
    expect(targetsOf(owners[0]!, owners).map((t) => [t.target, t.owner.label])).toEqual([
      ["own", "customer 1"],
      ["other", "customer 2"],
      ["other:staff", "staff 1"],
    ]);
    expect(targetsOf({ label: "signed out", role: "anonymous" }, owners).map((t) => t.target)).toEqual(["other:customer", "other:staff"]);
  });

  it("checks every owned table in transactions that are all rolled back, as each caller", () => {
    const { sql, plans } = rlsScript({ callers: [owners[0]!, { label: "signed out", role: "anonymous" }], owners, runId: "r1" }, schema);
    const blocks = sql.split("\nrollback;").filter((b) => b.trim());
    expect(blocks.every((b) => b.trimStart().startsWith("begin;"))).toBe(true);
    expect(sql.match(/^begin;/gm)!.length).toBe(sql.match(/^rollback;/gm)!.length);
    expect(sql).not.toMatch(/\bcommit\b/i);
    // Tables with no owner aren't checked here; the others are, by select, update, delete and insert.
    expect(new Set(plans.map((p) => p.build.action))).toEqual(
      new Set(["GET /rest/v1/profiles", "PATCH /rest/v1/profiles", "DELETE /rest/v1/profiles", "GET /rest/v1/bookings", "PATCH /rest/v1/bookings", "DELETE /rest/v1/bookings", "POST /rest/v1/bookings"]),
    );
    // Each caller is become with its own claims; signed out as anon.
    expect(sql).toContain(`set_config('request.jwt.claims', '{"sub":"${uid(1)}","role":"authenticated"}', true)`);
    expect(sql).toContain(`set local role anon;`);
    // A customer tries raising their own role, and moving their own booking to someone else.
    const own = plans.filter((p) => p.build.pass === "extra_fields").map((p) => p.build.request.body);
    expect(own).toHaveLength(2);
    expect(own).toEqual(expect.arrayContaining([{ user_id: uid(2) }, { role: "staff" }]));
  });

  it("names the actions as the browser calls them", () => {
    expect(supabaseActions({ schema, functions: ["summary"], status: { apiUrl: "", dbUrl: "", anonKey: "", serviceKey: "" } })).toEqual([
      "GET /rest/v1/profiles",
      "PATCH /rest/v1/profiles",
      "DELETE /rest/v1/profiles",
      "GET /rest/v1/bookings",
      "PATCH /rest/v1/bookings",
      "DELETE /rest/v1/bookings",
      "POST /rest/v1/bookings",
      "GET /storage/v1/object/receipts/{path}",
      "POST /functions/v1/summary",
    ]);
  });

  it("puts values Postgres accepts in new rows, and quotes text", () => {
    expect(sampleValue("date", "m")).toBe(`'${SAMPLE_DAY}'`);
    expect(sampleValue("integer", "m")).toBe("2");
    expect(sampleValue("text", "it's")).toBe("'it''s'");
  });

  it("writes a config with helper-made accounts and the role column", () => {
    const text = helperConfigText({
      framework: "supabase",
      notes: ["Read the local stack."],
      url: "http://127.0.0.1:54321",
      ready: "/auth/v1/health",
      resources: [],
      auth: { type: "token", login: "POST /auth/v1/token?grant_type=password", body: { email: "{email}", password: "{password}" } },
      accounts: { method: "helper" },
      roles: ["customer", "staff", "admin"],
      canAccessOthers: ["staff", "admin"],
      supabaseRoleColumn: "public.profiles.role",
      resetHint: "npx supabase db reset",
    });
    const cfg = parseConfig(text, {});
    expect(cfg).toMatchObject({ framework: "supabase", accounts: { method: "helper" }, supabase: { role_column: "public.profiles.role" }, auth: { login: "POST /auth/v1/token?grant_type=password" } });
    expect(text).toContain("# reset: npx supabase db reset");
  });

  it("gives fixes in Supabase's terms", () => {
    const e = (over: Partial<LockEntry>) => ({ action: "DELETE /rest/v1/bookings", role: "customer", target: "other", pass: "rls", why: "allowed on another account's record", ...over }) as LockEntry;
    expect(hint(e({}), "supabase")).toContain("delete policy");
    expect(hint(e({ pass: "storage", action: "GET /storage/v1/object/receipts/{path}" }), "supabase")).toContain("storage.foldername");
    expect(hint(e({ pass: "extra_fields", action: "PATCH /rest/v1/profiles", stuck: ["role"] }), "supabase")).toContain("revoke update (role) on profiles");
    expect(hint(e({ role: "anonymous", action: "GET /rest/v1/invoices" }), "supabase")).toContain("enable row level security");
  });
});

describe("the Supabase helper's database access", () => {
  const path = process.env.PATH;
  afterEach(() => {
    process.env.PATH = path;
    delete process.env.PGHOSTADDR;
    delete process.env.PGSERVICE;
  });
  /** A stand-in psql on the PATH. */
  function fakePsql(script: string): void {
    const dir = tempDir();
    writeFileSync(join(dir, "psql"), `#!/bin/sh\n${script}\n`);
    chmodSync(join(dir, "psql"), 0o755);
    process.env.PATH = `${dir}:${path}`;
  }
  const status = { apiUrl: "http://127.0.0.1:54321", dbUrl: "postgresql://postgres:postgres@127.0.0.1:54322/postgres", anonKey: "a", serviceKey: "s" };

  it("runs psql without the PG settings that would send it elsewhere", () => {
    process.env.PGHOSTADDR = "203.0.113.10";
    process.env.PGSERVICE = "prod";
    fakePsql('cat >/dev/null; echo "{\\"hostaddr\\": \\"$PGHOSTADDR\\", \\"service\\": \\"$PGSERVICE\\"}"');
    expect(JSON.parse(runSql(status.dbUrl, "select 1;").out.trim())).toEqual({ hostaddr: "", service: "" });
  });

  it("stops when psql fails, and when a project with migrations reads as having no tables", () => {
    fakePsql('cat >/dev/null; echo "psql: error: connection to server failed" >&2; exit 2');
    expect(() => runSql(status.dbUrl, "select 1;")).toThrow(/psql couldn't reach the local database \(exit 2\): psql: error: connection to server failed/);
    fakePsql("cat >/dev/null; exit 0");
    const project = tempDir({ "supabase/config.jsonc": "{}", "supabase/migrations/1_init.sql": "create table t (id int);" });
    expect(() => schemaOf(project, status)).toThrow(HelperError);
    expect(() => schemaOf(project, status)).toThrow(/has no public tables, but the project has migrations/);
    // With no migrations, an empty schema is just an empty project.
    expect(schemaOf(tempDir({ "supabase/config.jsonc": "{}" }), status).tables).toEqual([]);
  });

  it("journals each file and row before it's made, and drops it once it's gone", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "sentinly"), { recursive: true });
    const journal = new Journal(dir, { runId: "r1", startedAt: "", app: "x", orgs: 0, records: [] });
    const file = { kind: "file" as const, bucket: "receipts", path: "u1/sentinly-r1-customer-1.txt" };
    const rows = { kind: "rows" as const, table: "bookings", column: "note", values: ["sn-mark-r1-customer-1"] };
    journal.addHelper(file);
    journal.addHelper(rows);
    expect(JSON.parse(readFileSync(journalPath(dir), "utf8")).helper).toEqual([file, rows]);
    journal.removeHelper(file);
    expect(JSON.parse(readFileSync(journalPath(dir), "utf8")).helper).toEqual([rows]);
  });

  it("writes the journal whole, and keeps one it can't read instead of overwriting it", () => {
    const dir = tempDir();
    const journal = new Journal(dir, { runId: "r2", startedAt: "", app: "x", orgs: 0, records: [] });
    journal.addHelper({ kind: "file", bucket: "b", path: "p" });
    expect(existsSync(`${journalPath(dir)}.next`)).toBe(false);
    // As a write cut off by kill -9 would have left it, before writes were whole.
    writeFileSync(journalPath(dir), '{"runId": "r2", "rec');
    const left = readLeftJournal(dir);
    expect(left).toMatchObject({ unreadable: expect.stringMatching(/^sentinly\/runs\/journal-unreadable-\d+\.json$/) });
    expect(existsSync(journalPath(dir))).toBe(false);
    expect(readFileSync(join(dir, (left as { unreadable: string }).unreadable), "utf8")).toBe('{"runId": "r2", "rec');
  });
});
