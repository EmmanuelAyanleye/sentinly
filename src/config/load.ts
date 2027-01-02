import { findBlanks } from "./blanks.js";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";
import { startFolder } from "../copy/folder.js";
import { configSchema, type Config } from "./schema.js";
import { ME } from "../version.js";

export const DEFAULT_CONFIG = "sentinly.yml";

export class ConfigError extends Error {
  constructor(
    message: string,
    readonly problems: string[] = [],
  ) {
    super(message);
  }
}

export interface LoadedConfig {
  config: Config;
  /** Absolute path of the config file. */
  path: string;
  /** Folder the config file lives in. Relative paths in the config start here. */
  dir: string;
  /** The throwaway copy this run uses, once it's up. */
  copy?: { dir: string; databases: () => string[]; printed: import("../auth/link.js").Printed };
  /** The app's pages with nothing to fill in, once they're known: they tell whose account a sign-in link opened. */
  reads?: string[];
  /** Services that copy tried to reach and was kept from, once it's gone. */
  refused?: string[];
  /** Files and programs it was kept from, and what it ran that Sentinly can't see inside. */
  blocked?: string[];
  unwatched?: string[];
  /** What a run of Firestore rules saw of each collection: what guesses about it are made from. */
  firestore?: Pick<import("../firebase/run.js").Tries, "about" | "wild" | "locked">;
  /** app.url as the file has it, when --url (SENTINLY_URL) or a throwaway copy replaced it for this run. */
  urlInFile?: string;
}

const ENV_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/** Replace every ${NAME} in every string with the environment variable NAME. */
export function interpolateEnv(value: unknown, env: NodeJS.ProcessEnv, missing: Set<string>): unknown {
  if (typeof value === "string") {
    return value.replace(ENV_PATTERN, (_, name: string) => {
      const v = env[name];
      if (v === undefined) {
        missing.add(name);
        return "";
      }
      return v;
    });
  }
  if (Array.isArray(value)) return value.map((v) => interpolateEnv(v, env, missing));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolateEnv(v, env, missing)]));
  }
  return value;
}

/** With Firestore rules there's no address to call and nobody to sign up: the emulator takes whoever Sentinly says. */
const NO_APP = { app: { url: "http://127.0.0.1" }, auth: { type: "header" }, accounts: { method: "manual", accounts: {} } };
const isFirebase = (raw: unknown): raw is Record<string, unknown> => (raw as { framework?: unknown }).framework === "firebase";

/** Parse config text. Throws ConfigError with one line per problem. */
export function parseConfig(text: string, env: NodeJS.ProcessEnv = process.env): Config {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (err) {
    throw new ConfigError("The config file isn't valid YAML", [(err as Error).message.split("\n")[0] ?? ""]);
  }
  if (raw === null || typeof raw !== "object") {
    throw new ConfigError("The config file is empty or isn't a YAML mapping");
  }

  const missing = new Set<string>();
  const withEnv = interpolateEnv(raw, env, missing);
  if (missing.size > 0) {
    throw new ConfigError(
      `The config uses environment variables that aren't set: ${[...missing].sort().join(", ")}`,
      [...missing].sort().map((name) => `${name} is not set`),
    );
  }

  const result = configSchema.safeParse(isFirebase(withEnv) ? { ...NO_APP, ...withEnv } : withEnv);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => {
      const where = issue.path.length > 0 ? issue.path.join(".") : "(top level)";
      return `${where}: ${issue.message}`;
    });
    throw new ConfigError("The config file has problems", problems);
  }
  return result.data;
}

/** Read and check a config file. Relative `path` starts from `cwd`. */
export function loadConfig(path = DEFAULT_CONFIG, cwd = process.cwd(), env = process.env): LoadedConfig {
  const abs = resolve(cwd, path);
  let text: string;
  try {
    text = readFileSync(abs, "utf8");
  } catch {
    throw new ConfigError(`No config file at ${abs}`, [`Run \`${ME} init\` to create one, or pass --config <path>`]);
  }
  // Blanks first: a blank's own ${...} would otherwise be reported as a missing variable.
  const blanks = findBlanks(text);
  if (blanks.length) {
    throw new ConfigError(`${blanks.length} blank${blanks.length === 1 ? " is" : "s are"} left in ${path}. Fill ${blanks.length === 1 ? "it" : "them"} in, then run ${ME} doctor:`, blanks);
  }
  const config = parseConfig(text, env);
  // --url (or SENTINLY_URL): the address to use this time, like the one a CI workflow starts the app on.
  // The local-only check applies to it like any other address.
  const urlInFile = config.app.url;
  if (config.framework === "firebase") {
    if (env.SENTINLY_URL) throw new ConfigError("--url can't be used here: this sentinly.yml is for Firestore rules, and those are only ever tested in Firebase's local emulator");
    const rules = startFolder(dirname(abs), config.firebase!.rules);
    if (rules === undefined) throw new ConfigError("The config file has problems", [`firebase.rules: ${config.firebase!.rules} is outside this project. Write it from this file's folder, like firestore.rules`]);
    config.firebase!.rules = rules;
    return { config, path: abs, dir: dirname(abs) };
  }
  if (env.SENTINLY_URL) {
    if (config.accounts.method === "signup" && config.accounts.role_column) {
      throw new ConfigError("--url can't be used with accounts.role_column: roles are only ever written in Sentinly's own copy of the database, never in a running app's");
    }
    if (config.accounts.method === "signup" && config.accounts.first_admin) {
      throw new ConfigError("--url can't be used with accounts.first_admin: the first admin is only ever made in Sentinly's own copy of the app, never in a running one");
    }
    if ("link" in config.auth && config.auth.link) {
      throw new ConfigError("--url can't be used with auth.link: the sign-in link is only ever read from what Sentinly's own copy of the app prints");
    }
    config.app.url = env.SENTINLY_URL;
    // An app that's already running is the one to use, so there's no copy, and nothing only a copy may do.
    delete config.start;
  }
  if (config.start) {
    const folder = startFolder(dirname(abs), config.start.folder);
    if (folder === undefined) {
      throw new ConfigError("The config file has problems", [`start.folder: ${config.start.folder} is outside this project, so it isn't in the copy Sentinly starts. Write it from this file's folder, like "." or "server"`]);
    }
    config.start.folder = folder;
  }
  return { config, path: abs, dir: dirname(abs), ...(env.SENTINLY_URL ? { urlInFile } : {}) };
}
