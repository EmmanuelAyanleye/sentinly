// `sentinly doctor`: check the config before a run, one line per check.
import { CopyError } from "../copy/copy.js";
import { readProject } from "../firebase/check.js";
import { EmulatorError, findTools, startEmulator, type Tools } from "../firebase/emulator.js";
import { NoRulesError } from "../firebase/project.js";
import { withCopy } from "../copy/run.js";
import { CsrfError, fetchCsrf } from "../auth/csrf.js";
import { collectActions, type ActionMap } from "../actions/collect.js";
import { HarError } from "../actions/har.js";
import { OpenApiError } from "../actions/openapi.js";
import { HelperError } from "../helpers/python.js";
import { prepareSupabase, supabaseActions, usesSupabase } from "../helpers/supabase-run.js";
import { AccountsError, accountsWrite, newRunId, prepareAccounts, removeHelperAccounts, runCommand, signInAll } from "../auth/accounts.js";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ensureTestDatabaseConfirmed, NotConfirmedError, type ConfirmOptions } from "../config/confirm.js";
import { findBlanks } from "./init.js";
import { ConfigError, loadConfig, type LoadedConfig } from "../config/load.js";
import { checkLocalAddress, SafetyError } from "../config/safety.js";
import { HttpClient, joinUrl, RequestError, type FetchLike } from "../http.js";

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
  fix?: string;
}

export interface DoctorOptions {
  configPath?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  /** How to ask "is this a test database?" before creating accounts. */
  confirm?: ConfirmOptions;
}

export interface DoctorResult {
  ok: boolean;
  checks: Check[];
  /** Every action found, when the sources could be read. */
  actions?: ActionMap;
}

function describeError(err: unknown): string {
  if (err instanceof RequestError) return err.down && !err.late ? "nothing is listening there" : err.why;
  return (err as Error).message ?? String(err);
}

async function checkActions(loaded: LoadedConfig, http: HttpClient, checks: Check[], helperActions: string[] = []): Promise<ActionMap | undefined> {
  const { openapi, har } = loaded.config.actions;
  let map: ActionMap;
  try {
    map = await collectActions(loaded, http);
  } catch (err) {
    if (err instanceof OpenApiError || err instanceof SafetyError) {
      checks.push({ name: "OpenAPI file can be read", ok: false, detail: `${openapi}: ${describeError(err)}`, fix: "Check actions.openapi" });
      return undefined;
    }
    if (err instanceof HarError) {
      checks.push({ name: "Browser recording can be read", ok: false, detail: err.message, fix: "Save it again from the browser's Network tab, or check actions.har" });
      return undefined;
    }
    checks.push({ name: "Action sources can be read", ok: false, detail: describeError(err) });
    return undefined;
  }

  if (openapi) checks.push({ name: "OpenAPI file can be read", ok: true, detail: `${openapi}: ${map.counts.openapi} actions` });
  if (har) checks.push({ name: "Browser recording can be read", ok: true, detail: `${har}: ${map.counts.har} actions` });
  if (map.actions.length === 0 && helperActions.length) {
    // A Supabase project: the browser talks to Supabase itself, and the helper tries those actions.
    checks.push({ name: "Actions found", ok: true, detail: `${helperActions.length} tried by the Supabase helper: tables, storage buckets and edge functions` });
    return map;
  }
  if (map.actions.length === 0) {
    checks.push({
      name: "Actions have a source",
      ok: false,
      detail: "No actions found in the OpenAPI file, the recording or the config",
      fix: "Set actions.openapi, actions.har or actions.extra, or list routes under resources",
    });
    return map;
  }

  const records = map.actions.filter((a) => a.kind === "record").length;
  const unmatched = map.actions.filter((a) => a.kind === "unmatched");
  const guessed = map.actions.filter((a) => a.resourceGuessed).length;
  const parts = [`${map.actions.length} to try`, `${records} on a record`];
  if (guessed) parts.push(`${guessed} matched to a resource by path only`);
  if (map.skipped.length) parts.push(`${map.skipped.length} skipped`);
  checks.push({ name: "Actions found", ok: true, detail: parts.join(", ") });

  if (unmatched.length > 0) {
    checks.push({
      name: "Record actions have a resource",
      ok: true,
      detail: `${unmatched.length} not matched, tried only with ids seen in answers: ${unmatched.map((a) => a.key).join(", ")}`,
    });
  }

  const noBody = map.actions.filter((a) => a.needsBody);
  if (noBody.length > 0) {
    checks.push({
      name: "Every edit has a body",
      ok: false,
      detail: `No body for ${noBody.map((a) => a.key).join(", ")}`,
      fix: "Record the edit in the browser so its body is saved (actions.har), set resources.<name>.update_body for a record's edit, or list the action in actions.ignore",
    });
  }
  return map;
}

/** One line per action, for `doctor --actions`. */
export function formatActions(map: ActionMap): string {
  const width = Math.max(...map.actions.map((a) => a.key.length), ...map.skipped.map((s) => s.key.length), 10);
  const lines = ["Actions:"];
  for (const a of map.actions) {
    const what =
      a.kind === "create" ? `creates ${a.resource}` :
      a.kind === "record" ? `record of ${a.resource}${a.resourceGuessed ? " (guessed from path)" : ""}` :
      a.kind === "unmatched" ? "has an id, no resource" : "no record";
    const body = a.needsBody ? ", needs a body" : a.bodyFrom ? `, body from ${a.bodyFrom.replace("_", " ")}` : "";
    const tags = [a.public ? "public" : "", a.onlyRoles ? `only ${a.onlyRoles.join(", ")}` : ""].filter(Boolean);
    const tagText = tags.length ? `, ${tags.join(", ")}` : "";
    lines.push(`  ${a.key.padEnd(width)}  ${what}${body}${tagText}  [${a.sources.join(", ")}]`);
  }
  if (map.skipped.length) {
    lines.push("Skipped:");
    for (const s of map.skipped) lines.push(`  ${s.key.padEnd(width)}  ${s.reason}`);
  }
  return lines.join("\n");
}

function countByRole(roles: string[]): string {
  const counts = new Map<string, number>();
  for (const r of roles) counts.set(r, (counts.get(r) ?? 0) + 1);
  return [...counts].map(([role, n]) => `${role} ×${n}`).join(", ");
}

async function checkAccounts(loaded: LoadedConfig, http: HttpClient, confirm: ConfirmOptions): Promise<Check[]> {
  const { config } = loaded;
  const method = config.accounts.method;

  if (accountsWrite(config) && !loaded.copy) {
    try {
      await ensureTestDatabaseConfirmed(loaded.dir, config.app.url, confirm);
    } catch (err) {
      if (!(err instanceof NotConfirmedError)) throw err;
      return [{ name: "Test database confirmed", ok: false, detail: err.message }];
    }
  }

  const checks: Check[] = [];
  let made: { accounts: number; orgs: number } | undefined;
  const runId = newRunId();
  try {
    let accounts;
    if (config.auth.csrf) {
      try {
        // Only that a token comes back: signups and logins fetch their own.
        await fetchCsrf(http, config.app.url, config.auth.csrf);
        checks.push({ name: "CSRF token can be fetched", ok: true, detail: config.auth.csrf.from ? `${config.auth.csrf.from}, sent back in ${config.auth.csrf.header}` : `made up, and sent in both ${config.auth.csrf.cookie} and ${config.auth.csrf.header}` });
      } catch (err) {
        if (!(err instanceof CsrfError)) throw err;
        checks.push({ name: "CSRF token can be fetched", ok: false, detail: err.message, fix: "Check auth.csrf: from, and field or cookie" });
        return checks;
      }
    }
    try {
      accounts = await prepareAccounts(loaded, http, runId);
    } catch (err) {
      if (!(err instanceof AccountsError)) throw err;
      checks.push({ name: "Test accounts are ready", ok: false, detail: err.message, fix: `Check the accounts section (method: ${method})` });
      return checks;
    }
    if (method === "signup") {
      made = { accounts: accounts.filter((a) => !a.keyOf).length, orgs: config.tenants?.create ? 2 : 0 };
    }

    const { sessions, failures } = await signInAll(loaded, http, accounts);
    const total = accounts.length;
    checks.push(
      failures.length === 0
        ? {
            name: "Every account can sign in",
            ok: true,
            detail: `${sessions.length} of ${total} signed in (${countByRole(sessions.map((s) => s.role))}), accounts by ${method}`,
          }
        : {
            name: "Every account can sign in",
            ok: false,
            detail: `${sessions.length} of ${total} signed in`,
            fix: failures.map((f) => `${f.account.label}${f.account.email ? ` (${f.account.email})` : ""}: ${f.reason}`).join("; "),
          },
    );
    return checks;
  } finally {
    if (accountsWrite(config)) checks.push(await cleanUpAfterCheck(loaded, made, runId));
  }
}

/** doctor's account check writes to the app: undo it with reset, or say what was left. */
async function cleanUpAfterCheck(loaded: LoadedConfig, made: { accounts: number; orgs: number } | undefined, runId: string): Promise<Check> {
  const { config } = loaded;
  if (loaded.copy) return { name: "Test accounts removed", ok: true, detail: "deleted with the copy" };
  // Accounts a helper made straight in the database go the same way, whether or not there's a reset.
  if (config.accounts.method === "helper" && !config.reset) {
    const left = await removeHelperAccounts(loaded, runId);
    return left.length
      ? { name: "Test accounts removed", ok: false, detail: left.join("; "), fix: "Remove them by hand, or set reset" }
      : { name: "Test accounts removed", ok: true, detail: "the helper removed them" };
  }
  if (config.reset) {
    try {
      await runCommand(config.reset, loaded.dir);
      return { name: "Test accounts removed", ok: true, detail: `ran reset: ${config.reset}` };
    } catch (err) {
      return { name: "Test accounts removed", ok: false, detail: (err as Error).message, fix: "Check the reset command" };
    }
  }
  const left = made
    ? [`${made.accounts} test accounts`, ...(made.orgs ? [`${made.orgs} test organisations`] : [])].join(" and ")
    : "the accounts the seed command made";
  return { name: "Test accounts removed", ok: true, detail: `left ${left} in the app. Set reset in sentinly.yml to have them removed` };
}

/** Firestore rules: they can be read, what runs them is installed, and Firebase takes them. */
async function checkFirebase(loaded: LoadedConfig, env: NodeJS.ProcessEnv, checks: Check[]): Promise<void> {
  const file = loaded.config.firebase!.rules;
  const failed = (name: string, err: unknown): void => {
    if (!(err instanceof EmulatorError || err instanceof NoRulesError)) throw err;
    checks.push({ name, ok: false, detail: err.message });
  };
  let read: ReturnType<typeof readProject>;
  try {
    read = readProject(loaded.dir, file);
    const { collections, kinds } = read.model;
    checks.push({ name: "Rules can be read", ok: true, detail: `${file}: ${collections.filter((c) => !c.probe).map((c) => (c.ids.at(-1) ? c.shown : c.shownList)).join(", ") || "no collections"}, as ${kinds.map((k) => k.name).join(", ")}` });
  } catch (err) {
    return failed("Rules can be read", err);
  }
  let tools: Tools;
  try {
    tools = await findTools(loaded.dir, env);
    checks.push({ name: "Java and the Firebase CLI are installed", ok: true, detail: `Firebase CLI ${tools.version || "found"}` });
  } catch (err) {
    return failed("Java and the Firebase CLI are installed", err);
  }
  try {
    const emulator = await startEmulator(read.rules.text, tools, () => {}, env);
    try {
      await emulator.useRules(read.rules.text);
    } finally {
      await emulator.stop();
    }
    checks.push({ name: "Firebase's emulator runs them", ok: true, detail: "on this computer, away from your real Firebase project" });
  } catch (err) {
    failed("Firebase's emulator runs them", err);
  }
}

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorResult> {
  const checks: Check[] = [];
  const done = (): DoctorResult => ({ ok: checks.every((c) => c.ok), checks });

  // 0. Blanks init left for the developer, named line by line.
  const configFile = resolve(options.cwd ?? process.cwd(), options.configPath ?? "sentinly.yml");
  if (existsSync(configFile)) {
    const blanks = findBlanks(readFileSync(configFile, "utf8"));
    if (blanks.length) {
      checks.push({
        name: "Every blank is filled in",
        ok: false,
        detail: `${blanks.length} left in ${options.configPath ?? "sentinly.yml"}`,
        fix: blanks.join("; "),
      });
      return done();
    }
  }

  // 1. The config itself.
  let loaded: LoadedConfig;
  try {
    loaded = loadConfig(options.configPath, options.cwd, options.env);
    checks.push({ name: "Config is valid", ok: true, detail: loaded.path });
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err;
    checks.push({ name: "Config is valid", ok: false, detail: err.message, fix: err.problems.join("; ") || undefined });
    return done();
  }
  if (loaded.config.framework === "firebase") {
    await checkFirebase(loaded, options.env ?? process.env, checks);
    return done();
  }
  // With start in the config: everything below runs against a throwaway copy.
  if (loaded.config.start) {
    try {
      return await withCopy(loaded, () => {}, async () => {
        checks.push({ name: "A throwaway copy of the app starts", ok: true, detail: loaded.config.start!.command });
        return checkApp(loaded, options, checks);
      });
    } catch (err) {
      if (!(err instanceof CopyError)) throw err;
      checks.push({ name: "A throwaway copy of the app starts", ok: false, detail: err.message, fix: "Check start in sentinly.yml: command, folder and env" });
      return done();
    }
  }
  return checkApp(loaded, options, checks);
}

/** Everything doctor checks on the app itself. */
async function checkApp(loaded: LoadedConfig, options: DoctorOptions, checks: Check[]): Promise<DoctorResult> {
  const done = (): DoctorResult => ({ ok: checks.every((c) => c.ok), checks });
  const { config } = loaded;

  // 2. The safety lock, before any request is sent.
  const local = checkLocalAddress(config.app.url);
  if (!local.ok) {
    checks.push({ name: "Address is local", ok: false, detail: local.reason });
    return done();
  }
  checks.push({ name: "Address is local", ok: true, detail: config.app.url });

  // 3. The app answers.
  const http = new HttpClient(options.fetchImpl);
  // A Supabase project: the local stack must be running, and its public key goes with every request.
  let helperActions: string[] = [];
  if (usesSupabase(loaded)) {
    try {
      const sb = prepareSupabase(loaded, http)!;
      helperActions = supabaseActions(sb);
      checks.push({
        name: "Supabase stack is local",
        ok: true,
        detail: `${sb.schema.tables.length} tables (${sb.schema.tables.filter((t) => !t.rls).length} without row-level security), ${sb.schema.buckets.length} buckets, ${sb.functions.length} edge functions`,
      });
    } catch (err) {
      if (!(err instanceof HelperError)) throw err;
      checks.push({ name: "Supabase stack is local", ok: false, detail: err.message, fix: "Run supabase start in the project" });
      return done();
    }
  }
  const readyUrl = joinUrl(config.app.url, config.app.ready ?? "/");
  try {
    const res = await http.request("GET", readyUrl);
    const healthy = config.app.ready ? res.status >= 200 && res.status <= 299 : true;
    checks.push(
      healthy
        ? { name: "App is reachable", ok: true, detail: `${readyUrl} answered ${res.status}` }
        : { name: "App is reachable", ok: false, detail: `${readyUrl} answered ${res.status}`, fix: "Check app.ready" },
    );
  } catch (err) {
    checks.push({
      name: "App is reachable",
      ok: false,
      detail: `${readyUrl}: ${describeError(err)}`,
      fix: "Start your app locally, then run doctor again",
    });
    return done();
  }

  // 4. Every action source can be read, and the actions make sense.
  const actions = await checkActions(loaded, http, checks, helperActions);

  // 5. Two accounts per role exist and can sign in.
  checks.push(...(await checkAccounts(loaded, http, options.confirm ?? {})));
  return { ...done(), actions };
}

export function formatDoctor(result: DoctorResult): string {
  const lines = result.checks.map((c) => {
    const head = `${c.ok ? "✓" : "✗"} ${c.name}: ${c.detail}`;
    return c.fix && !c.ok ? `${head}\n    Fix: ${c.fix}` : head;
  });
  const failed = result.checks.filter((c) => !c.ok).length;
  lines.push("", failed === 0 ? "All checks passed." : `${failed} check${failed === 1 ? "" : "s"} failed.`);
  return lines.join("\n");
}
