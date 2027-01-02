// Get two signed-in test accounts for every role, by whichever method the config names.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { LoadedConfig } from "../config/load.js";
import { signupGivesRole, signupRoleOf, type AccountsConfig, type Config } from "../config/schema.js";
import { askForLink } from "./link.js";
import { during, HttpClient, joinUrl, whyUnread } from "../http.js";
import { signupPassword } from "../run/keys.js";
import { rememberSecret, snippet } from "../secrets.js";
import { makeDjangoAccounts, removeDjangoAccounts } from "../helpers/django.js";
import { isSupabaseProject, makeSupabaseAccounts, removeSupabaseAccounts, supabaseStatus } from "../helpers/supabase.js";
import { HelperError } from "../helpers/python.js";
import { csrfHeaders, CsrfError, fetchCsrf } from "./csrf.js";
import { signIn, SignInError, type Credentials, type SignInHelp } from "./signin.js";
import { fillPath, fillValue, readField, readId, splitAction } from "./template.js";
import { testEmail, usernameOf } from "./test-email.js";
import { setRole } from "../copy/database.js";

export interface TestAccount extends Credentials {
  role: string;
  /** 1 and 2 for the two accounts of each role, and 3 for the one in the second organisation. */
  index: number;
  /** Which test organisation the account is in. Always 1 without tenants. */
  tenant: 1 | 2;
  /** "customer 1", "staff 3 (org 2)", used in messages. */
  label: string;
  userId?: string | number;
  orgId?: string | number;
  /** For an API key role: the label of the account that owns the key. */
  keyOf?: string;
}

export interface Session extends TestAccount {
  /** Headers that make a request come from this account. */
  headers: Record<string, string>;
  /** Signed in with a link, and nothing in the app says whose account that opened. */
  unknown?: true;
}

/** What signing in can use of this run's app. */
export const helpIn = (loaded: LoadedConfig): SignInHelp => ({ printed: loaded.copy?.printed, reads: loaded.reads });

export class AccountsError extends Error {}

/** A fresh id so each run's accounts never collide with the last run's. */
export function newRunId(): string {
  return randomBytes(3).toString("hex");
}

/** Run a shell command in the config's folder. Rejects with its last output lines on failure. */
export function runCommand(command: string, cwd: string, timeoutMs = 120_000): Promise<void> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, { cwd, shell: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (c) => (output += c));
    child.stderr.on("data", (c) => (output += c));
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new AccountsError(`Couldn't run "${command}": ${err.message}`));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) return resolveRun();
      const tail = output.trim().split("\n").slice(-5).join("\n");
      reject(new AccountsError(`"${command}" exited with ${code ?? "a signal"}${tail ? `:\n${tail}` : ""}`));
    });
  });
}

function label(role: string, index: number, tenant: 1 | 2): string {
  return tenant === 2 ? `${role} ${index} (org 2)` : `${role} ${index}`;
}

/** The accounts each role gets: two, plus one in the second organisation when tenants is set. */
function slots(config: Config): Array<{ index: number; tenant: 1 | 2 }> {
  const base: Array<{ index: number; tenant: 1 | 2 }> = [
    { index: 1, tenant: 1 },
    { index: 2, tenant: 1 },
  ];
  return config.tenants ? [...base, { index: 3, tenant: 2 }] : base;
}

/** Roles whose accounts Sentinly makes or lists itself, as opposed to keys it makes from them. */
function signInRoles(config: Config): string[] {
  return config.roles.filter((role) => !config.api_keys[role]?.create);
}

/** The accounts listed in the config (manual or seed), by label, with their logins. */
export function listedAccounts(config: Config): TestAccount[] {
  return config.accounts.method === "manual" || config.accounts.method === "seed" ? listed(config, config.accounts.accounts) : [];
}

function listed(config: Config, accounts: Record<string, Array<Credentials & { tenant: 1 | 2 }>>): TestAccount[] {
  return signInRoles(config).flatMap((role) => {
    const list = accounts[role] ?? [];
    // Accounts in the first organisation come first, so they get indexes 1 and 2.
    const ordered = [...list.filter((a) => a.tenant === 1), ...list.filter((a) => a.tenant === 2)];
    return ordered.map(({ tenant, ...creds }, i) => ({ ...creds, role, index: i + 1, tenant, label: label(role, i + 1, tenant) }));
  });
}

function ok(status: number): boolean {
  return status >= 200 && status <= 299;
}

type FirstAdmin = NonNullable<Extract<AccountsConfig, { method: "signup" }>["first_admin"]>;

/** The copy's first admin: the same one every time, as each copy starts empty. */
function firstAdminOf(projectDir: string, first: FirstAdmin): Credentials & { email: string; password: string } {
  if (first.built_in) return { email: first.built_in.name, password: first.built_in.password, builtIn: true };
  const email = testEmail("first", 0, "admin");
  return { email, password: signupPassword(projectDir, "first admin", email) };
}

/** What a copy is started with, for an app that makes its first admin from its settings. */
export function firstAdminSettings({ config, dir }: Pick<LoadedConfig, "config" | "dir">): Record<string, string> {
  const first = config.accounts.method === "signup" ? config.accounts.first_admin : undefined;
  if (!first?.settings) return {};
  const { email, password } = firstAdminOf(dir, first);
  return fillValue(first.settings, { email, username: usernameOf(email), password }) as Record<string, string>;
}

async function signupAccounts(loaded: LoadedConfig, http: HttpClient, runId: string): Promise<TestAccount[]> {
  const { config } = loaded;
  if (config.accounts.method !== "signup") throw new Error("unreachable");
  const acc = config.accounts;
  rememberSecret(acc.admin?.password);
  const signedUp = signupRoleOf(config);
  const byBody = signupGivesRole(acc.signup_body);
  const base = config.app.url;

  // A throwaway copy's own database: roles go straight in, no admin account needed.
  const setInDatabase = async (email: string, role: string) => {
    if (!acc.role_column || !loaded.copy) return;
    try {
      await setRole(loaded.copy.databases(), acc.role_column, email, role);
    } catch (err) {
      throw new AccountsError(`Couldn't give a test account the role ${role} in the copy's database: ${(err as Error).message}`);
    }
  };

  /** Behind a CSRF guard, a request from somebody signed out gets a token and cookie of its own. */
  const signedOut = async (what: string): Promise<Record<string, string> | undefined> => {
    if (!config.auth.csrf) return undefined;
    try {
      return csrfHeaders(config.auth.csrf, await fetchCsrf(http, base, config.auth.csrf));
    } catch (err) {
      if (err instanceof CsrfError) throw new AccountsError(`${what}: ${err.message}`);
      throw err;
    }
  };

  // Before anybody else: the app's first account, which makes the others.
  const first = acc.first_admin && firstAdminOf(loaded.dir, acc.first_admin);
  if (first && acc.first_admin?.create) {
    const { method, path } = splitAction(acc.first_admin.create);
    const own = await signedOut("Making the first admin");
    const res = await during("Making the first admin", http.request(method, joinUrl(base, path), {
      body: fillValue(acc.first_admin.body ?? {}, { email: first.email, username: usernameOf(first.email), password: first.password }),
      ...(own ? { headers: own } : {}),
    }));
    if (!ok(res.status)) throw new AccountsError(`Making the first admin with ${acc.first_admin.create} answered ${res.status} ${snippet(res.text)}`);
  }

  let adminHeaders: Record<string, string> | undefined;
  const asAdmin = async () => {
    if (!adminHeaders) {
      // The config check asks for admin wherever it's needed.
      const admin = acc.admin ?? first;
      if (!admin) throw new AccountsError("accounts.admin is needed to give roles or make test organisations");
      try {
        adminHeaders = await signIn(http, base, config.auth, admin, helpIn(loaded));
      } catch (err) {
        throw new AccountsError(`The admin account couldn't sign in: ${(err as Error).message}`);
      }
    }
    return adminHeaders;
  };

  // Two test organisations first, made by the admin, when the app has them.
  const orgIds: Partial<Record<1 | 2, string | number>> = {};
  if (config.tenants?.create) {
    const t = config.tenants;
    const create = splitAction(t.create!);
    for (const tenant of [1, 2] as const) {
      const vars = { marker: `sentinly-org-${tenant}-${runId}`, tenant };
      const res = await during(`Creating test organisation ${tenant}`, http.request(create.method, joinUrl(base, fillPath(create.path, vars)), {
        headers: await asAdmin(),
        body: fillValue(t.body, vars),
      }));
      if (!ok(res.status)) {
        throw new AccountsError(`Creating test organisation ${tenant} with ${t.create} answered ${res.status} ${snippet(res.text)}`);
      }
      const id = readId(res.json, t.id_field, ["org", "organisation", "organization", "team", "workspace", "tenant", "company"]);
      if (typeof id !== "string" && typeof id !== "number") {
        throw new AccountsError(`${t.create} answered without a "${t.id_field}" field${whyUnread(res) || ". Set tenants.id_field"}`);
      }
      orgIds[tenant] = id;
    }
  }

  const created: TestAccount[] = [];
  for (const role of signInRoles(config)) {
    for (const { index, tenant } of slots(config)) {
      const email = testEmail(role, index, runId);
      const orgId = orgIds[tenant];
      const vars = { email, username: usernameOf(email), password: signupPassword(loaded.dir, runId, email), role, tenant, ...(orgId === undefined ? {} : { org_id: orgId }) };
      const who = label(role, index, tenant);

      const signup = splitAction(acc.signup);
      // Behind a CSRF guard, each signup gets a token and cookie of its own: an app that signs the
      // session in at signup must never sign in a session anyone else (like signed out) uses.
      const own = first ? await asAdmin() : await signedOut(`Signing up ${who}`);
      const send = () => http.request(signup.method, joinUrl(base, fillPath(signup.path, vars)), {
        body: fillValue(acc.signup_body, vars),
        ...(own ? { headers: own } : {}),
      });
      // One that prints a sign-in link too: that one isn't for the next account.
      const printed = "link" in config.auth && config.auth.link?.send === acc.signup ? loaded.copy?.printed : undefined;
      const res = await during(`Signing up ${who}`, printed ? askForLink(printed, email, send).then((a) => a.res) : send());
      if (!ok(res.status)) {
        throw new AccountsError(`Signing up ${who} with ${acc.signup} answered ${res.status} ${snippet(res.text)}`);
      }
      // The new account's id: user_id_field, else an "id" one level down, like { employer: { id } }.
      const userId = readId(res.json, acc.user_id_field, [role, "user", "account"]);
      // Only giving a role needs it: an account that keeps the role signup gave can do without.
      const roleBody = acc.role_bodies[role];
      if (acc.role_column) await setInDatabase(email, role);
      else if (userId === undefined && !byBody && (role !== signedUp || roleBody)) {
        throw new AccountsError(`${acc.signup} answered without a "${acc.user_id_field}" field${whyUnread(res) || ". Set accounts.user_id_field"}`);
      }

      if (!acc.role_column && !byBody && (role !== signedUp || roleBody)) {
        if (!acc.set_role) throw new AccountsError(`accounts.set_role is needed to give ${who} its role`);
        const setRole = splitAction(acc.set_role);
        const roleVars = { ...vars, user_id: userId };
        const roleRes = await during(`Giving ${who} its role`, http.request(setRole.method, joinUrl(base, fillPath(setRole.path, roleVars)), {
          headers: await asAdmin(),
          body: fillValue(roleBody ?? acc.set_role_body ?? {}, roleVars),
        }));
        if (!ok(roleRes.status)) {
          throw new AccountsError(`Giving ${who} its role with ${acc.set_role} answered ${roleRes.status}`);
        }
      }
      created.push({ role, index, tenant, label: who, email, password: vars.password, ...(userId === undefined ? {} : { userId }), ...(orgId === undefined ? {} : { orgId }) });
    }
  }
  return created;
}

/** Make one API key per account of the owning role, for every API key role with a create action. */
async function makeKeys(loaded: LoadedConfig, http: HttpClient, accounts: TestAccount[]): Promise<TestAccount[]> {
  const { config } = loaded;
  const keys: TestAccount[] = [];
  for (const role of config.roles) {
    const key = config.api_keys[role];
    if (!key?.create) continue;
    const create = splitAction(key.create);
    for (const owner of accounts.filter((a) => a.role === key.of)) {
      let headers: Record<string, string>;
      try {
        headers = await signIn(http, config.app.url, config.auth, owner, helpIn(loaded));
      } catch (err) {
        throw new AccountsError(`${owner.label} couldn't sign in to make a ${role} key: ${(err as Error).message}`);
      }
      const vars = { role, user_id: owner.userId ?? "", email: owner.email ?? "" };
      const res = await during(`Making a ${role} key for ${owner.label}`, http.request(create.method, joinUrl(config.app.url, fillPath(create.path, vars)), {
        headers,
        body: fillValue(key.body, vars),
      }));
      if (!ok(res.status)) {
        throw new AccountsError(`Making a ${role} key for ${owner.label} with ${key.create} answered ${res.status} ${snippet(res.text)}`);
      }
      const token = readField(res.json, key.key_field);
      if (typeof token !== "string" || token === "") {
        throw new AccountsError(`${key.create} answered without a "${key.key_field}" field${whyUnread(res) || `. Set api_keys.${role}.key_field`}`);
      }
      rememberSecret(token);
      keys.push({
        role,
        index: owner.index,
        tenant: owner.tenant,
        label: label(role, owner.index, owner.tenant),
        token,
        keyOf: owner.label,
        ...(owner.userId === undefined ? {} : { userId: owner.userId }),
        ...(owner.orgId === undefined ? {} : { orgId: owner.orgId }),
      });
    }
  }
  return keys;
}

async function baseAccounts(loaded: LoadedConfig, http: HttpClient, runId: string): Promise<TestAccount[]> {
  const { config } = loaded;
  switch (config.accounts.method) {
    case "manual":
      return listed(config, config.accounts.accounts);
    case "seed":
      await runCommand(config.accounts.command, loaded.dir);
      return listed(config, config.accounts.accounts);
    case "signup":
      return signupAccounts(loaded, http, runId);
    case "helper":
      return helperAccounts(loaded, runId);
  }
}

/** Which helper makes the accounts: the config's framework, or Django when it's auto and manage.py is there. */
function accountHelper(loaded: LoadedConfig): "django" | "supabase" | undefined {
  const fw = loaded.config.framework;
  if (fw === "django" || (fw === "auto" && existsSync(join(loaded.dir, "manage.py")))) return "django";
  if (fw === "supabase" || (fw === "auto" && isSupabaseProject(loaded.dir))) return "supabase";
  return undefined;
}

/** The helper makes each account straight in the local test database: a user in its role's group. */
async function helperAccounts(loaded: LoadedConfig, runId: string): Promise<TestAccount[]> {
  const { config } = loaded;
  const helper = accountHelper(loaded);
  if (!helper) {
    throw new AccountsError('accounts.method "helper" works with the Django and Supabase helpers (framework: django or supabase). Use signup, seed or manual for other apps');
  }
  if (config.tenants) throw new AccountsError(`The ${helper === "django" ? "Django" : "Supabase"} helper doesn't make organisations yet. Use signup, seed or manual with tenants`);
  const accounts = signInRoles(config).flatMap((role) =>
    slots(config).map(({ index, tenant }) => {
      const email = testEmail(role, index, runId);
      return { role, index, tenant, label: label(role, index, tenant), email, password: signupPassword(loaded.dir, runId, email) };
    }),
  );
  let ids: Array<string | number>;
  try {
    const list = accounts.map(({ email, password, role }) => ({ email, password: password!, role }));
    ids = helper === "django" ? makeDjangoAccounts(loaded.dir, list) : await makeSupabaseAccounts(supabaseStatus(loaded.dir), list, config.supabase?.role_column);
  } catch (err) {
    if (err instanceof HelperError) throw new AccountsError(err.message);
    throw err;
  }
  return accounts.map((a, i) => ({ ...a, ...(ids[i] === undefined ? {} : { userId: ids[i] }) }));
}

/**
 * Remove a run's helper-made accounts. Returns what's still in the app, if anything.
 * Nothing to do for other methods: signup accounts go with reset.
 */
export async function removeHelperAccounts(loaded: LoadedConfig, runId: string): Promise<string[]> {
  const helper = accountHelper(loaded);
  if (loaded.config.accounts.method !== "helper" || !helper) return [];
  try {
    if (helper === "django") {
      removeDjangoAccounts(loaded.dir, runId);
      return [];
    }
    const { failed } = await removeSupabaseAccounts(supabaseStatus(loaded.dir), runId);
    return failed.length ? [`${failed.length} test user${failed.length === 1 ? "" : "s"} the Supabase admin API wouldn't delete: ${failed.join(", ")}`] : [];
  } catch (err) {
    return [`the test accounts of run ${runId} (${(err as Error).message})`];
  }
}

/**
 * Create (or look up) the test accounts: two per role, plus one per role in
 * the second organisation when tenants is set, plus a key for each account
 * that owns one. Doesn't sign them in.
 */
export async function prepareAccounts(loaded: LoadedConfig, http: HttpClient, runId = newRunId()): Promise<TestAccount[]> {
  const accounts = await baseAccounts(loaded, http, runId);
  return [...accounts, ...(await makeKeys(loaded, http, accounts))];
}

/** The headers for an API key role's account: the key in its header, no login. */
function keyHeaders(config: Config, account: TestAccount): Record<string, string> | undefined {
  const key = config.api_keys[account.role];
  if (!key) return undefined;
  if (!account.token) throw new SignInError(`${account.label} has no key`);
  return { [key.header]: key.scheme ? `${key.scheme} ${account.token}` : account.token };
}

/** Sign every account in. Collects every failure instead of stopping at the first. */
export async function signInAll(
  loaded: LoadedConfig,
  http: HttpClient,
  accounts: TestAccount[],
): Promise<{ sessions: Session[]; failures: Array<{ account: TestAccount; reason: string }> }> {
  const sessions: Session[] = [];
  const failures: Array<{ account: TestAccount; reason: string }> = [];
  const { auth, accounts: made } = loaded.config;
  // Asking for a link says nothing about the account. Following it does.
  const answer = (account: TestAccount) => (json: unknown) => {
    if (account.userId === undefined && "link" in auth && auth.link && made.method === "signup") {
      const id = readId(json, made.user_id_field, [account.role, "user", "account"]);
      if (typeof id === "string" || typeof id === "number") account.userId = id;
    }
  };
  // An id from asking for a link may be the link's own.
  const known = (account: TestAccount) => (made.method === "signup" && "link" in auth && auth.link && auth.link.send !== made.signup ? account.userId : undefined);
  const ids = new Map(accounts.filter((a) => !a.keyOf).map((a) => [a.label, known(a)]));
  for (const account of accounts) {
    let unknown: true | undefined;
    try {
      const headers =
        keyHeaders(loaded.config, account) ?? (await during(`Signing in ${account.label}`, signIn(http, loaded.config.app.url, auth, account, { ...helpIn(loaded), userId: ids.get(account.label), others: [...ids].flatMap(([label, id]) => (label === account.label || id === undefined ? [] : [id])), unknown: () => (unknown = true), answer: answer(account) })));
      sessions.push({ ...account, headers, ...(unknown ? { unknown } : {}) });
    } catch (err) {
      if (!(err instanceof SignInError)) throw err;
      failures.push({ account, reason: err.message });
    }
  }
  return { sessions, failures };
}

/** Does preparing these accounts write to the app's database? */
export function accountsWrite(config: Config): boolean {
  return config.accounts.method === "signup" || config.accounts.method === "seed" || config.accounts.method === "helper";
}
