// Get two signed-in test accounts for every role, by whichever method the config names.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { LoadedConfig } from "../config/load.js";
import type { Config } from "../config/schema.js";
import { HttpClient, joinUrl } from "../http.js";
import { signIn, SignInError, type Credentials } from "./signin.js";
import { fillPath, fillValue, readField, splitAction } from "./template.js";

export interface TestAccount extends Credentials {
  role: string;
  /** 1 or 2: the two accounts of each role. */
  index: number;
  /** "customer 1", "staff 2", used in messages. */
  label: string;
  userId?: string | number;
}

export interface Session extends TestAccount {
  /** Headers that make a request come from this account. */
  headers: Record<string, string>;
}

export class AccountsError extends Error {}

/** A fresh id so each run's accounts never collide with the last run's. */
export function newRunId(): string {
  return randomBytes(3).toString("hex");
}

/** A random sign-in secret for a throwaway test account, made fresh every run. */
export function randomSecret(): string {
  return "Sn-" + randomBytes(9).toString("base64url");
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

function listed(config: Config, accounts: Record<string, Credentials[]>): TestAccount[] {
  return config.roles.flatMap((role) =>
    (accounts[role] ?? []).map((creds, i) => ({ ...creds, role, index: i + 1, label: `${role} ${i + 1}` })),
  );
}

async function signupAccounts(loaded: LoadedConfig, http: HttpClient, runId: string): Promise<TestAccount[]> {
  const { config } = loaded;
  if (config.accounts.method !== "signup") throw new Error("unreachable");
  const acc = config.accounts;
  const base = config.app.url;

  let adminHeaders: Record<string, string> | undefined;
  const asAdmin = async () => {
    if (!adminHeaders) {
      try {
        adminHeaders = await signIn(http, base, config.auth, acc.admin);
      } catch (err) {
        throw new AccountsError(`The admin account couldn't sign in: ${(err as Error).message}`);
      }
    }
    return adminHeaders;
  };

  const created: TestAccount[] = [];
  for (const role of config.roles) {
    for (const index of [1, 2]) {
      const email = `sentinly-${role}-${index}-${runId}@sentinly.test`;
      const vars = { email, password: randomSecret(), role };

      const signup = splitAction(acc.signup);
      const res = await http.request(signup.method, joinUrl(base, fillPath(signup.path, vars)), {
        body: fillValue(acc.signup_body, vars),
      });
      if (res.status < 200 || res.status > 299) {
        throw new AccountsError(`Signing up ${role} ${index} with ${acc.signup} answered ${res.status} ${res.text.slice(0, 120)}`);
      }
      const userId = readField(res.json, acc.user_id_field);
      if (typeof userId !== "string" && typeof userId !== "number") {
        throw new AccountsError(`${acc.signup} answered without a "${acc.user_id_field}" field. Set accounts.user_id_field`);
      }

      if (role !== acc.signup_role) {
        const setRole = splitAction(acc.set_role);
        const roleVars = { ...vars, user_id: userId };
        const roleRes = await http.request(setRole.method, joinUrl(base, fillPath(setRole.path, roleVars)), {
          headers: await asAdmin(),
          body: fillValue(acc.set_role_body, roleVars),
        });
        if (roleRes.status < 200 || roleRes.status > 299) {
          throw new AccountsError(`Giving ${role} ${index} its role with ${acc.set_role} answered ${roleRes.status}`);
        }
      }
      created.push({ role, index, label: `${role} ${index}`, email, password: vars.password, userId });
    }
  }
  return created;
}

/** Create (or look up) two test accounts per role. Doesn't sign them in. */
export async function prepareAccounts(loaded: LoadedConfig, http: HttpClient, runId = newRunId()): Promise<TestAccount[]> {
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
      throw new AccountsError(
        'accounts.method "helper" needs a framework helper, which arrives in a later version. Use signup, seed or manual for now',
      );
  }
}

/** Sign every account in. Collects every failure instead of stopping at the first. */
export async function signInAll(
  loaded: LoadedConfig,
  http: HttpClient,
  accounts: TestAccount[],
): Promise<{ sessions: Session[]; failures: Array<{ account: TestAccount; reason: string }> }> {
  const sessions: Session[] = [];
  const failures: Array<{ account: TestAccount; reason: string }> = [];
  for (const account of accounts) {
    try {
      const headers = await signIn(http, loaded.config.app.url, loaded.config.auth, account);
      sessions.push({ ...account, headers });
    } catch (err) {
      if (!(err instanceof SignInError)) throw err;
      failures.push({ account, reason: err.message });
    }
  }
  return { sessions, failures };
}

/** Does preparing these accounts write to the app's database? */
export function accountsWrite(config: Config): boolean {
  return config.accounts.method === "signup" || config.accounts.method === "seed";
}
